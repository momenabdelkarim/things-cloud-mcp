// One Things account: its cursor, task graph and the fail-closed sync/write
// lifecycle. The Durable Object in index.ts owns one Session and serializes
// every operation on it; persistence goes through the Store interface so the
// same code runs in tests without a Durable Object.
//
// Fork changes (read-only phase 1): write tools and commits are refused unless
// the Session is built with allowWrites (tests only); history keys are masked
// in every error; "today" follows the configured IANA time zone; a failed
// persist drops the in-memory graph so it can never run ahead of storage.

import { State, ThingsClient, Cursor, RawItem, CommitUncertainError, APIError, EntityKind, API_ENDPOINT } from "./things";
import { runTool, Envelope, ToolError, activeCounts } from "./tools";
import { diagnose } from "./diagnose";
import { isReadOnlyTool } from "./policy";
import { DEFAULT_TIME_ZONE, localToday, setTimeZone } from "./clock";
import { Redactor, maskSecret, errorMessage } from "./redact";

export interface Meta {
  cred: string; // sha256(lower(email) \0 password) of the last verified credential
  cursor: Cursor;
}

export interface Store {
  loadMeta(): Meta | null;
  loadState(): State;
  // Persists the cursor plus the given entities (absent from state = deleted).
  save(meta: Meta, state: State, changed: { kind: EntityKind; uuid: string }[]): void;
  replaceAll(meta: Meta, state: State): void;
}

export interface SessionOptions {
  // Phase 1 is read-only. Only the engine regression tests turn this on.
  allowWrites?: boolean;
  timeZone?: string;
}

export const WRITES_DISABLED = "writes are disabled: this server is read-only (phase 1)";

const SYNC_DEBOUNCE_MS = 2000;
const OUTDATED_ANCESTOR_RETRIES = 3;

