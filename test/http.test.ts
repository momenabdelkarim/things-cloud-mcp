// The Worker's front door: routes, bearer auth, Origin, Cloudflare Access JWT
// validation and the read-only tool surface. Runs the real request handler
// (src/http.ts) with a stub Durable Object; nothing leaves the process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRequest, WorkerEnv, OWNER_OBJECT, MAX_BODY_BYTES } from "../src/http";
import { READ_ONLY_TOOLS, WRITE_TOOLS } from "../src/policy";
import { resetAccessKeyCache, accessConfig, AccessDeps } from "../src/access";

const TOKEN = "t".repeat(16) + "0123456789abcdef0123456789abcdef"; // 48 chars
const TEAM = "myteam";
const ISSUER = "https://myteam.cloudflareaccess.com";
const AUD = "aud-tag-0123456789";

interface Calls {
  names: string[];
  objects: string[];
}

function env(overrides: Partial<WorkerEnv> = {}, calls: Calls = { names: [], objects: [] }, reply: (name: string) => any = () => ({ data: { ok: true } })): WorkerEnv {
  return {
    MCP_BEARER_TOKEN: TOKEN,
    ACCOUNT: {
      getByName(name: string) {
        calls.objects.push(name);
        return {
          async callTool(tool: string) {
            calls.names.push(tool);
            return reply(tool);
          },
        };
      },
    },
    ...overrides,
  };
}

const noNetwork: AccessDeps = {
  fetch: async () => {
    throw new Error("unexpected network access");
  },
  now: () => Math.floor(Date.now() / 1000),
};

function rpc(method: string, params: any = {}, headers: Record<string, string> = {}, id: any = 1): Request {
  return new Request("https://worker.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

async function call(req: Request, e: WorkerEnv, deps: AccessDeps = noNetwork) {
  const res = await handleRequest(req, e, deps);
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

test("no /d/:uuid diagnose sharing route, no OAuth server, no static site: all 404", async () => {
  const calls = { names: [], objects: [] };
  for (const path of [
    "/d/test",
    "/d/123e4567-e89b-12d3-a456-426614174000",
    "/register",
    "/authorize",
    "/token",
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/",
    "/docs",
    "/mcp/",
  ]) {
    for (const method of ["GET", "POST"]) {
      const r = await call(new Request("https://worker.example" + path, { method, headers: { Authorization: `Bearer ${TOKEN}` }, body: method === "POST" ? "{}" : undefined }), env({}, calls));
      assert.equal(r.status, 404, `${method} ${path}`);
    }
  }
  assert.deepEqual(calls.objects, []);
});

test("/health is unauthenticated and returns exactly { ok: true, mode: 'read-only' }", async () => {
  const r = await call(new Request("https://worker.example/health"), env({ MCP_BEARER_TOKEN: undefined }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, mode: "read-only" });
  assert.equal((await call(new Request("https://worker.example/health", { method: "POST" }), env())).status, 405);
});

// ---------------------------------------------------------------------------
// Bearer auth
// ---------------------------------------------------------------------------

test("bearer: missing MCP_BEARER_TOKEN secret fails closed with 503, even with a token", async () => {
  const calls = { names: [], objects: [] };
  for (const secret of [undefined, "", "   ", "short-token"]) {
    const r = await call(rpc("tools/list"), env({ MCP_BEARER_TOKEN: secret }, calls));
    assert.equal(r.status, 503, `secret=${JSON.stringify(secret)}`);
    assert.deepEqual(r.body, { error: "server_not_configured" });
  }
  // A secret shorter than 32 characters is treated as unset.
  const r = await call(rpc("tools/list", {}, { Authorization: "Bearer " + "x".repeat(31) }), env({ MCP_BEARER_TOKEN: "x".repeat(31) }, calls));
  assert.equal(r.status, 503);
  assert.deepEqual(calls.objects, []);
});

test("bearer: missing, wrong or non-Bearer credentials get the same 401", async () => {
  const calls = { names: [], objects: [] };
  const attempts: Record<string, string>[] = [
    { Authorization: "" },
    { Authorization: `Bearer ${TOKEN}x` },
    { Authorization: `Bearer ${TOKEN.slice(0, -1)}` },
    { Authorization: "Bearer " },
    { Authorization: `Basic ${btoa("a@b.c:" + TOKEN)}` },
    { Authorization: TOKEN },
    { Authorization: `Bearer ${TOKEN} extra` },
  ];
  for (const h of attempts) {
    const r = await call(rpc("tools/call", { name: "things_find_areas", arguments: {} }, h), env({}, calls));
    assert.equal(r.status, 401, JSON.stringify(h));
    assert.deepEqual(r.body, { error: "unauthorized" });
    assert.match(r.headers.get("WWW-Authenticate") ?? "", /^Bearer /);
    assert.equal(r.headers.get("Cache-Control"), "no-store");
  }
  const noHeader = new Request("https://worker.example/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) });
  assert.equal((await call(noHeader, env({}, calls))).status, 401);
  // Unauthenticated GET is refused before the method check.
  assert.equal((await call(new Request("https://worker.example/mcp"), env({}, calls))).status, 401);
  assert.deepEqual(calls.objects, []);
});

test("bearer: the valid token is accepted (initialize, ping, notifications, GET 405)", async () => {
  const init = await call(rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }), env());
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: false } });
  assert.match(init.body.result.serverInfo.name, /read-only/);
  assert.equal((await call(rpc("ping"), env())).body.result !== undefined, true);
  const lower = await call(rpc("ping", {}, { Authorization: `bearer ${TOKEN}` }), env());
  assert.equal(lower.status, 200, "scheme is case-insensitive");
  const note = new Request("https://worker.example/mcp", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  assert.equal((await handleRequest(note, env(), noNetwork)).status, 202);
  const get = await call(new Request("https://worker.example/mcp", { headers: { Authorization: `Bearer ${TOKEN}` } }), env());
  assert.equal(get.status, 405);
});

