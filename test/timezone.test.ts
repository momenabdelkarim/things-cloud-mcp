// "Today" is the owner's calendar date (THINGS_TIMEZONE), not the UTC date.
// Upstream turned Dec 17 into Dec 18 at 17:00 in America/Phoenix (UTC-7).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { resolveTimeZone, calendarDate, setTimeZone, localToday } from "../src/clock";
import { setup, task, day } from "./fake";

// 2026-12-17 17:01 in Phoenix == 2026-12-18 00:01 UTC.
const PHX_EVENING = Date.UTC(2026, 11, 18, 0, 1, 0);

test("resolveTimeZone validates with Intl and fails closed on garbage", () => {
  assert.deepEqual(resolveTimeZone(undefined), { ok: true, timeZone: "UTC", source: "default" });
  assert.deepEqual(resolveTimeZone("  "), { ok: true, timeZone: "UTC", source: "default" });
  assert.deepEqual(resolveTimeZone("America/Phoenix"), { ok: true, timeZone: "America/Phoenix", source: "env" });
  assert.deepEqual(resolveTimeZone(" Europe/Berlin "), { ok: true, timeZone: "Europe/Berlin", source: "env" });
  for (const bad of ["Mars/Base", "PST8PDT/x", "not a zone", "America/Phoenix; rm -rf /"]) {
    const r = resolveTimeZone(bad);
    assert.equal(r.ok, false, bad);
  }
});

test("calendarDate: Dec 17 17:01 America/Phoenix is Dec 17, not Dec 18", () => {
  const sec = PHX_EVENING / 1000;
  assert.deepEqual(calendarDate(sec, "America/Phoenix"), { y: 2026, m: 11, d: 17, wd: 4 });
  assert.deepEqual(calendarDate(sec, "UTC"), { y: 2026, m: 11, d: 18, wd: 5 });
  // East of UTC the local date is ahead: 23:30 UTC on Dec 17 is already Dec 18 in Tokyo.
  assert.deepEqual(calendarDate(Date.UTC(2026, 11, 17, 23, 30) / 1000, "Asia/Tokyo"), { y: 2026, m: 11, d: 18, wd: 5 });
  // DST boundary (no DST in Phoenix; New York switches): 2026-03-08 06:59 UTC is still Mar 8 01:59 EST.
  assert.deepEqual(calendarDate(Date.UTC(2026, 2, 8, 6, 59) / 1000, "America/New_York"), { y: 2026, m: 2, d: 8, wd: 0 });
  // Just before local midnight in Phoenix.
  assert.equal(calendarDate(Date.UTC(2026, 11, 18, 6, 59, 59) / 1000, "America/Phoenix").d, 17);
  assert.equal(calendarDate(Date.UTC(2026, 11, 18, 7, 0, 0) / 1000, "America/Phoenix").d, 18);
  setTimeZone("America/Phoenix");
  assert.equal(localToday(PHX_EVENING / 1000).d, 17);
  setTimeZone("UTC");
});

async function evening(timeZone: string, run: (s: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const ctx = await setup({ timeZone, allowWrites: true });
  // A Dec 17 to-do scheduled for today and a Dec 18 one scheduled for tomorrow.
  ctx.fake.maps.push({ "4WfT7Xc9RdWkqhYbm5fQm1": { t: 0, e: "Task6", p: task("Dec 17 item", { st: 1, sr: day(2026, 12, 17), tir: day(2026, 12, 17) }) } });
  ctx.fake.maps.push({ "4WfT7Xc9RdWkqhYbm5fQm2": { t: 0, e: "Task6", p: task("Dec 18 item", { st: 2, sr: day(2026, 12, 18), tir: day(2026, 12, 18) }) } });
  mock.timers.enable({ apis: ["Date"], now: PHX_EVENING });
  try {
    await run(ctx);
  } finally {
    mock.timers.reset();
    ctx.fake.stop();
  }
}

test("America/Phoenix at 17:01 on Dec 17: today is Dec 17 in find_tasks, overview and show_task", async () => {
  await evening("America/Phoenix", async ({ session }) => {
    const today = await session.callTool("a@b.c", "pw", "things_find_tasks", { schedule: "today" });
    assert.equal(today.error, undefined, today.error);
    assert.deepEqual(today.data.items.map((t: any) => t.title), ["Dec 17 item"]);
    const ov = await session.callTool("a@b.c", "pw", "things_overview", { lookahead_days: 3 });
    assert.deepEqual(ov.data.todayTasks.map((t: any) => t.title), ["Dec 17 item"]);
    assert.deepEqual(ov.data.upcomingTasks.map((t: any) => t.title), ["Dec 18 item"]);
    const shown = await session.callTool("a@b.c", "pw", "things_show_task", { uuid: "4WfT7Xc9RdWkqhYbm5fQm1" });
    assert.equal(shown.data.schedule, "today");
    const tomorrow = await session.callTool("a@b.c", "pw", "things_show_task", { uuid: "4WfT7Xc9RdWkqhYbm5fQm2" });
    assert.equal(tomorrow.data.schedule, "upcoming");
  });
});

test("the same instant with the UTC default reproduces upstream's off-by-one (Dec 18 counts as today)", async () => {
  await evening("UTC", async ({ session }) => {
    const today = await session.callTool("a@b.c", "pw", "things_find_tasks", { schedule: "today" });
    assert.deepEqual(today.data.items.map((t: any) => t.title).sort(), ["Dec 17 item", "Dec 18 item"]);
  });
});

test("engine (writes enabled in-process, fake server only): schedule=today writes Dec 17 in Phoenix", async () => {
  await evening("America/Phoenix", async ({ session, fake }) => {
    const r = await session.callTool("a@b.c", "pw", "things_create_task", { title: "Evening task", schedule: "today" });
    assert.equal(r.error, undefined, r.error);
    const [, env] = Object.entries<any>(fake.commits[0])[0];
    assert.equal(env.p.sr, day(2026, 12, 17));
    assert.equal(env.p.tir, day(2026, 12, 17));
  });
});
