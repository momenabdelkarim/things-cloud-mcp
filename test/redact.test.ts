// Credential hygiene: the Things Cloud history key (a read/write bearer
// capability), the email and the password never appear in tool errors or in
// the things_diagnose report. Plus the owner object's fail-closed config.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Session } from "../src/session";
import { ownerCallTool, NOT_CONFIGURED } from "../src/owner";
import { Redactor, maskSecret, maskEmail } from "../src/redact";
import { setup, Fake, MemStore, TASK } from "./fake";

const HISTORY_KEY = "9f3c2a7e-41b8-4d6e-a0c5-7b1e2d3f4a5b";
const EMAIL = "owner.person@example.com";
const PASSWORD = "S3cret-Things-Passw0rd!";
const MASKED_KEY = "9f3c...4a5b";

const secrets = (f: Fake) => {
  f.hid = HISTORY_KEY;
  f.email = EMAIL;
  f.password = PASSWORD;
};

function assertClean(text: string) {
  assert.ok(!text.includes(HISTORY_KEY), "raw history key leaked: " + text.slice(0, 300));
  assert.ok(!text.includes(EMAIL), "email leaked");
  assert.ok(!text.includes(encodeURIComponent(EMAIL)), "encoded email leaked");
  assert.ok(!text.includes(PASSWORD), "password leaked");
}

test("maskSecret and maskEmail", () => {
  assert.equal(maskSecret(HISTORY_KEY), MASKED_KEY);
  assert.equal(maskSecret("short-key"), "[REDACTED]");
  assert.equal(maskSecret(""), "");
  assert.equal(maskEmail(EMAIL), "o***@example.com");
  assert.equal(maskEmail("nope"), "***");
  const r = new Redactor().historyKey(HISTORY_KEY).email(EMAIL).password(PASSWORD);
  assert.equal(r.text(`key ${HISTORY_KEY} for ${EMAIL} (${encodeURIComponent(EMAIL)}) pw ${PASSWORD}`), `key ${MASKED_KEY} for o***@example.com (o***@example.com) pw [REDACTED]`);
  assert.deepEqual(r.json({ [HISTORY_KEY]: [HISTORY_KEY, 1, null, { e: EMAIL }] }), { [MASKED_KEY]: [MASKED_KEY, 1, null, { e: "o***@example.com" }] });
});

test("session.ts: a history lookup failure after Verify reports a masked history key", async () => {
  const { fake, session } = await setup({}, (f) => {
    secrets(f);
    f.failHistoryGet = true;
  });
  try {
    const r = await session.callTool(EMAIL, PASSWORD, "things_find_areas", {});
    assert.ok(r.error, "expected an error");
    assert.match(r.error!, /^login: get authoritative history 9f3c\.\.\.4a5b: things cloud: 500/);
    assertClean(r.error!);
  } finally {
    fake.stop();
  }
});

test("things_diagnose: report is returned inline with history key and email masked, no titles, no share URL", async () => {
  const { fake, session } = await setup({ timeZone: "America/Phoenix" }, secrets);
  try {
    const r = await session.runDiagnose(EMAIL, PASSWORD, { maxPages: 100 });
    assert.equal(r.error, undefined, r.error);
    const text = JSON.stringify(r.data);
    assertClean(text);
    assert.ok(text.includes(MASKED_KEY), "masked key should be present for debugging");
    assert.equal(r.data.shareUrl, undefined);
    assert.doesNotMatch(text, /\/d\/|shareUrl/);
    assert.doesNotMatch(text, /Write report/, "task titles must not appear");
    const s1 = r.data.steps[0];
    assert.equal(s1.status, "pass");
    assert.equal(s1.details.historyKey, MASKED_KEY);
    assert.equal(s1.details.email, "o***@example.com");
    const s2 = r.data.steps[1];
    assert.equal(s2.details.ownHistoryKey, MASKED_KEY);
    assert.equal(s2.details.selectedHistory, MASKED_KEY);
    assert.equal(s2.details.allHistories[0].id, MASKED_KEY);
    // own-history-keys now sends the Password header like the Go SDK, so step 2 has no warning.
    assert.deepEqual(r.data.warnings, []);
    assert.equal(r.data.summary.failed, 0);
    for (const t of r.data.steps[3].details.tailItems ?? []) assert.equal(t.title, undefined);
    assert.equal(r.data.server.mode, "read-only");
    assert.equal(r.data.server.timeZone, "America/Phoenix");
    assert.equal(r.data.server.cache.historyKey, MASKED_KEY);
  } finally {
    fake.stop();
  }
});

test("things_diagnose: max_pages bounds the full-history fetch", async () => {
  const { fake, session } = await setup({}, (f) => {
    secrets(f);
  });
  try {
    for (let i = 0; i < 6; i++) fake.maps.push({ ["S" + (i + 2)]: { t: 1, e: "Settings5", p: {} } });
    const r = await session.runDiagnose(EMAIL, PASSWORD, { maxPages: 2 });
    const s4 = r.data.steps[3];
    assert.equal(s4.status, "warn");
    assert.equal(s4.details.truncated, true);
    assert.equal(s4.details.paginationPages, 2);
    assert.ok(r.data.warnings.some((w: string) => /max_pages=2/.test(w)));
  } finally {
    fake.stop();
  }
});

