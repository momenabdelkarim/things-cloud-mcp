// Cloudflare Access JWT validation (Cf-Access-Jwt-Assertion), per
// https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
// RS256 signature against the team's JWKS, then iss, aud, exp and nbf.

export interface AccessEnv {
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
}

export interface AccessConfig {
  issuer: string; // https://<team>.cloudflareaccess.com
  certsUrl: string; // <issuer>/cdn-cgi/access/certs
  audience: string; // the Access application's AUD tag
}

export interface AccessDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  now: () => number; // Unix seconds
}

export type AccessConfigResult = { ok: true; config: AccessConfig | null } | { ok: false; error: string };

const TEAM_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const CLOCK_SKEW_SEC = 60;
const KEYS_TTL_MS = 10 * 60_000;
const REFETCH_MIN_INTERVAL_MS = 30_000;
const MAX_JWKS_BYTES = 64 << 10;

// Access is enabled when either variable is present, and then both must be
// valid: a half-configured check fails closed instead of being skipped. Only an
// absent variable (undefined) means "off"; a variable that is set but empty or
// whitespace is a configuration mistake (a botched `wrangler secret put`) and
// also fails closed.
export function accessConfig(env: AccessEnv): AccessConfigResult {
  const rawTeam = env.CF_ACCESS_TEAM_DOMAIN, rawAud = env.CF_ACCESS_AUD;
  if (rawTeam === undefined && rawAud === undefined) return { ok: true, config: null };
  const team = typeof rawTeam === "string" ? rawTeam.trim() : "";
  const aud = typeof rawAud === "string" ? rawAud.trim() : "";
  if (!team || !aud) return { ok: false, error: "CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must both be set and non-empty" };
  let host = team.toLowerCase().replace(/^https:\/\//, "").replace(/\/+$/, "");
  if (!host.includes(".")) host = `${host}.cloudflareaccess.com`;
  if (!TEAM_HOST.test(host)) return { ok: false, error: "CF_ACCESS_TEAM_DOMAIN must be <team> or <team>.cloudflareaccess.com" };
  const issuer = `https://${host}`;
  return { ok: true, config: { issuer, certsUrl: `${issuer}/cdn-cgi/access/certs`, audience: aud } };
}

function b64urlBytes(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("bad base64url");
  let b = s.replace(/-/g, "+").replace(/_/g, "/");
  while (b.length % 4) b += "=";
  return Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
}

function b64urlJSON(s: string): any {
  return JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
}

interface KeySet {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

const keyCache = new Map<string, KeySet>();

export function resetAccessKeyCache(): void {
  keyCache.clear();
}

async function fetchKeys(config: AccessConfig, deps: AccessDeps): Promise<KeySet> {
  const resp = await deps.fetch(config.certsUrl, { headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(5_000) });
  if (resp.status !== 200) throw new Error(`JWKS fetch returned ${resp.status}`);
  const text = await resp.text();
  if (text.length > MAX_JWKS_BYTES) throw new Error("JWKS too large");
  const body = JSON.parse(text);
  const keys = new Map<string, CryptoKey>();
  for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
    if (!jwk || jwk.kty !== "RSA" || typeof jwk.kid !== "string" || (jwk.alg !== undefined && jwk.alg !== "RS256")) continue;
    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      keys.set(jwk.kid, key);
    } catch {}
  }
  const set = { keys, fetchedAt: Date.now() };
  keyCache.set(config.certsUrl, set);
  return set;
}

async function keyFor(config: AccessConfig, kid: string, deps: AccessDeps): Promise<CryptoKey | null> {
  let set = keyCache.get(config.certsUrl);
  const age = set ? Date.now() - set.fetchedAt : Infinity;
  if (!set || age > KEYS_TTL_MS) set = await fetchKeys(config, deps);
  else if (!set.keys.has(kid) && age > REFETCH_MIN_INTERVAL_MS) set = await fetchKeys(config, deps); // key rotation
  return set.keys.get(kid) ?? null;
}

export type AccessResult = { ok: true; claims: Record<string, any> } | { ok: false; reason: string };

export async function verifyAccessJwt(token: string | null | undefined, config: AccessConfig, deps: AccessDeps): Promise<AccessResult> {
  if (!token) return { ok: false, reason: "missing Cf-Access-Jwt-Assertion" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed token" };
  let header: any, claims: any, signature: Uint8Array;
  try {
    header = b64urlJSON(parts[0]);
    claims = b64urlJSON(parts[1]);
    signature = b64urlBytes(parts[2]);
  } catch {
    return { ok: false, reason: "malformed token" };
  }
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string") return { ok: false, reason: "unsupported token header" };
  let key: CryptoKey | null;
  try {
    key = await keyFor(config, header.kid, deps);
  } catch {
    return { ok: false, reason: "signing keys unavailable" };
  }
  if (!key) return { ok: false, reason: "unknown signing key" };
  const signed = new TextEncoder().encode(parts[0] + "." + parts[1]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed);
  if (!valid) return { ok: false, reason: "bad signature" };
  if (!claims || typeof claims !== "object") return { ok: false, reason: "malformed claims" };
  if (claims.iss !== config.issuer) return { ok: false, reason: "wrong issuer" };
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(config.audience)) return { ok: false, reason: "wrong audience" };
  const now = deps.now();
  if (typeof claims.exp !== "number" || now > claims.exp + CLOCK_SKEW_SEC) return { ok: false, reason: "expired" };
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || now + CLOCK_SKEW_SEC < claims.nbf)) return { ok: false, reason: "not yet valid" };
  if (claims.iat !== undefined && (typeof claims.iat !== "number" || now + CLOCK_SKEW_SEC < claims.iat)) return { ok: false, reason: "issued in the future" };
  return { ok: true, claims };
}
