// Logbook-sized queries are paginated: limit (default 50, max 200), offset,
// and { total, returned, hasMore, nextOffset } metadata.
import { test } from "node:test";
import assert from "node:assert/strict";
import { paginate, pageArgs, PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT } from "../src/tools";
import { encodeUUIDBytes } from "../src/things";
import { setup, task, now, MemStore } from "./fake";
import { Session } from "../src/session";

test("pageArgs defaults, caps and validation", () => {
  assert.deepEqual(pageArgs({}), { limit: PAGE_DEFAULT_LIMIT, offset: 0 });
  assert.deepEqual(pageArgs({ limit: 10, offset: 20 }), { limit: 10, offset: 20 });
  assert.deepEqual(pageArgs({ limit: "25", offset: "5" }), { limit: 25, offset: 5 });
  assert.deepEqual(pageArgs({ limit: 5000 }), { limit: PAGE_MAX_LIMIT, offset: 0 });
  for (const bad of [{ limit: 0 }, { limit: -1 }, { limit: 2.5 }, { limit: "abc" }, { offset: -1 }, { offset: 1.5 }, { limit: true }]) {
    assert.throws(() => pageArgs(bad as any), /must be an integer/, JSON.stringify(bad));
  }
});

test("paginate metadata", () => {
  const all = Array.from({ length: 7 }, (_, i) => i);
  assert.deepEqual(paginate(all, { limit: 3, offset: 0 }, (x) => x), { items: [0, 1, 2], total: 7, returned: 3, offset: 0, limit: 3, hasMore: true, nextOffset: 3 });
  assert.deepEqual(paginate(all, { limit: 3, offset: 6 }, (x) => x), { items: [6], total: 7, returned: 1, offset: 6, limit: 3, hasMore: false, nextOffset: null });
  assert.deepEqual(paginate(all, { limit: 3, offset: 50 }, (x) => x), { items: [], total: 7, returned: 0, offset: 50, limit: 3, hasMore: false, nextOffset: null });
});

function uuid(i: number): string {
  const b = new Uint8Array(16);
  b[0] = 0x40;
  b[14] = i >> 8;
  b[15] = i & 0xff;
  return encodeUUIDBytes(b);
}

test("1,000 completed to-dos: the logbook comes back 50 at a time, pages cover everything exactly once", async () => {
  const { fake, session } = await setup();
  try {
    // One commit holding 1,000 completed to-dos (a fast fixture: two commits per page).
    const logbook: Record<string, any> = {};
    for (let i = 0; i < 1000; i++) logbook[uuid(i)] = { t: 0, e: "Task6", p: task(`Done ${i}`, { ss: 3, sp: now - i, ix: i }) };
    fake.maps.push(logbook);
    const projects: Record<string, any> = {};
    for (let i = 0; i < 260; i++) projects[uuid(2000 + i)] = { t: 0, e: "Task6", p: task(`Project ${i}`, { tp: 1, ix: i }) };
    fake.maps.push(projects);

    const first = await session.callTool("a@b.c", "pw", "things_find_tasks", { status: "completed" });
    assert.equal(first.error, undefined, first.error);
    const { items, ...meta } = first.data;
    assert.deepEqual(meta, { total: 1000, returned: 50, offset: 0, limit: 50, hasMore: true, nextOffset: 50 });
    assert.equal(items.length, 50);
    assert.equal(items[0].status, "completed");

    const last = await session.callTool("a@b.c", "pw", "things_find_tasks", { status: "completed", offset: 950, limit: 200 });
    assert.deepEqual({ ...last.data, items: undefined }, { items: undefined, total: 1000, returned: 50, offset: 950, limit: 200, hasMore: false, nextOffset: null });

    const capped = await session.callTool("a@b.c", "pw", "things_find_tasks", { status: "completed", limit: 1000 });
    assert.equal(capped.data.limit, 200);
    assert.equal(capped.data.returned, 200);

    const seen = new Set<string>();
    let offset: number | null = 0;
    let pages = 0;
    while (offset !== null) {
      const r = await session.callTool("a@b.c", "pw", "things_find_tasks", { status: "completed", limit: 200, offset });
      for (const t of r.data.items) seen.add(t.uuid);
      offset = r.data.nextOffset;
      pages++;
    }
    assert.equal(pages, 5);
    assert.equal(seen.size, 1000);

    const bad = await session.callTool("a@b.c", "pw", "things_find_tasks", { status: "completed", limit: 0 });
    assert.match(bad.error!, /limit must be an integer >= 1/);

    // Pending default still works and is paginated too.
    const pending = await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    assert.deepEqual(pending.data.items.map((t: any) => t.title), ["Write report"]);
    assert.equal(pending.data.hasMore, false);

    const proj = await session.callTool("a@b.c", "pw", "things_find_projects", {});
    assert.equal(proj.data.total, 260);
    assert.equal(proj.data.returned, 50);
    assert.equal(proj.data.nextOffset, 50);
    const projLast = await session.callTool("a@b.c", "pw", "things_find_projects", { offset: 250, limit: 200 });
    assert.equal(projLast.data.returned, 10);
    assert.equal(projLast.data.hasMore, false);
  } finally {
    fake.stop();
  }
});