test("browser Origin headers are refused unless allowlisted", async () => {
  const calls = { names: [], objects: [] };
  for (const origin of ["https://evil.example", "null", "http://localhost:3000"]) {
    const r = await call(rpc("tools/list", {}, { Origin: origin }), env({}, calls));
    assert.equal(r.status, 403, origin);
    assert.deepEqual(r.body, { error: "forbidden_origin" });
  }
  const ok = await call(rpc("tools/list", {}, { Origin: "https://app.example" }), env({ MCP_ALLOWED_ORIGINS: "https://other.example, https://app.example/" }));
  assert.equal(ok.status, 200);
  assert.deepEqual(calls.objects, []);
});

test("oversized bodies are refused before parsing", async () => {
  const big = new Request("https://worker.example/mcp", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: "x".repeat(MAX_BODY_BYTES + 1) });
  assert.equal((await call(big, env())).status, 413);
});

// ---------------------------------------------------------------------------
// Read-only tool surface
// ---------------------------------------------------------------------------

test("tools/list exposes exactly the 10 read-only tools, including things_debug_raw and things_diagnose", async () => {
  const r = await call(rpc("tools/list"), env());
  const names: string[] = r.body.result.tools.map((t: any) => t.name);
  assert.deepEqual(names, [...READ_ONLY_TOOLS]);
  assert.equal(names.length, 10);
  assert.ok(names.includes("things_debug_raw"));
  assert.ok(names.includes("things_diagnose"));
  for (const w of WRITE_TOOLS) assert.ok(!names.includes(w), `${w} must not be listed`);
  for (const t of r.body.result.tools) {
    assert.equal(t.annotations.readOnlyHint, true, t.name);
    assert.equal(t.annotations.destructiveHint, false, t.name);
  }
  const diagnose = r.body.result.tools.find((t: any) => t.name === "things_diagnose");
  assert.equal(diagnose.outputSchema.properties.data.properties.shareUrl, undefined);
  assert.doesNotMatch(JSON.stringify(diagnose), /shareUrl|\/d\//);
});

test("tools/call: every write tool is unknown and never reaches the Durable Object", async () => {
  const calls = { names: [], objects: [] };
  for (const name of [...WRITE_TOOLS, "things_nope", "", "__proto__"]) {
    const r = await call(rpc("tools/call", { name, arguments: { uuid: "x", confirm: true } }), env({}, calls));
    assert.equal(r.status, 200);
    assert.equal(r.body.error.code, -32602, name);
    assert.match(r.body.error.message, /not found/);
  }
  assert.deepEqual(calls.names, []);
});

test("tools/call: read tools go to the single 'owner' object; text repeats structuredContent", async () => {
  const calls = { names: [], objects: [] };
  const r = await call(rpc("tools/call", { name: "things_find_areas", arguments: {} }), env({}, calls, () => ({ data: [{ uuid: "a", title: "Work" }] })));
  assert.deepEqual(calls.objects, [OWNER_OBJECT]);
  assert.deepEqual(calls.names, ["things_find_areas"]);
  assert.deepEqual(r.body.result.structuredContent, { data: [{ uuid: "a", title: "Work" }] });
  assert.deepEqual(JSON.parse(r.body.result.content[0].text), r.body.result.structuredContent);
  const err = await call(rpc("tools/call", { name: "things_show_task", arguments: {} }), env({}, calls, () => ({ error: "uuid is required" })));
  assert.equal(err.body.result.isError, true);
  assert.equal(err.body.result.content[0].text, "uuid is required");
});

test("an object failure is reported without the Things email or password", async () => {
  const email = "owner.person@example.com", password = "correct horse battery staple";
  const e = env({ THINGS_EMAIL: email, THINGS_PASSWORD: password }, { names: [], objects: [] }, () => {
    throw new Error(`boom for ${email} with ${password} (${encodeURIComponent(email)})`);
  });
  const original = console.error;
  const logged: string[] = [];
  console.error = (...a: any[]) => logged.push(a.join(" "));
  try {
    const r = await call(rpc("tools/call", { name: "things_overview", arguments: {} }), e);
    const text = r.body.result.content[0].text;
    assert.equal(r.body.result.isError, true);
    for (const s of [text, ...logged]) {
      assert.ok(!s.includes(email) && !s.includes(password) && !s.includes(encodeURIComponent(email)), s);
      assert.doesNotMatch(s, /boom/, "the raw exception message must not be forwarded or logged");
    }
    assert.match(text, /^internal error: /);
    assert.deepEqual(logged, ["tool things_overview failed: Error"]);
  } finally {
    console.error = original;
  }
});

// Regression (review finding: history keys escaping through exceptions & logs).
test("a Durable Object exception carrying /version/1/history/<key>/items never reaches the client or the log", async () => {
  const unknownKey = "0b1e5c2d-77aa-4f10-9c3e-5d6f7a8b9c0d"; // never registered with any Redactor
  const e = env({ THINGS_EMAIL: "o@example.com", THINGS_PASSWORD: "pw" }, { names: [], objects: [] }, () => {
    const err = new TypeError(`fetch failed: GET https://cloud.culturedcode.com/version/1/history/${unknownKey}/items?start-index=0 (also %2Fversion%2F1%2Fhistory%2F${unknownKey}%2Fitems)`);
    throw err;
  });
  const original = console.error;
  const logged: string[] = [];
  console.error = (...a: any[]) => logged.push(a.join(" "));
  try {
    const r = await call(rpc("tools/call", { name: "things_find_tasks", arguments: {} }), e);
    const raw = JSON.stringify(r.body);
    for (const s of [raw, ...logged]) {
      assert.ok(!s.includes(unknownKey), "history key leaked: " + s);
      assert.ok(!s.includes(unknownKey.slice(0, 8)), "history key fragment leaked: " + s);
      assert.doesNotMatch(s, /\/version\/1\/history/);
    }
    assert.equal(r.body.result.isError, true);
    assert.deepEqual(logged, ["tool things_find_tasks failed: TypeError"]);
  } finally {
    console.error = original;
  }
});

test("the Worker scrubs object results too: email, password and any history path", async () => {
  const email = "owner.person@example.com", password = "pw7";
  const key = "4c1d2e3f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
  const e = env({ THINGS_EMAIL: email, THINGS_PASSWORD: password }, { names: [], objects: [] }, () => ({
    data: [{ uuid: "a", title: `mail ${email} pw ${password}`, note: `see /version/1/history/${key}/items` }],
  }));
  const r = await call(rpc("tools/call", { name: "things_find_tasks", arguments: {} }), e);
  const raw = JSON.stringify(r.body);
  assert.ok(!raw.includes(email) && !raw.includes(password) && !raw.includes(key), raw);
  assert.equal(r.body.result.structuredContent.data[0].title, "mail o***@example.com pw [REDACTED]");
  assert.equal(r.body.result.structuredContent.data[0].note, "see /version/1/history/[REDACTED]/items");
  assert.deepEqual(JSON.parse(r.body.result.content[0].text), r.body.result.structuredContent);
});

// ---------------------------------------------------------------------------
// Cloudflare Access JWT (optional second factor)
// ---------------------------------------------------------------------------

const enc = (o: any) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");

async function keyPair() {
  return crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
}

async function sign(key: CryptoKey, header: any, claims: any): Promise<string> {
  const input = enc(header) + "." + enc(claims);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input)));
  return input + "." + Buffer.from(sig).toString("base64url");
}

