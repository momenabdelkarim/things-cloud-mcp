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

// Collects secrets to scrub. Values shorter than 4 characters are ignored so
// redaction cannot garble ordinary text; real passwords and keys are longer.
export class Redactor {
  private secrets: Secret[] = [];

  add(value: string | null | undefined, mask: string): this {
    if (typeof value !== "string" || value.length < 4) return this;
    for (const v of variants(value)) {
      if (!this.secrets.some((s) => s.value === v)) this.secrets.push({ value: v, mask });
    }
    // Longest first, so a secret that contains another is replaced whole.
    this.secrets.sort((a, b) => b.value.length - a.value.length);
    return this;
  }

  historyKey(value: string | null | undefined): this {
    return this.add(value, typeof value === "string" ? maskSecret(value) : "[REDACTED]");
  }

  email(value: string | null | undefined): this {
    return this.add(value, typeof value === "string" ? maskEmail(value) : "***");
  }

  password(value: string | null | undefined): this {
    return this.add(value, "[REDACTED]");
  }

  text(input: unknown): string {
    let s = typeof input === "string" ? input : String(input);
    for (const { value, mask } of this.secrets) s = s.split(value).join(mask);
    return s;
  }

  // Deep copy of a JSON value with every string (keys included) scrubbed.
  json<T>(value: T): T {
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
    return walk(value);
  }
}

export function errorMessage(e: unknown): string {
  return String((e as any)?.message ?? e);
}