export async function credentialDigest(email: string, password: string): Promise<string> {
  const data = new TextEncoder().encode(email.trim().toLowerCase() + "\x00" + password);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class Session {
  private meta: Meta | null = null;
  private state: State | null = null;
  private client: ThingsClient | null = null;
  private lastSyncAt = 0;
  private lastWriteAt = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private historyKeys = new Set<string>(); // every key seen, for redaction
  private fullRebuilds = 0; // for things_diagnose's fullSyncDuringCall
  private timeZone: string;
  private timeZoneSource: "env" | "default" = "default";

  constructor(private store: Store, private endpoint = API_ENDPOINT, private options: SessionOptions = {}) {
    this.timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
  }

  setTimeZone(timeZone: string, source: "env" | "default" = "env"): void {
    this.timeZone = timeZone;
    this.timeZoneSource = source;
  }

  // Scrubs the credential, the email and every history key this session has
  // seen from text that leaves it.
  private redactor(email: string, password: string): Redactor {
    const r = new Redactor().email(email.trim()).password(password);
    if (this.meta) r.historyKey(this.meta.cursor.id);
    for (const k of this.historyKeys) r.historyKey(k);
    return r;
  }

  // Everything a tool call returns, results as well as errors, is deep-scrubbed:
  // task titles, notes and raw wire fields are user data and can contain the
  // email, the password or a history key (things_debug_raw, things_show_task,
  // things_find_tasks, ...). An exception keeps only the scrubbed message.
  private scrubbed<T extends { data?: any; error?: string }>(email: string, password: string, run: Promise<T>): Promise<T> {
    return run.then(
      (r) => {
        const redactor = this.redactor(email, password);
        const out: T = { ...r };
        if (r.error !== undefined) out.error = redactor.text(r.error);
        if (r.data !== undefined) out.data = redactor.json(r.data);
        return out;
      },
      (e) => {
        throw new Error(this.redactor(email, password).text(errorMessage(e)));
      },
    );
  }

  // Storage failures must not leave memory ahead of the durable cursor: drop
  // the cached graph so the next call reloads it and refetches the delta.
  private persist(fn: () => void): void {
    try {
      fn();
    } catch (e: any) {
      this.meta = null;
      this.state = null;
      this.lastSyncAt = 0;
      throw new Error(`persist: ${e?.message ?? e}`);
    }
  }

  // Every operation runs alone: cursor and graph advance atomically.
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  callTool(email: string, password: string, name: string, args: Record<string, any>): Promise<{ data?: any; error?: string }> {
    if (!this.options.allowWrites && !isReadOnlyTool(name)) return Promise.resolve({ error: `${WRITES_DISABLED}; tool not available: ${name}` });
    return this.scrubbed(email, password, this.serialize(async () => {
      try {
        await this.open(email, password);
      } catch (e: any) {
        return { error: e instanceof ToolError ? e.message : `login: ${e?.message ?? e}` };
      }
      try {
        await this.syncIfStale();
      } catch (e: any) {
        return { error: `sync: ${e?.message ?? e}` };
      }
      try {
        setTimeZone(this.timeZone);
        const data = await runTool({ state: this.state!, write: (envs) => this.write(envs) }, name, args);
        return { data };
      } catch (e: any) {
        if (e instanceof ToolError) return { error: e.message };
        throw e;
      }
    }));
  }

  // things_diagnose: the report is returned only to the authenticated caller,
  // never stored. Keys are masked inside diagnose(); the whole report is then
  // scrubbed again for the email, the password and every key seen.
  //
  // maxPages bounds only diagnose()'s own step-4 sample fetch. On a cold server
  // (no cached graph, a new credential, a replaced history) open() and step 7
  // first run the normal full sync, which is not bounded; the report says so in
  // server.fullSyncDuringCall.
  runDiagnose(email: string, password: string, opts: { maxPages?: number } = {}): Promise<{ data?: any; error?: string }> {
    return this.scrubbed(email, password, this.serialize(async () => {
      const rebuildsBefore = this.fullRebuilds;
      try {
        await this.open(email, password);
      } catch (e: any) {
        return { error: `login: ${e?.message ?? e}` };
      }
      setTimeZone(this.timeZone);
      const report: any = await diagnose(email.trim(), password, this.endpoint, async () => {
        await this.syncIfStale();
        return activeCounts(this.state!);
      }, () => ({ areas: this.state?.areas.size ?? 0, tags: this.state?.tags.size ?? 0 }), {
        maxPages: opts.maxPages,
        onHistoryKey: (k) => this.historyKeys.add(k),
      });
      report.server = { ...this.describe(), fullSyncDuringCall: this.fullRebuilds > rebuildsBefore };
      return { data: report }; // scrubbed() deep-redacts it
    }));
  }

  // The cached graph and configuration, for things_diagnose.
  private describe() {
    const t = localToday();
    const cur = this.meta?.cursor;
    return {
      mode: this.options.allowWrites ? "read-write" : "read-only",
      timeZone: this.timeZone,
      timeZoneSource: this.timeZoneSource,
      today: `${t.y}-${String(t.m + 1).padStart(2, "0")}-${String(t.d).padStart(2, "0")}`,
      cache: cur
        ? { historyKey: maskSecret(cur.id), loadedServerIndex: cur.loadedServerIndex, latestServerIndex: cur.latestServerIndex, latestSchemaVersion: cur.latestSchemaVersion }
        : null,
      entities: this.state ? { tasks: this.state.tasks.size, areas: this.state.areas.size, tags: this.state.tags.size, checklistItems: this.state.checklist.size } : null,
      lastSyncAt: this.lastSyncAt ? new Date(this.lastSyncAt).toISOString() : null,
    };
  }

  // Binds the session to a verified credential. A credential that differs
  // from the last verified one is checked against Things Cloud first, so a
  // wrong password never reads the cached graph. The graph is rebuilt from
  // scratch only when there is none yet or the account's history changed.
  private async open(email: string, password: string): Promise<void> {
    email = email.trim();
    const digest = await credentialDigest(email, password);
    if (!this.meta) this.meta = this.store.loadMeta();
    if (this.meta?.cursor.id) this.historyKeys.add(this.meta.cursor.id);
    if (this.meta && this.meta.cred === digest) {
      if (!this.client) this.client = new ThingsClient(email, password, this.endpoint);
      if (!this.state) this.state = this.store.loadState();
      return;
    }
    const client = new ThingsClient(email, password, this.endpoint);
    const verified = await client.verify();
    if (verified.historyKey) this.historyKeys.add(verified.historyKey);
    // The history key is a read/write bearer credential: never echo it.
    const cursor = await client.history(verified.historyKey).catch((e) => {
      throw new Error(`get authoritative history ${maskSecret(verified.historyKey)}: ${e?.message ?? e}`);
    });
    this.client = client;
    if (this.meta && this.meta.cursor.id === verified.historyKey) {
      if (!this.state) this.state = this.store.loadState();
      this.meta = { ...this.meta, cred: digest };
      const meta = this.meta, state = this.state;
      this.persist(() => this.store.save(meta, state, []));
      return;
    }
    await this.fullRebuild(cursor.id, digest);
  }

  // Initial load only; never used as a fallback after an incremental error.
  private async fullRebuild(historyID: string, cred: string): Promise<void> {
    const cur: Cursor = { id: historyID, latestServerIndex: 0, loadedServerIndex: 0, latestSchemaVersion: 0 };
    const all: RawItem[] = [];
    let start = 0;
    for (;;) {
      const { items, hasMore } = await this.client!.items(cur, start).catch((e) => {
        throw new Error(`fetch items: ${e?.message ?? e}`);
      });
      if (items.length === 0) break;
      all.push(...items);
      if (!hasMore) break;
      start = cur.loadedServerIndex;
    }
    const state = new State();
    try {
      state.update(all);
    } catch (e: any) {
      throw new Error(`rebuild state: ${e?.message ?? e}`);
    }
    state.takeDirty();
    this.state = state;
    this.meta = { cred, cursor: cur };
    const meta = this.meta;
    this.persist(() => this.store.replaceAll(meta, state));
    this.lastSyncAt = Date.now();
    this.fullRebuilds++;
  }

  private async syncIfStale(): Promise<void> {
    const now = Date.now();
    if (now - this.lastSyncAt < SYNC_DEBOUNCE_MS && !(this.lastWriteAt > this.lastSyncAt)) return;
    await this.syncOrRecover();
    this.lastSyncAt = Date.now();
  }

  // Incremental sync, except when the account's history was replaced (a Things
  // Cloud account reset): Things Cloud then answers 404 AccountIssue for the old
  // cursor, or a current index below it. Only if Verify confirms a different history key, or a head below our
  // cursor, is the graph rebuilt from scratch; any other error stays an error.
  private async syncOrRecover(): Promise<void> {
    try {
      await this.incrementalSync();
    } catch (e) {
      const cause = (e as any)?.cause;
      const replaced = (cause instanceof APIError && cause.status === 404) || /cursor regressed/.test(String(cause?.message));
      if (!replaced) throw e;
      const verified = await this.client!.verify();
      if (verified.historyKey) this.historyKeys.add(verified.historyKey);
      const head = await this.client!.history(verified.historyKey);
      const cur = this.meta!.cursor;
      if (verified.historyKey === cur.id && head.latestServerIndex >= cur.loadedServerIndex) throw e;
      await this.fullRebuild(verified.historyKey, this.meta!.cred);
    }
  }

  // Fetches into a cloned cursor; the live cursor and graph advance only after
  // every page decoded and the whole delta applied.
  private async incrementalSync(): Promise<RawItem[]> {
    const cur: Cursor = { ...this.meta!.cursor };
    const delta: RawItem[] = [];
    let start = cur.loadedServerIndex;
    for (;;) {
      let page;
      try {
        page = await this.client!.items(cur, start);
      } catch (e: any) {
        throw new Error(`incremental fetch at index ${start}: ${e?.message ?? e}`, { cause: e });
      }
      if (page.items.length === 0) break;
      delta.push(...page.items);
      if (!page.hasMore) break;
      start = cur.loadedServerIndex;
    }
    if (delta.length > 0) {
      try {
        this.state!.update(delta);
      } catch (e: any) {
        throw new Error(`apply incremental state: ${e?.message ?? e}`);
      }
    }
    this.meta = { ...this.meta!, cursor: cur };
    const meta = this.meta, state = this.state!;
    this.persist(() => this.store.save(meta, state, state.takeDirty()));
    return delta;
  }

  private async write(envs: Envelope[]): Promise<void> {
    // Phase 1: nothing reaches Things Cloud's commit endpoint.
    if (!this.options.allowWrites) throw new Error(WRITES_DISABLED);
    // The exact events Things Cloud will record, after a JSON round trip.
    const expected: RawItem[] = envs.map((e) => ({ uuid: e.uuid, t: e.t, e: e.e, p: JSON.parse(JSON.stringify(e.p)) }));
    for (const e of expected) if (!e.uuid) throw new Error("validate commit: item UUID is required");
    try {
      new State().update(expected);
    } catch (e: any) {
      throw new Error(`validate commit payload: ${e?.message ?? e}`);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await this.syncOrRecover();
      } catch (e: any) {
        throw new Error(`pre-write sync: ${e?.message ?? e}`);
      }
      const cur: Cursor = { ...this.meta!.cursor };
      try {
        await this.client!.commit(cur, expected);
      } catch (e: any) {
        // 409 OutdatedAncestor: another device committed after our sync. The
        // commit was rejected cleanly, so sync again and resend.
        if (e instanceof APIError && e.status === 409 && attempt < OUTDATED_ANCESTOR_RETRIES) continue;
        if (e instanceof CommitUncertainError) {
          // Never retry: read the authoritative history to see whether it landed.
          let delta: RawItem[] = [];
          try {
            delta = await this.incrementalSync();
          } catch {}
          if (containsExpected(delta, expected)) return;
          throw new Error(`${e.message}; reconciliation did not confirm the commit, do not retry automatically`);
        }
        throw new Error(`commit rejected: ${e?.message ?? e}`);
      }
      // A confirmed commit advances exactly one index: apply the same events
      // locally so a later read failure cannot turn success into failure.
      try {
        this.state!.update(expected);
      } catch (e: any) {
        throw new Error(`commit succeeded but local state apply failed: ${e?.message ?? e}`);
      }
      cur.loadedServerIndex = cur.latestServerIndex;
      this.meta = { ...this.meta!, cursor: cur };
      const meta = this.meta, state = this.state!;
      this.persist(() => this.store.save(meta, state, state.takeDirty()));
      this.lastWriteAt = this.lastSyncAt = Date.now();
      return;
    }
  }
}

function containsExpected(delta: RawItem[], expected: RawItem[]): boolean {
  const seen = new Set(delta.map((d) => `${d.uuid}|${d.e}:${d.t}`));
  return expected.every((e) => seen.has(`${e.uuid}|${e.e}:${e.t}`));
}