async function accessFixture() {
  resetAccessKeyCache();
  const good = await keyPair();
  const other = await keyPair();
  const jwk: any = await crypto.subtle.exportKey("jwk", good.publicKey);
  const certsRequests: string[] = [];
  const nowSec = 1_800_000_000;
  const deps: AccessDeps = {
    fetch: async (url: string) => {
      certsRequests.push(url);
      if (url !== `${ISSUER}/cdn-cgi/access/certs`) throw new Error("wrong JWKS url " + url);
      return new Response(JSON.stringify({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] }), { status: 200 });
    },
    now: () => nowSec,
  };
  const claims = { aud: [AUD], iss: ISSUER, exp: nowSec + 600, nbf: nowSec - 10, iat: nowSec - 10, type: "app", common_name: "svc.access" };
  const token = (c: any = {}, h: any = {}, key = good.privateKey) => sign(key, { alg: "RS256", kid: "k1", typ: "JWT", ...h }, { ...claims, ...c });
  const e = (overrides: Partial<WorkerEnv> = {}, calls?: Calls) => env({ CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD, ...overrides }, calls);
  return { deps, token, e, other, certsRequests, nowSec };
}

test("access: a partial or invalid Access configuration fails closed with 503", async () => {
  const { deps, token } = await accessFixture();
  const jwt = await token();
  for (const overrides of [
    { CF_ACCESS_TEAM_DOMAIN: TEAM },
    { CF_ACCESS_AUD: AUD },
    { CF_ACCESS_TEAM_DOMAIN: "evil.example.com", CF_ACCESS_AUD: AUD },
    { CF_ACCESS_TEAM_DOMAIN: "https://myteam.cloudflareaccess.com.evil.example", CF_ACCESS_AUD: AUD },
  ]) {
    const r = await call(rpc("tools/list", {}, { "Cf-Access-Jwt-Assertion": jwt }), env(overrides), deps);
    assert.equal(r.status, 503, JSON.stringify(overrides));
  }
});

