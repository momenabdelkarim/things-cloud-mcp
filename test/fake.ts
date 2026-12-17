// An in-process fake Things Cloud (the same wire protocol the real one speaks,
// two history entries per page) and an in-memory Store. No test ever talks to
// the real Things Cloud.
import { createServer, Server } from "node:http";
import { Session, Store, Meta, SessionOptions } from "../src/session";
import { State } from "../src/things";

export const AREA = "5Wh9sPuMRdTL8rpYD8vyJn";
export const TASK = "7Qv2TRwMVQcbUH4xtZk3qS";
export const now = Date.now() / 1000;
export const task = (title: string, extra: any = {}) => ({ tt: title, tp: 0, ss: 0, st: 1, ix: 0, cd: now - 100, md: now - 100, tr: false, ar: [], pr: [], agr: [], tg: [], ...extra });

export class Fake {
  hid = "test-history";
  email = "a@b.c";
  password = "pw";
  conflictNextCommit = false;
  throttleNextRead = false;
  failHistoryGet = false; // GET /version/1/history/<key> answers 500
  // GET history or items answers 200 with this non-JSON body instead.
  malformed: { on: "history" | "items"; body: string } | null = null;
  // Verify (GET /version/1/account/<email>) answers this status, reason phrase
  // and Things-Response header instead of 200.
  failVerify: { status: number; statusText?: string; thingsResponse?: string } | null = null;
  maps: Record<string, any>[] = [];
  commits: any[] = [];
  requests: { method: string; path: string }[] = [];
  current: number | null = null; // overrides current-item-index
  failNextCommit = false;
  server!: Server;
  url = "";

  reset(hid: string, maps: Record<string, any>[]) {
    this.hid = hid;
    this.maps = maps;
  }

  async start() {
    this.server = createServer((req, res) => {
      const u = new URL(req.url!, "http://x");
      this.requests.push({ method: req.method!, path: u.pathname });
      const send = (code: number, body: any) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const authed = req.headers.authorization === `Password ${this.password}`;
      if (u.pathname.startsWith("/version/1/account/")) {
        if (u.pathname.endsWith("/own-history-keys")) return authed ? send(200, [this.hid]) : send(401, {});
        if (!authed) return send(401, {});
        if (this.failVerify) {
          const f = this.failVerify;
          res.writeHead(f.status, f.statusText ?? "Error", f.thingsResponse ? { "Things-Response": f.thingsResponse } : {});
          return res.end("{}");
        }
        return send(200, { status: "SYAccountStatusActive", "history-key": this.hid, email: this.email });
      }
      if (u.pathname.startsWith("/version/1/history/") && !u.pathname.startsWith(`/version/1/history/${this.hid}`)) return send(404, {});
      if (u.pathname === `/version/1/history/${this.hid}`) {
        if (this.failHistoryGet) return send(500, {});
        if (this.malformed?.on === "history") {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(this.malformed.body);
        }
        return send(200, { "latest-server-index": this.maps.length, "latest-schema-version": 301 });
      }
      if (u.pathname === `/version/1/history/${this.hid}/items`) {
        if (this.throttleNextRead) {
          this.throttleNextRead = false;
          res.writeHead(429, { "Retry-After": "1" });
          return res.end("{}");
        }
        if (this.malformed?.on === "items") {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(this.malformed.body);
        }
        const s = Number(u.searchParams.get("start-index"));
        return send(200, { items: this.maps.slice(s, s + 2), "current-item-index": this.current ?? this.maps.length, schema: 301 });
      }
      if (u.pathname === `/version/1/history/${this.hid}/commit` && req.method === "POST") {
        if (this.conflictNextCommit) {
          this.conflictNextCommit = false;
          this.maps.push({ [TASK]: { t: 1, e: "Task6", p: { md: now } } }); // the other device's commit
          res.writeHead(409, { "Things-Response": "OutdatedAncestor" });
          return res.end("{}");
        }
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const b = JSON.parse(body);
          this.commits.push(b);
          this.maps.push(b);
          if (this.failNextCommit) {
            this.failNextCommit = false;
            res.destroy();
            return;
          }
          send(200, { "server-head-index": this.maps.length });
        });
        return;
      }
      send(404, {});
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as any).port}`;
  }

  stop() {
    this.server.close();
  }
}

export class MemStore implements Store {
  meta: Meta | null = null;
  rows = new Map<string, string>();
  failNextSave = false;
  loadMeta() {
    return this.meta && JSON.parse(JSON.stringify(this.meta));
  }
  loadState() {
    const s = new State();
    for (const [k, v] of this.rows) {
      const [kind, uuid] = k.split("|");
      s.mapFor(kind as any).set(uuid, JSON.parse(v));
    }
    return s;
  }
  save(meta: Meta, state: State, changed: { kind: any; uuid: string }[]) {
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new Error("disk full");
    }
    this.meta = JSON.parse(JSON.stringify(meta));
    for (const { kind, uuid } of changed) {
      const e = state.get(kind, uuid);
      if (e) this.rows.set(`${kind}|${uuid}`, JSON.stringify(e));
      else this.rows.delete(`${kind}|${uuid}`);
    }
  }
  replaceAll(meta: Meta, state: State) {
    this.rows.clear();
    const all = (["task", "area", "tag", "checklist"] as const).flatMap((kind) => [...state.mapFor(kind).keys()].map((uuid) => ({ kind, uuid })));
    this.save(meta, state, all);
  }
}

// The upstream fixture: one area, one task in it, one ignored settings record.
export async function setup(options: SessionOptions = {}, configure: (fake: Fake) => void = () => {}) {
  const fake = new Fake();
  configure(fake);
  await fake.start();
  fake.maps.push({ [AREA]: { t: 0, e: "Area3", p: { tt: "Work", ix: 0 } } });
  fake.maps.push({ [TASK]: { t: 0, e: "Task6", p: task("Write report", { ar: [AREA] }) } });
  fake.maps.push({ S1: { t: 1, e: "Settings5", p: { anything: true } } });
  const store = new MemStore();
  return { fake, store, session: new Session(store, fake.url, options) };
}

// UTC midnight of a calendar day, as Things stores day dates.
export const day = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / 1000;
