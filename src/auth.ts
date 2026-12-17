// The single-owner front door for POST /mcp. Every request must pass, in
// order:
//   1. Origin: a browser Origin header is refused unless listed in
//      MCP_ALLOWED_ORIGINS (server-side MCP clients send none). 403.
//   2. Configuration: MCP_BEARER_TOKEN must be set (>= 32 chars), and
//      CF_ACCESS_TEAM_DOMAIN / CF_ACCESS_AUD must be both set (non-empty) or both unset.
//      Otherwise nothing is served. 503.
//   3. Bearer: Authorization: Bearer <MCP_BEARER_TOKEN>, compared in constant
//      time. 401.
//   4. Cloudflare Access (only when configured): a valid Cf-Access-Jwt-Assertion
//      for CF_ACCESS_AUD from the team's issuer. 401.
// Every authentication failure gets the same 401 so the response is no oracle.

import { accessConfig, verifyAccessJwt, AccessDeps, AccessEnv } from "./access";

export interface AuthEnv extends AccessEnv {
  MCP_BEARER_TOKEN?: string;
  MCP_ALLOWED_ORIGINS?: string;
}

export const MIN_BEARER_LENGTH = 32;

const BASE_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...headers } });
}

export const unauthorized = () => jsonResponse(401, { error: "unauthorized" }, { "WWW-Authenticate": 'Bearer realm="mcp"' });
const forbiddenOrigin = () => jsonResponse(403, { error: "forbidden_origin" });
const notConfigured = () => jsonResponse(503, { error: "server_not_configured" });

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

// Hashing first makes the comparison independent of both lengths.
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function allowedOrigins(env: AuthEnv): Set<string> {
  return new Set(
    (env.MCP_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim().replace(/\/+$/, "").toLowerCase())
      .filter(Boolean),
  );
}

export function bearerFrom(req: Request): string | null {
  const m = /^Bearer[ \t]+([^\s]+)[ \t]*$/i.exec(req.headers.get("Authorization") ?? "");
  return m ? m[1] : null;
}

// Returns null when the request may proceed, otherwise the response to send.
export async function authenticate(req: Request, env: AuthEnv, deps: AccessDeps): Promise<Response | null> {
  const origin = req.headers.get("Origin");
  if (origin !== null && !allowedOrigins(env).has(origin.trim().toLowerCase())) return forbiddenOrigin();

  const expected = (env.MCP_BEARER_TOKEN ?? "").trim();
  if (expected.length < MIN_BEARER_LENGTH) return notConfigured();
  const access = accessConfig(env);
  if (!access.ok) return notConfigured();

  const provided = bearerFrom(req);
  if (provided === null || !(await constantTimeEqual(provided, expected))) return unauthorized();

  if (access.config) {
    const r = await verifyAccessJwt(req.headers.get("Cf-Access-Jwt-Assertion"), access.config, deps);
    if (!r.ok) return unauthorized();
  }
  return null;
}