// Regression (review finding: blank Access env vars must fail closed).
test("access: a configured-but-blank CF_ACCESS_* value fails closed; only unset means off", async () => {
  assert.deepEqual(accessConfig({}), { ok: true, config: null });
  assert.deepEqual(accessConfig({ CF_ACCESS_TEAM_DOMAIN: undefined, CF_ACCESS_AUD: undefined }), { ok: true, config: null });
  for (const bad of [
    { CF_ACCESS_TEAM_DOMAIN: "", CF_ACCESS_AUD: "" },
    { CF_ACCESS_TEAM_DOMAIN: "   ", CF_ACCESS_AUD: "\t\n" },
    { CF_ACCESS_TEAM_DOMAIN: "" },
    { CF_ACCESS_AUD: "   " },
    { CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: " " },
    { CF_ACCESS_TEAM_DOMAIN: "  ", CF_ACCESS_AUD: AUD },
  ]) {
    assert.equal(accessConfig(bad).ok, false, JSON.stringify(bad));
    const calls = { names: [], objects: [] };
    const r = await call(rpc("tools/call", { name: "things_find_areas", arguments: {} }), env(bad, calls));
    assert.equal(r.status, 503, JSON.stringify(bad));
    assert.deepEqual(calls.names, [], "nothing may reach the object");
  }
});

