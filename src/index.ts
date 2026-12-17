// Things Cloud MCP, single-owner read-only fork, on Cloudflare Workers.
//
// The Worker serves exactly two routes (http.ts): POST /mcp behind a bearer
// token (plus an optional Cloudflare Access JWT), and an unauthenticated
// GET /health that returns no data. There is no OAuth server, no D1, no static
// site and no public diagnose URL.
//
// One Durable Object, always addressed by the fixed name "owner", keeps the
// account's history cursor and task graph in its SQLite storage and runs the
// whole sync / validate lifecycle one operation at a time. The Things
// credentials come only from the THINGS_EMAIL / THINGS_PASSWORD Worker secrets,
// read inside the object (owner.ts).

import { DurableObject } from "cloudflare:workers";
import { API_ENDPOINT, State, EntityKind } from "./things";
import { Session, Meta, Store } from "./session";
import { handleRequest, WorkerEnv, ToolResponse } from "./http";
import { ownerCallTool, OwnerEnv } from "./owner";
import type { AuthEnv } from "./auth";

interface Env extends OwnerEnv, AuthEnv {
  ACCOUNT: DurableObjectNamespace<Account>;
}

// ---------------------------------------------------------------------------
// Account Durable Object (the single owner)
// ---------------------------------------------------------------------------

export class Account extends DurableObject<Env> {
  private session: Session;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS ent (kind TEXT NOT NULL, uuid TEXT NOT NULL, j TEXT NOT NULL, PRIMARY KEY (kind, uuid))");
    this.session = new Session(new SqlStore(ctx.storage), API_ENDPOINT);
  }

  callTool(name: string, args: Record<string, any>): Promise<ToolResponse> {
    return ownerCallTool(this.session, this.env, name, args);
  }
}

class SqlStore implements Store {
  constructor(private storage: DurableObjectStorage) {}

  loadMeta(): Meta | null {
    const row = this.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'meta'").toArray()[0];
    return row ? JSON.parse(row.v) : null;
  }

  loadState(): State {
    const state = new State();
    // Deterministic load order (rowid changes on every INSERT OR REPLACE). Map
    // order is then by UUID, not Things' order, so every read tool sorts
    // explicitly: tasks, checklist items, areas and tags by index, then UUID.
    for (const row of this.storage.sql.exec<{ kind: EntityKind; uuid: string; j: string }>("SELECT kind, uuid, j FROM ent ORDER BY kind, uuid")) {
      state.mapFor(row.kind).set(row.uuid, JSON.parse(row.j));
    }
    return state;
  }

  save(meta: Meta, state: State, changed: { kind: EntityKind; uuid: string }[]): void {
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('meta', ?)", JSON.stringify(meta));
      for (const { kind, uuid } of changed) {
        const e = state.get(kind, uuid);
        if (e) sql.exec("INSERT OR REPLACE INTO ent (kind, uuid, j) VALUES (?, ?, ?)", kind, uuid, JSON.stringify(e));
        else sql.exec("DELETE FROM ent WHERE kind = ? AND uuid = ?", kind, uuid);
      }
    });
  }

  replaceAll(meta: Meta, state: State): void {
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      sql.exec("DELETE FROM ent");
      sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('meta', ?)", JSON.stringify(meta));
      for (const kind of ["task", "area", "tag", "checklist"] as EntityKind[]) {
        for (const [uuid, e] of state.mapFor(kind)) sql.exec("INSERT INTO ent (kind, uuid, j) VALUES (?, ?, ?)", kind, uuid, JSON.stringify(e));
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Worker entry point
// ---------------------------------------------------------------------------

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    const workerEnv: WorkerEnv = { ...env, ACCOUNT: { getByName: (name) => env.ACCOUNT.getByName(name) } };
    return handleRequest(req, workerEnv);
  },
} satisfies ExportedHandler<Env>;
