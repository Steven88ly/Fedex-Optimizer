/** A business with no or unparseable hours is assumed to close at 17:00 (confirmed by the driver). */
export const DEFAULT_CLOSING_MINUTES = 17 * 60;
const STALE_MS = 90 * 86_400_000;

/** Cached result of one address lookup. `name` NULL = no business found. One `openingHours` line per place. */
export interface BusinessEntry {
  name: string | null;
  openingHours: string | null;
  fetchedAt: string;
}

const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']; // index 0 = Monday
const DAY = '(?:Mo|Tu|We|Th|Fr|Sa|Su|PH|SH)';
const DAY_RULE = new RegExp(`^(${DAY}(?:-${DAY})?(?:\\s*,\\s*${DAY}(?:-${DAY})?)*)\\s+(.+)$`);
const SPAN = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/;

/** JS weekdays (0 = Sunday) a day selector like "Mo-Fr,Su" covers; holiday tokens cover none. */
function daysOf(selector: string): number[] {
  const out: number[] = [];
  for (const part of selector.split(',').map((p) => p.trim())) {
    const [from, to = from] = part.split('-');
    const a = DAYS.indexOf(from!);
    const b = DAYS.indexOf(to!);
    if (a < 0 || b < 0) continue; // PH / SH
    for (let d = a; ; d = (d + 1) % 7) {
      out.push((d + 1) % 7);
      if (d === b) break;
    }
  }
  return out;
}

/** Closing time for a list of spans ("08:00-12:00,13:00-17:00"): the latest end; an end before its start is past midnight. */
function closingOf(times: string): number | 'closed' | null {
  if (/^(off|closed)$/i.test(times)) return 'closed';
  let close = -1;
  for (const span of times.split(',').map((t) => t.trim())) {
    const m = SPAN.exec(span);
    if (!m) return null;
    const start = +m[1]! * 60 + +m[2]!;
    let end = +m[3]! * 60 + +m[4]!;
    if (end <= start) end += 1440;
    close = Math.max(close, end);
  }
  return close;
}

/**
 * Today's closing time from an OSM `opening_hours` value, for JS weekday `weekday` (0 = Sunday).
 * Covers the common forms: "Mo-Fr 08:00-17:00; Sa 09:00-12:00", split days, "24/7", "off", and ", " between rules.
 * Later rules override earlier ones for the days they cover; today not listed → 'closed'.
 * A rule it can't read (dates, "Su[1]", "sunrise") may change today, so it is skipped and today is capped at the
 * 17:00 default: a parsed earlier closing still counts. Nothing readable, or closed except for an unreadable rule → null.
 */
export function closingMinutes(openingHours: string, weekday: number): number | 'closed' | null {
  const rules = openingHours
    .split(/;|(?<=\d)\s*,\s*(?=[A-Za-z])/)
    .map((r) => r.trim())
    .filter(Boolean);
  let today: number | 'closed' = 'closed';
  let parsed = 0;
  let unreadable = false;
  for (const rule of rules) {
    if (rule === '24/7') {
      today = 1440;
      parsed++;
      continue;
    }
    const m = DAY_RULE.exec(rule);
    const close = closingOf(m ? m[2]!.trim() : rule);
    if (close === null) {
      unreadable = true;
      continue;
    }
    parsed++;
    if ((m ? daysOf(m[1]!) : [0, 1, 2, 3, 4, 5, 6]).includes(weekday)) today = close;
  }
  if (!parsed) return null;
  if (!unreadable) return today;
  return today === 'closed' ? null : Math.min(today, DEFAULT_CLOSING_MINUTES);
}

/**
 * Closing time of a cached address for today: null when it is not a business, 'closed' when every place there
 * is closed today, else the earliest closing over its open places (missing or unparseable hours → 17:00).
 */
export function businessClosing(entry: BusinessEntry, weekday: number): number | 'closed' | null {
  if (entry.name == null) return null;
  const lines = (entry.openingHours ?? '').split('\n');
  let earliest: number | null = null;
  for (const line of lines) {
    const c = line.trim() ? closingMinutes(line, weekday) : null;
    if (c === 'closed') continue;
    const close = c ?? DEFAULT_CLOSING_MINUTES;
    earliest = earliest === null ? close : Math.min(earliest, close);
  }
  return earliest ?? 'closed';
}

/** Entries older than 90 days (or with an unreadable date) are looked up again. */
export function isStale(entry: BusinessEntry, now: Date): boolean {
  const t = Date.parse(entry.fetchedAt);
  return !Number.isFinite(t) || now.getTime() - t > STALE_MS;
}
