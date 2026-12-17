// Masking for credential material. The Things Cloud history key is a full
// read/write bearer capability (history, items and commit carry no other
// authentication), so it is treated exactly like the password: it must never
// appear in a tool result, an error string or a log line.

// First 4 + "..." + last 4 for values long enough that 8 visible characters
// leave the rest unguessable (history keys are UUID-length); anything shorter
// is fully redacted.
export function maskSecret(value: string): string {
  if (typeof value !== "string" || value === "") return "";
  return value.length >= 16 ? `${value.slice(0, 4)}...${value.slice(-4)}` : "[REDACTED]";
}

export function maskEmail(email: string): string {
  if (typeof email !== "string") return "***";
  const i = email.indexOf("@");
  if (i <= 0) return "***";
  return email[0] + "***@" + email.slice(i + 1);
}

export interface Secret {
  value: string;
  mask: string;
  // Matched case-insensitively: emails and history keys are the same
  // credential in any casing (a task note can spell them differently).
  // Passwords are case-sensitive and matched exactly.
  ci: boolean;
}

// Regex source matching value literally; letters match in either case when ci.
function literal(value: string, ci: boolean): string {
  let out = "";
  for (const ch of value) {
    const lo = ch.toLowerCase(), up = ch.toUpperCase();
    if (ci && lo !== up && lo.length === 1 && up.length === 1) out += `[${lo}${up}]`;
    else out += ch.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
  }
  return out;
}

// The spellings a secret can take in an error message (raw, or URL-encoded as
// part of a request path or query).
function variants(value: string): string[] {
  const out = new Set([value]);
  try {
    out.add(encodeURI(value));
    out.add(encodeURIComponent(value));
  } catch {}
  return [...out];
}

// Things Cloud history paths carry the history key, a read/write bearer
// capability. Any key in such a path is replaced, whether or not this process
// has ever seen it (a key from another history, a reset account, an upstream
// error). Raw and URL-encoded ("/" as %2F) spellings.
const HISTORY_PATH = /(\/version\/1\/history\/)[^/?#\s"'<>()\[\]{},;]+/gi;
const HISTORY_PATH_ENCODED = /(%2Fversion%2F1%2Fhistory%2F)(?:(?!%2F)[^/?#&\s"'<>()\[\]{},;])+/gi;

export function scrubHistoryPaths(s: string): string {
  return s.replace(HISTORY_PATH, "$1[REDACTED]").replace(HISTORY_PATH_ENCODED, "$1[REDACTED]");
}

// Collects secrets to scrub. Every configured secret is redacted whatever its
// length: a short password is still a password. Only the empty string is
// skipped (it would match everywhere).
export class Redactor {
  private secrets: Secret[] = [];
  private pattern: RegExp | null = null;
  private masks: Map<string, string> | null = null;
  private ciMasks: Map<string, string> | null = null;

  add(value: string | null | undefined, mask: string, ci = false): this {
    if (typeof value !== "string" || value === "") return this;
    for (const v of variants(value)) {
      const same = (s: Secret) => (ci || s.ci ? s.value.toLowerCase() === v.toLowerCase() : s.value === v);
      const dup = this.secrets.find(same);
      if (!dup) this.secrets.push({ value: v, mask, ci });
      else if (ci && !dup.ci) Object.assign(dup, { ci: true });
    }
    // Longest first, so a secret that contains another is replaced whole.
    this.secrets.sort((a, b) => b.value.length - a.value.length);
    this.pattern = null;
    return this;
  }

  historyKey(value: string | null | undefined): this {
    return this.add(value, typeof value === "string" ? maskSecret(value) : "[REDACTED]", true);
  }

  email(value: string | null | undefined): this {
    return this.add(value, typeof value === "string" ? maskEmail(value) : "***", true);
  }

  password(value: string | null | undefined): this {
    return this.add(value, "[REDACTED]");
  }

  // One pass over the input with every secret as an alternative (longest
  // first), so a mask that was just written is never matched again by a
  // shorter secret (a one-letter password inside "[REDACTED]").
  text(input: unknown): string {
    const s = typeof input === "string" ? input : String(input);
    if (this.secrets.length === 0) return scrubHistoryPaths(s);
    if (!this.pattern) {
      this.pattern = new RegExp(this.secrets.map((x) => literal(x.value, x.ci)).join("|"), "g");
      this.masks = new Map(this.secrets.filter((x) => !x.ci).map((x) => [x.value, x.mask]));
      this.ciMasks = new Map(this.secrets.filter((x) => x.ci).map((x) => [x.value.toLowerCase(), x.mask]));
    }
    return scrubHistoryPaths(s.replace(this.pattern, (m) => this.masks!.get(m) ?? this.ciMasks!.get(m.toLowerCase()) ?? "[REDACTED]"));
  }

  // Deep copy of a JSON value with every string (keys included) scrubbed. The
  // value is normalized through JSON first (Dates become strings, toJSON runs),
  // exactly as the MCP response will serialize it, so nothing is skipped.
  json<T>(value: T): T {
    if (value === undefined) return value;
    const walk = (v: any): any => {
      if (typeof v === "string") return this.text(v);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") {
        const out: Record<string, any> = {};
        for (const [k, x] of Object.entries(v)) out[this.text(k)] = walk(x);
        return out;
      }
      return v;
    };
    return walk(JSON.parse(JSON.stringify(value)));
  }
}

export function errorMessage(e: unknown): string {
  return String((e as any)?.message ?? e);
}

// A fixed, data-free label for an unexpected exception, safe to log and to
// return across the Worker / Durable Object boundary. Never includes the
// message, which can carry upstream text, URLs or credential material.
export function errorCategory(e: unknown): string {
  const name = (e as any)?.name;
  if (typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name)) return name;
  return typeof e === "object" && e !== null ? "Error" : typeof e;
}
