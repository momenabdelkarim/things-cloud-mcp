// Credential hygiene: the Things Cloud history key (a read/write bearer
// capability), the email and the password never appear in tool errors or in
// the things_diagnose report. Plus the owner object's fail-closed config.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Session } from "../src/session";
import { ownerCallTool, NOT_CONFIGURED } from "../src/owner";
import { Redactor, maskSecret, maskEmail, scrubHistoryPaths } from "../src/redact";
import { APIError } from "../src/things";
import { setup, Fake, MemStore, TASK, task } from "./fake";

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
    assert.match(r.error!, /^login: get authoritative history 9f3c\.\.\.4a5b: things cloud: HTTP 500$/);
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

// ---------------------------------------------------------------------------
// Regressions for the independent review (history keys through exceptions and
// upstream headers; successful results; short credentials)
// ---------------------------------------------------------------------------

test("scrubHistoryPaths redacts any history key in a path, raw or URL-encoded, known or not", () => {
  const k = "0b1e5c2d-77aa-4f10-9c3e-5d6f7a8b9c0d";
  assert.equal(scrubHistoryPaths(`GET https://cloud.culturedcode.com/version/1/history/${k}/items?start-index=3`), "GET https://cloud.culturedcode.com/version/1/history/[REDACTED]/items?start-index=3");
  assert.equal(scrubHistoryPaths(`/VERSION/1/History/${k}`), "/VERSION/1/History/[REDACTED]");
  assert.equal(scrubHistoryPaths(`x=%2Fversion%2F1%2Fhistory%2F${k}%2Fitems`), "x=%2Fversion%2F1%2Fhistory%2F[REDACTED]%2Fitems");
  assert.equal(scrubHistoryPaths("no paths here"), "no paths here");
  // The Redactor applies it to every string, with no key registered.
  assert.equal(new Redactor().text(`at /version/1/history/${k}/commit`), "at /version/1/history/[REDACTED]/commit");
  assert.deepEqual(new Redactor().json({ [`/version/1/history/${k}`]: [`/version/1/history/${k}`] }), { "/version/1/history/[REDACTED]": ["/version/1/history/[REDACTED]"] });
});

test("short configured credentials are always redacted, and masks are never re-matched", () => {
  const r = new Redactor().password("pw").historyKey("k9").email("a@b.c");
  assert.equal(r.text("pw=pw key=k9 mail=a@b.c"), "[REDACTED]=[REDACTED] key=[REDACTED] mail=a***@b.c");
  // A one-character password must not garble masks written in the same pass.
  const one = new Redactor().password("D").email("x@y.z");
  assert.equal(one.text("D x@y.z D"), "[REDACTED] x***@y.z [REDACTED]");
  // Regex metacharacters in a secret are matched literally.
  assert.equal(new Redactor().password("a.c|(").text("abc a.c|( x"), "abc [REDACTED] x");
  // Empty values are ignored (they would match everywhere).
  assert.equal(new Redactor().password("").text("unchanged"), "unchanged");
});

test("emails and history keys are masked in any casing; passwords only exactly", () => {
  const r = new Redactor().historyKey(HISTORY_KEY).email(EMAIL).password(PASSWORD);
  const upperKey = HISTORY_KEY.toUpperCase();
  const mixedEmail = "Owner.Person@Example.COM";
  const out = r.text(`key ${upperKey} mail ${mixedEmail} enc ${encodeURIComponent(mixedEmail)} pw ${PASSWORD.toLowerCase()}`);
  assert.equal(out, `key ${MASKED_KEY} mail o***@example.com enc o***@example.com pw ${PASSWORD.toLowerCase()}`);
  assert.ok(!out.toLowerCase().includes(HISTORY_KEY) && !out.toLowerCase().includes(EMAIL));
  assert.deepEqual(r.json({ [upperKey]: [mixedEmail, `x${PASSWORD}x`] }), { [MASKED_KEY]: ["o***@example.com", "x[REDACTED]x"] });
});

for (const on of ["history", "items"] as const) {
  test(`malformed JSON from the ${on} endpoint fails cleanly, with no upstream text`, async () => {
    const SNIPPET = "LEAKY-UPSTREAM-SNIPPET";
    const { fake, session } = await setup({}, (f) => {
      secrets(f);
      f.malformed = { on, body: `${SNIPPET} <html>${HISTORY_KEY}` };
    });
    try {
      const r = await session.callTool(EMAIL, PASSWORD, "things_find_areas", {});
      assert.ok(r.error, "expected an error");
      assert.match(r.error!, new RegExp(`decode ${on} response: malformed JSON`));
      assert.ok(!r.error!.includes(SNIPPET), "upstream text leaked: " + r.error);
      assert.ok(!r.error!.includes("<html>"), "upstream text leaked: " + r.error);
      assertClean(r.error!);
    } finally {
      fake.stop();
    }
  });
}

