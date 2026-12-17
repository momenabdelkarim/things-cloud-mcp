// The owner's calendar. Things stores day dates (scheduled, deadline, today
// reference) as Unix seconds at 00:00 UTC of the calendar day, so "today" must
// be the calendar date in the owner's IANA time zone, mapped to UTC midnight.
// Upstream used the UTC date, which made "today" roll over at 17:00 in
// America/Phoenix (UTC-7).

export const DEFAULT_TIME_ZONE = "UTC";

export type TimeZoneResolution =
  | { ok: true; timeZone: string; source: "env" | "default" }
  | { ok: false; error: string };

// THINGS_TIMEZONE, validated by Intl. Unset or blank falls back to UTC (and is
// reported as such by things_diagnose); an invalid value fails closed rather
// than silently reverting to the UTC behaviour.
export function resolveTimeZone(raw: string | undefined | null): TimeZoneResolution {
  const tz = typeof raw === "string" ? raw.trim() : "";
  if (tz === "") return { ok: true, timeZone: DEFAULT_TIME_ZONE, source: "default" };
  try {
    const canonical = new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
    return { ok: true, timeZone: canonical, source: "env" };
  } catch {
    return { ok: false, error: `THINGS_TIMEZONE "${tz.slice(0, 64)}" is not a valid IANA time zone (for example America/Phoenix)` };
  }
}

export interface CalendarDate {
  y: number;
  m: number; // 0-based month, like Date
  d: number;
  wd: number; // 0 = Sunday
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", era: "short" });
    formatters.set(timeZone, f);
  }
  return f;
}

// The calendar date of an instant (Unix seconds) in the given zone.
export function calendarDate(sec: number, timeZone: string): CalendarDate {
  const parts = formatter(timeZone).formatToParts(new Date(Math.floor(sec * 1000)));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  let y = Number(get("year"));
  if (/^B/i.test(get("era"))) y = 1 - y;
  const m = Number(get("month")) - 1;
  const d = Number(get("day"));
  return { y, m, d, wd: new Date(Date.UTC(y, m, d)).getUTCDay() };
}

// The zone tool handlers use. Set per call by the Session from the Worker's
// THINGS_TIMEZONE; operations on one Session are serialized.
let currentTimeZone = DEFAULT_TIME_ZONE;

export function setTimeZone(timeZone: string): void {
  currentTimeZone = timeZone;
}

export function currentZone(): string {
  return currentTimeZone;
}

// Today's calendar date in the configured zone.
export function localToday(nowSec = Date.now() / 1000): CalendarDate {
  return calendarDate(nowSec, currentTimeZone);
}
