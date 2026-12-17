// End-to-end tests of the sync / write lifecycle against a fake Things Cloud
// (upstream's engine regression suite). The deployed server is read-only; the
// write-path tests here build a Session with allowWrites so the engine keeps
// its coverage for Phase 2. They only ever talk to the in-process fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Session } from "../src/session";
import { AREA, TASK, now, task, setup } from "./fake";

const WRITES = { allowWrites: true };

test("full rebuild, read, write and reload from the store", async () => {
  const { fake, store, session } = await setup(WRITES);
  try {
    const found = await session.callTool("a@b.c", "pw", "things_find_tasks", { area: "work" });
    assert.equal(found.error, undefined);
    assert.deepEqual(found.data.items.map((t: any) => t.title), ["Write report"]);

    const created = await session.callTool("a@b.c", "pw", "things_create_task", { title: "New one", schedule: "today", area_uuid: AREA });
    assert.equal(created.error, undefined, created.error);
    assert.equal(fake.commits.length, 1);
    const [uuid, env] = Object.entries<any>(fake.commits[0])[0];
    assert.equal(env.e, "Task6");
    assert.equal(env.p.tt, "New one");
    assert.deepEqual(env.p.ar, [AREA]);

    // A fresh session (an evicted Durable Object) serves from the store.
    const reloaded = new Session(store, fake.url, WRITES);
    const shown = await reloaded.callTool("a@b.c", "pw", "things_show_task", { uuid });
    assert.equal(shown.data.title, "New one");
  } finally {
    fake.stop();
  }
});

test("a wrong password never reads the cached graph", async () => {
  const { fake, session } = await setup();
  try {
    assert.equal((await session.callTool("a@b.c", "pw", "things_find_areas", {})).error, undefined);
    const r = await session.callTool("a@b.c", "wrong", "things_find_areas", {});
    assert.match(r.error!, /^login: /);
  } finally {
    fake.stop();
  }
});

test("incremental sync picks up changes from other devices", async () => {
  const { fake, session } = await setup();
  try {
    await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    fake.maps.push({ [TASK]: { t: 1, e: "Task6", p: { tt: "Renamed on the Mac", md: now } } });
    await new Promise((r) => setTimeout(r, 2100));
    const r = await session.callTool("a@b.c", "pw", "things_show_task", { uuid: TASK });
    assert.equal(r.data.title, "Renamed on the Mac");
  } finally {
    fake.stop();
  }
});

test("sync fails closed on a cursor regression and on unknown kinds", async () => {
  const { fake, session } = await setup();
  try {
    await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    fake.maps.push({ X: { t: 0, e: "Mystery9", p: {} } });
    await new Promise((r) => setTimeout(r, 2100));
    const r = await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    assert.match(r.error!, /^sync: .*unsupported kind "Mystery9"/);
    fake.maps.pop();
    fake.current = 1;
    const r2 = await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    assert.match(r2.error!, /^sync: .*regressed/);
  } finally {
    fake.stop();
  }
});

test("an uncertain commit is reconciled from history, never retried", async () => {
  const { fake, session } = await setup(WRITES);
  try {
    await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    fake.failNextCommit = true;
    const r = await session.callTool("a@b.c", "pw", "things_edit_item", { uuid: TASK, title: "Edited" });
    assert.equal(r.error, undefined, r.error);
    assert.equal(fake.commits.length, 1);
    const shown = await session.callTool("a@b.c", "pw", "things_show_task", { uuid: TASK });
    assert.equal(shown.data.title, "Edited");
  } finally {
    fake.stop();
  }
});

test("destructive operations need confirmation", async () => {
  const { fake, session } = await setup(WRITES);
  try {
    const r = await session.callTool("a@b.c", "pw", "things_delete_area", { uuid: AREA, confirm: false });
    assert.ok(r.error);
    assert.equal(fake.commits.length, 0);
  } finally {
    fake.stop();
  }
});

test("Mail to Things queue records and legacy Task2/Tag2 kinds load", async () => {
  const { fake, session } = await setup();
  try {
    fake.maps.push({ "8F63FEC2-1202-43D8-80D7-55B4AC4FCA37": { t: 0, e: "Command", p: { cd: now, tp: 0, if: { tt: "Fwd: hello", nt: "<note>body</note>" } } } });
    fake.maps.push({ "457jbco4TLEAXyjgnrgE6X": { t: 2, e: "Command3", p: {} } });
    fake.maps.push({ "legacy-task-id": { t: 0, e: "Task2", p: task("Old task") }, "legacy-tag-id": { t: 0, e: "Tag2", p: { tt: "oldtag", ix: 0 } } });
    const r = await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    assert.equal(r.error, undefined, r.error);
    assert.deepEqual(r.data.items.map((t: any) => t.title).sort(), ["Old task", "Write report"]);
    const tags = await session.callTool("a@b.c", "pw", "things_find_tags", {});
    assert.deepEqual(tags.data.map((t: any) => t.title), ["oldtag"]);
    fake.maps.push({ X: { t: 0, e: "Command4", p: {} } });
    await new Promise((r) => setTimeout(r, 2100));
    assert.match((await session.callTool("a@b.c", "pw", "things_find_tasks", {})).error!, /unsupported kind "Command4"/);
  } finally {
    fake.stop();
  }
});

test("a task with no title but a note is listed", async () => {
  const { fake, session } = await setup();
  try {
    fake.maps.push({ "4WfT7Xc9RdWkqhYbm5fQmA": { t: 0, e: "Task6", p: task("", { nt: { _t: "tx", t: 1, ch: 0, v: "https://example.com" } }) } });
    fake.maps.push({ "4WfT7Xc9RdWkqhYbm5fQmB": { t: 0, e: "Task6", p: task("") } });
    const r = await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    assert.equal(r.data.total, 2);
  } finally {
    fake.stop();
  }
});

test("409 OutdatedAncestor resyncs and resends; 429 on reads backs off", async () => {
  const { fake, session } = await setup(WRITES);
  try {
    await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    fake.conflictNextCommit = true;
    const r = await session.callTool("a@b.c", "pw", "things_edit_item", { uuid: TASK, title: "After conflict" });
    assert.equal(r.error, undefined, r.error);
    assert.equal(fake.commits.length, 1);
    fake.throttleNextRead = true;
    await new Promise((r) => setTimeout(r, 2100));
    const shown = await session.callTool("a@b.c", "pw", "things_show_task", { uuid: TASK });
    assert.equal(shown.data.title, "After conflict");
  } finally {
    fake.stop();
  }
});

test("an account reset (new history) is rebuilt instead of failing forever", async () => {
  const { fake, session } = await setup();
  try {
    await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    fake.reset("new-history", [{ [TASK]: { t: 0, e: "Task6", p: task("Recreated") } }]);
    await new Promise((r) => setTimeout(r, 2100));
    const r = await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    assert.equal(r.error, undefined, r.error);
    assert.deepEqual(r.data.items.map((t: any) => t.title), ["Recreated"]);
  } finally {
    fake.stop();
  }
});