test("APIError never carries the reason phrase or an arbitrary Things-Response header", () => {
  const k = "0b1e5c2d-77aa-4f10-9c3e-5d6f7a8b9c0d";
  const e = new APIError(500, `history ${k}`);
  assert.equal(e.message, "things cloud: HTTP 500 (other)");
  assert.equal(e.status, 500);
  assert.ok(!e.message.includes(k));
  assert.equal(new APIError(409, "OutdatedAncestor").message, "things cloud: HTTP 409 (OutdatedAncestor)");
  assert.equal(new APIError(404, null).message, "things cloud: HTTP 404");
});

test("a failed Verify with an unknown history key in Things-Response and the reason phrase never exposes it", async () => {
  const unknownKey = "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d"; // never seen by the session
  const { fake, session } = await setup({}, (f) => {
    secrets(f);
    f.failVerify = { status: 503, statusText: `Unavailable for ${unknownKey}`, thingsResponse: `AccountIssue history=${unknownKey} /version/1/history/${unknownKey}` };
  });
  try {
    for (const run of [
      () => session.callTool(EMAIL, PASSWORD, "things_find_tasks", {}),
      () => ownerCallTool(session, { THINGS_EMAIL: EMAIL, THINGS_PASSWORD: PASSWORD }, "things_show_task", { uuid: TASK }),
      () => session.runDiagnose(EMAIL, PASSWORD, { maxPages: 1 }),
    ]) {
      const r = await run();
      const text = JSON.stringify(r);
      assert.ok(r.error, "expected an error: " + text);
      assert.ok(!text.includes(unknownKey), "unknown history key leaked: " + text);
      assert.ok(!text.includes(unknownKey.slice(0, 8)), "key fragment leaked: " + text);
      assert.doesNotMatch(text, /Unavailable for/);
      assert.match(r.error!, /^login: things cloud: HTTP 503 \(other\)$/);
      assertClean(text);
    }
  } finally {
    fake.stop();
  }
});

test("successful tool results are deep-redacted: things_debug_raw, things_show_task, things_find_tasks", async () => {
  const otherKey = "1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b";
  const title = `Mail ${EMAIL} pw ${PASSWORD} key ${HISTORY_KEY}`;
  const note = `Encoded ${encodeURIComponent(EMAIL)} and /version/1/history/${otherKey}/items`;
  const { fake, session } = await setup({}, secrets);
  fake.maps[1] = { [TASK]: { t: 0, e: "Task6", p: task(title, { nt: { _t: "tx", t: 1, ch: 0, v: note } }) } };
  try {
    const results = {
      things_debug_raw: await session.callTool(EMAIL, PASSWORD, "things_debug_raw", { uuid: TASK }),
      things_show_task: await session.callTool(EMAIL, PASSWORD, "things_show_task", { uuid: TASK }),
      things_find_tasks: await session.callTool(EMAIL, PASSWORD, "things_find_tasks", {}),
      via_owner: await ownerCallTool(session, { THINGS_EMAIL: EMAIL, THINGS_PASSWORD: PASSWORD }, "things_find_tasks", { contains_text: "mail" }),
    };
    for (const [name, r] of Object.entries(results)) {
      assert.equal(r.error, undefined, `${name}: ${r.error}`);
      const text = JSON.stringify(r.data);
      assertClean(text);
      assert.ok(!text.includes(otherKey), `${name}: unknown history key leaked`);
      assert.ok(text.includes("o***@example.com") && text.includes("[REDACTED]") && text.includes(MASKED_KEY), `${name}: ${text.slice(0, 300)}`);
    }
    assert.equal(results.things_show_task.data.title, `Mail o***@example.com pw [REDACTED] key ${MASKED_KEY}`);
    assert.equal(results.things_debug_raw.data.tt, `Mail o***@example.com pw [REDACTED] key ${MASKED_KEY}`);
    assert.equal(results.things_find_tasks.data.items[0].title, `Mail o***@example.com pw [REDACTED] key ${MASKED_KEY}`);
  } finally {
    fake.stop();
  }
});

test("things_diagnose reports whether the call ran the unbounded initial full sync", async () => {
  const { fake, session } = await setup({}, secrets);
  try {
    const cold = await session.runDiagnose(EMAIL, PASSWORD, { maxPages: 1 });
    assert.equal(cold.data.server.fullSyncDuringCall, true);
    const warm = await session.runDiagnose(EMAIL, PASSWORD, { maxPages: 1 });
    assert.equal(warm.data.server.fullSyncDuringCall, false);
  } finally {
    fake.stop();
  }
});