// Regression (review finding: UUID tie-breaker). Equal indexes must page in the
// same order whatever order the graph was loaded in, so a reload between two
// page requests can neither repeat nor skip a task.
test("equal-index tasks page deterministically by UUID across a store reload in a different order", async () => {
  const { fake, store, session } = await setup();
  try {
    const ids = Array.from({ length: 7 }, (_, i) => uuid(100 + i));
    const shuffled = [ids[3], ids[0], ids[6], ids[1], ids[5], ids[2], ids[4]];
    const batch: Record<string, any> = {};
    for (const id of shuffled) batch[id] = { t: 0, e: "Task6", p: task(`Same ${id}`, { ix: 5 }) };
    fake.maps.push(batch);
    // Today list too: equal startBucket / todayIndex / reference date.
    const today = Math.floor(Date.now() / 86400000) * 86400;
    const todayBatch: Record<string, any> = {};
    const todayIds = Array.from({ length: 5 }, (_, i) => uuid(300 + i));
    for (const id of [todayIds[4], todayIds[1], todayIds[3], todayIds[0], todayIds[2]]) {
      todayBatch[id] = { t: 0, e: "Task6", p: task(`Today ${id}`, { st: 1, sr: today, tir: today, ti: 0, sb: 0, ix: 1 }) };
    }
    fake.maps.push(todayBatch);

    const pages = async (s: Session, args: Record<string, any>) => {
      const out: string[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const r = await s.callTool("a@b.c", "pw", "things_find_tasks", { ...args, limit: 2, offset });
        assert.equal(r.error, undefined, r.error);
        out.push(...r.data.items.map((t: any) => t.uuid));
        offset = r.data.nextOffset;
      }
      return out;
    };
    const byIndex = (await pages(session, {})).filter((u) => ids.includes(u));
    assert.deepEqual(byIndex, [...ids].sort());

    // An evicted object reloads from storage, here in reverse row order.
    const reversed = new MemStore();
    reversed.meta = store.meta;
    for (const [k, v] of [...store.rows].reverse()) reversed.rows.set(k, v);
    const reloaded = new Session(reversed, fake.url);
    assert.deepEqual((await pages(reloaded, {})).filter((u) => ids.includes(u)), byIndex);

    const todayOrder = (await pages(session, { schedule: "today" })).filter((u) => todayIds.includes(u));
    assert.deepEqual(todayOrder, [...todayIds].sort());
    assert.deepEqual((await pages(reloaded, { schedule: "today" })).filter((u) => todayIds.includes(u)), todayOrder);
  } finally {
    fake.stop();
  }
});