test("access: team domain accepts '<team>', '<team>.cloudflareaccess.com' and the https URL", async () => {
  const { deps, token } = await accessFixture();
  const jwt = await token();
  for (const team of ["myteam", "myteam.cloudflareaccess.com", "https://myteam.cloudflareaccess.com/"]) {
    const r = await call(rpc("tools/list", {}, { "Cf-Access-Jwt-Assertion": jwt }), env({ CF_ACCESS_TEAM_DOMAIN: team, CF_ACCESS_AUD: AUD }), deps);
    assert.equal(r.status, 200, team);
  }
});

test("access: missing or invalid JWTs are rejected with 401; a valid JWT plus the bearer passes", async () => {
  const { deps, token, e, other, nowSec, certsRequests } = await accessFixture();
  const calls = { names: [], objects: [] };
  const bad: Record<string, string | null> = {
    missing: null,
    garbage: "not.a.jwt",
    twoParts: "abc.def",
    otherKey: await token({}, {}, other.privateKey),
    wrongAud: await token({ aud: ["someone-else"] }),
    wrongIss: await token({ iss: "https://other.cloudflareaccess.com" }),
    expired: await token({ exp: nowSec - 3600 }),
    noExp: await token({ exp: undefined }),
    notYetValid: await token({ nbf: nowSec + 3600 }),
    issuedInFuture: await token({ iat: nowSec + 3600 }),
    unknownKid: await token({}, { kid: "k2" }),
    algNone: enc({ alg: "none", kid: "k1" }) + "." + enc({ aud: [AUD], iss: ISSUER, exp: nowSec + 600 }) + ".",
    algHS256: (await token({}, { alg: "HS256" })),
  };
  // A signature from the right key over different claims.
  const valid = await token();
  const [h, , s] = valid.split(".");
  bad.tamperedClaims = h + "." + enc({ aud: [AUD], iss: ISSUER, exp: nowSec + 99999 }) + "." + s;
  for (const [name, jwt] of Object.entries(bad)) {
    const headers: Record<string, string> = jwt === null ? {} : { "Cf-Access-Jwt-Assertion": jwt };
    const r = await call(rpc("tools/call", { name: "things_find_areas", arguments: {} }, headers), e({}, calls), deps);
    assert.equal(r.status, 401, name);
    assert.deepEqual(r.body, { error: "unauthorized" }, name);
  }
  assert.deepEqual(calls.objects, []);

  // Valid JWT but wrong bearer: still 401 (both factors are required).
  const wrongBearer = await call(rpc("tools/list", {}, { "Cf-Access-Jwt-Assertion": valid, Authorization: "Bearer " + "z".repeat(48) }), e(), deps);
  assert.equal(wrongBearer.status, 401);

  const ok = await call(rpc("tools/call", { name: "things_find_areas", arguments: {} }, { "Cf-Access-Jwt-Assertion": valid }), e({}, calls), deps);
  assert.equal(ok.status, 200);
  assert.deepEqual(calls.names, ["things_find_areas"]);
  // aud may also be a plain string.
  const audString = await call(rpc("tools/list", {}, { "Cf-Access-Jwt-Assertion": await token({ aud: AUD }) }), e(), deps);
  assert.equal(audString.status, 200);
  // The JWKS is cached: one fetch for the whole test, plus at most one key-rotation refetch.
  assert.ok(certsRequests.length >= 1 && certsRequests.length <= 2, String(certsRequests.length));
});

test("access: an unreachable JWKS fails closed", async () => {
  resetAccessKeyCache();
  const { token } = await accessFixture();
  resetAccessKeyCache();
  const deps: AccessDeps = { fetch: async () => new Response("nope", { status: 500 }), now: () => 1_800_000_000 };
  const r = await call(rpc("tools/list", {}, { "Cf-Access-Jwt-Assertion": await token() }), env({ CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD }), deps);
  assert.equal(r.status, 401);
});