test("owner: tool calls fail closed until THINGS_EMAIL and THINGS_PASSWORD are set, with no network access", async () => {
  // An endpoint nothing listens on: any request would surface as a fetch error.
  const session = new Session(new MemStore(), "http://127.0.0.1:9");
  for (const env of [{}, { THINGS_EMAIL: EMAIL }, { THINGS_PASSWORD: PASSWORD }, { THINGS_EMAIL: "  ", THINGS_PASSWORD: PASSWORD }]) {
    const r = await ownerCallTool(session, env, "things_find_areas", {});
    assert.equal(r.error, NOT_CONFIGURED);
    assertClean(r.error!);
    assert.equal((await ownerCallTool(session, env, "things_diagnose", {})).error, NOT_CONFIGURED);
  }
});

test("owner: write tools and unknown tools are refused before credentials are even read", async () => {
  const session = new Session(new MemStore(), "http://127.0.0.1:9");
  for (const name of ["things_create_task", "things_edit_item", "things_delete_area", "nope"]) {
    const r = await ownerCallTool(session, { THINGS_EMAIL: EMAIL, THINGS_PASSWORD: PASSWORD }, name, {});
    assert.match(r.error!, /not found.*read-only/);
  }
});

test("owner: an invalid THINGS_TIMEZONE fails closed; max_pages is validated", async () => {
  const session = new Session(new MemStore(), "http://127.0.0.1:9");
  const env = { THINGS_EMAIL: EMAIL, THINGS_PASSWORD: PASSWORD };
  const r = await ownerCallTool(session, { ...env, THINGS_TIMEZONE: "Mars/Olympus_Mons" }, "things_find_areas", {});
  assert.match(r.error!, /THINGS_TIMEZONE "Mars\/Olympus_Mons" is not a valid IANA time zone/);
  for (const max_pages of [0, 1001, 2.5, "x"]) {
    const d = await ownerCallTool(session, env, "things_diagnose", { max_pages });
    assert.match(d.error!, /max_pages must be an integer between 1 and 1000/);
  }
});

test("owner: reads go through with configured credentials and the configured zone", async () => {
  const { fake, session } = await setup({}, secrets);
  try {
    const r = await ownerCallTool(session, { THINGS_EMAIL: EMAIL, THINGS_PASSWORD: PASSWORD, THINGS_TIMEZONE: "America/Phoenix" }, "things_find_areas", {});
    assert.equal(r.error, undefined, r.error);
    assert.deepEqual(r.data.map((a: any) => a.title), ["Work"]);
    const wrong = await ownerCallTool(session, { THINGS_EMAIL: EMAIL, THINGS_PASSWORD: "wrong-password-123" }, "things_show_task", { uuid: TASK });
    assert.match(wrong.error!, /^login: unauthorized/);
    assert.ok(!wrong.error!.includes("wrong-password-123"));
  } finally {
    fake.stop();
  }
});

test("read-only Session: write tools never reach Things Cloud, not even a sync", async () => {
  const { fake, session } = await setup();
  try {
    await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    const before = fake.requests.length;
    for (const [name, args] of [
      ["things_create_task", { title: "x" }],
      ["things_edit_item", { uuid: TASK, title: "x" }],
      ["things_delete_area", { uuid: "x", confirm: true }],
    ] as const) {
      const r = await session.callTool("a@b.c", "pw", name, args);
      assert.match(r.error!, /read-only/);
    }
    assert.equal(fake.requests.length, before);
    assert.equal(fake.commits.length, 0);
    assert.ok(!fake.requests.some((r) => r.method === "POST"));
  } finally {
    fake.stop();
  }
});

test("a failed persist drops the in-memory graph; the next call reloads and catches up", async () => {
  const { fake, store, session } = await setup();
  try {
    await session.callTool("a@b.c", "pw", "things_find_tasks", {});
    fake.maps.push({ [TASK]: { t: 1, e: "Task6", p: { tt: "Renamed on the Mac" } } });
    await new Promise((r) => setTimeout(r, 2100));
    store.failNextSave = true;
    const failed = await session.callTool("a@b.c", "pw", "things_show_task", { uuid: TASK });
    assert.match(failed.error!, /^sync: persist: disk full/);
    const r = await session.callTool("a@b.c", "pw", "things_show_task", { uuid: TASK });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.data.title, "Renamed on the Mac");
    // Storage caught up too: a fresh session (an evicted object) sees the rename.
    assert.equal(JSON.parse(store.rows.get(`task|${TASK}`)!).title, "Renamed on the Mac");
    assert.equal(store.meta!.cursor.loadedServerIndex, fake.maps.length);
  } finally {
    fake.stop();
  }
});
