// What the owner's Durable Object does for one tool call. The Things
// credentials are read here, from the Worker secrets bound to the object, and
// never cross the Worker-to-object RPC boundary or come from a request.

import { Session } from "./session";
import { isReadOnlyTool } from "./policy";
import { resolveTimeZone } from "./clock";
import { errorCategory } from "./redact";
import type { ToolResponse } from "./http";

export interface OwnerEnv {
  THINGS_EMAIL?: string;
  THINGS_PASSWORD?: string;
  THINGS_TIMEZONE?: string;
}

export const NOT_CONFIGURED =
  "Things credentials are not configured on this server: set the THINGS_EMAIL and THINGS_PASSWORD Worker secrets (see README).";

export const DIAGNOSE_DEFAULT_PAGES = 100;
export const DIAGNOSE_MAX_PAGES = 1000;

function maxPages(args: Record<string, any>): number | string {
  const v = args.max_pages;
  if (v === undefined || v === null) return DIAGNOSE_DEFAULT_PAGES;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > DIAGNOSE_MAX_PAGES) return `max_pages must be an integer between 1 and ${DIAGNOSE_MAX_PAGES}`;
  return n;
}

export async function ownerCallTool(session: Session, env: OwnerEnv, name: string, args: Record<string, any>): Promise<ToolResponse> {
  if (!isReadOnlyTool(name)) return { error: `tool not found: ${String(name).slice(0, 100)} (this server is read-only)` };
  const email = (env.THINGS_EMAIL ?? "").trim();
  const password = env.THINGS_PASSWORD ?? "";
  if (!email || !password) return { error: NOT_CONFIGURED };
  const tz = resolveTimeZone(env.THINGS_TIMEZONE);
  if (!tz.ok) return { error: tz.error };
  session.setTimeZone(tz.timeZone, tz.source);
  try {
    if (name === "things_diagnose") {
      const pages = maxPages(args ?? {});
      if (typeof pages === "string") return { error: pages };
      return await session.runDiagnose(email, password, { maxPages: pages });
    }
    return await session.callTool(email, password, name, args ?? {});
  } catch (e) {
    // An unexpected exception (not a login, sync or tool error, which Session
    // returns already scrubbed). Its message can carry upstream text or a URL,
    // so only a fixed category leaves the object; nothing is logged.
    return { error: `internal error (${errorCategory(e)})` };
  }
}
