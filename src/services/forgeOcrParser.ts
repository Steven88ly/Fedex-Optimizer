import { DEFAULT_COMMIT_MINUTES } from '../types/models';

/** One OCR text block. Coordinates are normalized to 0..1 of the frame. */
export interface OcrBlock {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ParsedStop {
  rawAddress: string;
  normalizedAddress: string;
  civicNumber: string;
  unit: string | null;
  commitTimeMinutes: number;
  /** Distinct times found on the card, ascending; [] when none. Two or more on a pickup = its window. */
  times: number[];
  packageCount: number;
}

export const ROW_DELTA_Y = 0.04;
export const DEDUP_SIMILARITY = 0.85;

// ---------------------------------------------------------------- row grouping

/**
 * Groups blocks into rows by vertical centre. Each block is compared to the row's running
 * mean (not the previous block) so slow drift across a tilted screen can't chain rows together.
 */
export function groupBlocksIntoRows(blocks: OcrBlock[], deltaY = ROW_DELTA_Y): string[] {
  const sorted = blocks
    .filter((b) => b.text.trim().length > 0)
    .map((b) => ({ ...b, cy: b.y + b.height / 2 }))
    .sort((a, b) => a.cy - b.cy);

  const rows: { meanY: number; items: typeof sorted }[] = [];
  for (const b of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(b.cy - row.meanY) < deltaY) {
      row.items.push(b);
      row.meanY = row.items.reduce((s, i) => s + i.cy, 0) / row.items.length;
    } else {
      rows.push({ meanY: b.cy, items: [b] });
    }
  }
  return rows.map((r) =>
    r.items
      .sort((a, b) => a.x - b.x)
      .map((i) => i.text.trim())
      .join(' '),
  );
}

// ---------------------------------------------------------------- commit time

// "10:30", "5:00 PM", "17h00" / "20h" (Quebec), "8 PM". Hour must not be glued to a preceding digit.
const TIME_RE = /(?<![\d:])(\d{1,2})\s*(?:[:h]\s*(\d{2}))?\s*([ap])\.?\s*m\b\.?|(?<![\d:])(\d{1,2})\s*(?:[:h]\s*(\d{2})(?!\d)|h\b)/gi;
const POSTAL_RE = /\b[a-z]\d[a-z]\s?-?\d[a-z]\d\b/gi;
const EOD_RE = /\b(?:EOD|END\s+OF\s+DAY|FIN\s+DE\s+JOURN[EÉ]E)\b/i;

function matchToMinutes(m: RegExpExecArray): number | null {
  const meridiem = m[3]?.toLowerCase();
  let h = Number(meridiem ? m[1] : m[4]);
  const min = Number((meridiem ? m[2] : m[5]) ?? 0);
  if (min > 59) return null;
  if (meridiem) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (meridiem === 'p' ? 12 : 0);
  } else {
    if (h > 23) return null;
    // Forge shows 24h times; a bare 1:00–7:59 can only be an afternoon/evening commit for a courier.
    if (h >= 1 && h < 8) h += 12;
  }
  return h * 60 + min;
}

/** Returns all commit-time matches with their spans (used to strip them from the address). */
function findTimes(text: string): { minutes: number; start: number; end: number }[] {
  const out: { minutes: number; start: number; end: number }[] = [];
  // Blank postal codes (same length, so spans stay valid): "Kirkland H9H 5G5" would read "9H" as 09:00.
  // "midi"/"noon" (with any "12h"/"avant-" before it) → one "12 h" span, \0-padded to length, so "12h midi" isn't 12:12.
  // Not a street name: "Rue du Midi", "Rue Midi".
  // "(en) après-midi" is the afternoon, not noon: read it as the 17:00 commercial deadline (never loosen to 20:00).
  const masked = text
    .replace(POSTAL_RE, (p) => ' '.repeat(p.length))
    .replace(/(?:\ben\s+)?\bapr[eè]s[\s-]*midi\b/gi, (p) => '17 h'.padEnd(p.length, '\0'))
    .replace(/(?<!\b(?:du|de|rue|boul|bd|av|ave|avenue|ch|chemin|pl|place)\.?\s+)(?:\b(?:avant|before|by)[\s-]*)?(?:\b12\s*h?\s*)?\b(?:midi|noon)\b/gi, (p) => '12 h'.padEnd(p.length, '\0'));
  TIME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TIME_RE.exec(masked))) {
    const minutes = matchToMinutes(m);
    const end = m.index + m[0].length;
    if (minutes != null) out.push({ minutes, start: m.index, end: end + /^\0*/.exec(masked.slice(end))![0].length });
  }
  return out;
}

/**
 * Commit time in minutes from midnight. Earliest wins if several, so "17h00 EOD" stays 17:00 (never loosen a deadline).
 * EOD alone → 20:00; no time at all → `fallback` (20:00 unless the caller needs to detect "unparseable").
 */
export function parseCommitTime(text: string, fallback = DEFAULT_COMMIT_MINUTES): number {
  const times = findTimes(text);
  return times.length ? Math.min(...times.map((t) => t.minutes)) : EOD_RE.test(text) ? DEFAULT_COMMIT_MINUTES : fallback;
}

// ---------------------------------------------------------------- package count

const PKG_RE = /\b(\d{1,3})\s*(?:pkgs?|pcs?|pieces?|pi[eè]ces?|colis|x)\b|\b(?:pkgs?|pcs|qty|colis)\s*[:#]?\s*(\d{1,3})\b|\bx\s*(\d{1,3})\b/i;

export function parsePackageCount(text: string): number {
  const m = PKG_RE.exec(text);
  const n = m ? Number(m[1] ?? m[2] ?? m[3]) : 1;
  return n >= 1 ? n : 1;
}

// ---------------------------------------------------------------- address normalization

const STREET_TYPES: Record<string, string> = {
  boul: 'boul', boulevard: 'boul', blvd: 'boul', bd: 'boul', bl: 'boul',
  rue: 'rue',
  ave: 'ave', av: 'ave', avenue: 'ave',
  ch: 'ch', chem: 'ch', chemin: 'ch',
  pl: 'place', place: 'place',
  aut: 'aut', autoroute: 'aut',
  rte: 'route', route: 'route', hwy: 'route', highway: 'route',
  cote: 'cote',
  street: 'street',
  rd: 'road', road: 'road',
  dr: 'drive', drive: 'drive',
  cr: 'cres', cres: 'cres', crescent: 'cres', croissant: 'cres', crois: 'cres',
  mtee: 'montee', montee: 'montee',
  prom: 'promenade', promenade: 'promenade',
  rang: 'rang', terrasse: 'terrasse', impasse: 'impasse', allee: 'allee',
  // 'st' and 'ste' are context dependent; handled in normalizeAddress.
};
const TYPE_VALUES = new Set(Object.values(STREET_TYPES));
const POSTFIX_TYPES = new Set(['boul', 'ave', 'road', 'drive', 'cres']);
const UNIT_WORDS = new Set(['apt', 'app', 'appt', 'appartement', 'unit', 'unite', 'suite', 'bureau', 'local', 'porte']);
const PROVINCE_WORDS = new Set(['qc', 'quebec', 'canada']);
const ARTICLES = new Set(['de', 'du', 'des', 'la', 'le', 'les', 'd', 'l']);
const DIRECTIONS:Record<string, string> = {
  n: 'nord', nord: 'nord', north: 'nord',
  s: 'sud', sud: 'sud', south: 'sud',
  e: 'est', est: 'est', east: 'est',
  o: 'ouest', ouest: 'ouest', w: 'ouest', west: 'ouest',
};

function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

/**
 * Canonical comparable form: lowercase, accent/punctuation-free, abbreviations standardized.
 * "St"/"Ste" mean saint/sainte before a name and street/suite as a suffix ("Main St", "Ste 200").
 */
export function normalizeAddress(raw: string): string {
  raw = raw.replace(/^(\s*\d{1,6})\s*-\s*([a-z])\b/i, '$1$2'); // civic suffix "1234-A Rue" = "1234A Rue"
  // French "1234, rue X": a civic comma would end the street before it starts (and block the postfix-type move).
  raw = raw.replace(/^(\s*(?:\d{1,5}[a-z]?\s*-\s*)?\d{1,6}[a-z]?)\s*,/i, '$1 ');
  // Quebec unit-civic "200-1234 Rue X, City" → "1234 Rue X #200, City" so it matches the "#200"/"Suite 200" forms.
  const uc = /^\s*(\d{1,5}[a-z]?)\s*-\s*(\d{1,6}[a-z]?)\s+([^,]*)(.*)$/i.exec(raw);
  if (uc) raw = `${uc[2]} ${uc[3]} #${uc[1]}${uc[4]}`;
  // Postal code (H2X 2T1) is dropped from the key: a partial frame that cuts it off must still dedup / hit the cache.
  raw = raw.replace(POSTAL_RE, ' ');
  const tokens = stripAccents(raw)
    .toLowerCase()
    .replace(/#/g, ' unit ')
    // Keep commas as a ',' token: "Main St, Montreal" and "Sherbrooke O, Lachine" end their street there.
    .replace(/,/g, ' , ')
    .replace(/[^a-z0-9,]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    // "Ste 200" = suite; rewrite first so a preceding "St" sees a unit marker.
    .map((t, i, a) => (t === 'ste' && /^\d/.test(a[i + 1] ?? '') ? 'unit' : t));

  const atEnd = (j: number) => {
    const t = tokens[j];
    return t === undefined || t === ',' || t === 'unit' || UNIT_WORDS.has(t);
  };
  const out: string[] = [];
  tokens.forEach((t, i) => {
    const isEndOrUnit = atEnd(i + 1);
    if (t === ',') return void out.push(',');
    // Articles are often dropped on labels ("Ch. Côte-de-Liesse" = "Chemin de la Côte-de-Liesse"); not a unit letter ("app D").
    if (ARTICLES.has(t) && out[out.length - 1] !== 'unit') return;
    // "Sherbrooke St W": St before a trailing direction is still the street suffix.
    if (t === 'st') out.push((isEndOrUnit || (DIRECTIONS[tokens[i + 1]!] && atEnd(i + 2))) && i > 1 ? 'street' : 'saint');
    else if (t === 'ste') out.push(isEndOrUnit && i > 1 ? 'unit' : 'sainte');
    else if (UNIT_WORDS.has(t)) out.push('unit');
    else if (STREET_TYPES[t]) out.push(STREET_TYPES[t]);
    // Directions only as trailing suffix ("Sherbrooke O") so we don't rewrite initials mid-name.
    else if (DIRECTIONS[t] && i > 1 && isEndOrUnit) out.push(DIRECTIONS[t]);
    else out.push(t);
  });
  // English postfix type "1234 St-Jean Blvd" → "1234 boul saint jean", same as the French order.
  // Only when no type already follows the civic ("Rue de la Côte" stays put); English-only "street" keeps its place.
  if (/^\d/.test(out[0] ?? '')) {
    let end = out.findIndex((t, i) => i > 0 && (t === ',' || t === 'unit'));
    if (end === -1) end = out.length;
    if (end > 3 && Object.values(DIRECTIONS).includes(out[end - 1]!)) end--;
    // Ordinals ("32e Avenue") are always written type-last; moving them would only churn keys.
    // No comma ("1234 Hymus Blvd Pointe-Claire"): first English postfix type; French types (cote, rue…) never trail a name, and Côte-Saint-Luc is a city.
    const at = out[end - 1] !== 'street' && TYPE_VALUES.has(out[end - 1]!) ? end - 1 : out.findIndex((t, i) => i >= 2 && i < end && POSTFIX_TYPES.has(t));
    if (end > 2 && at > 1 && !/^\d/.test(out[1]!) && (out[1] === 'cote' || !TYPE_VALUES.has(out[1]!))) out.splice(1, 0, ...out.splice(at, 1));
  }
  const key = out.filter((t) => t !== ',');
  // Trailing province/country ("…, QC", "(Québec)", ", Canada") is often cut off a frame; it must not split the key.
  // Comma-free on purpose so stored keys re-key too. Not right after a street type: "1234 Rue de Québec" is a street.
  while (key.length > 3 && PROVINCE_WORDS.has(key[key.length - 1]!) && !TYPE_VALUES.has(key[key.length - 2]!)) key.pop();
  return key.join(' ');
}

// ---------------------------------------------------------------- address extraction

const STREET_KEYWORDS = new Set([...Object.keys(STREET_TYPES), 'st', 'ste', 'saint', 'sainte']);
// Quebec "unit-civic" form: "200-1234 Rue X"; plain civic "1234A Rue X".
const CIVIC_RE = /(?<![\d:])(?:(\d{1,5}[a-z]?)\s*-\s*)?(\d{1,6}(?:-?[a-z])?)\b(?!\s*[:h]\d)/gi;

const NAME_WORD = /^(?:[a-z]|\d+(?:e|er|re|eme|ieme|st|nd|rd|th)$)/;

// Greater Montreal municipalities (accent-stripped) that can end a typeless street with no separator.
// shortcut: West Island + central island + Laval/Longueuil only; add a city here when Forge shows one that's missing.
const CITY_RE = new RegExp(
  '^(?:' +
    [
      'montreal(?:[\\s-](?:ouest|nord|est))?', 'dorval', 'pointe[\\s-]claire', 'kirkland', 'beaconsfield', "baie[\\s-](?:d['’]?\\s?)?urfe",
      // Articles optional: normalized keys drop them ("dollard ormeaux") and cityCut matches against keys.
      '(?:sainte?|ste?)[\\s-]anne[\\s-](?:de[\\s-])?bellevue', 'senneville', 'dollard[\\s-](?:des[\\s-])?ormeaux', 'ddo', 'pierrefonds(?:[\\s-]roxboro)?',
      'roxboro', "(?:l['’]?\\s?)?ile[\\s-]bizard", "(?:l['’]?\\s?)?ile[\\s-]perrot", 'lachine', 'lasalle', '(?:ville[\\s-])?(?:saint|st)[\\s-]laurent',
      'verdun', 'westmount', 'outremont', 'mont[\\s-]royal', 'tmr', 'cote[\\s-](?:saint|st)[\\s-]luc', 'hampstead', 'laval', 'longueuil',
      'anjou', '(?:saint|st)[\\s-]leonard', 'vaudreuil[\\s-]dorion', 'pincourt',
    ].join('|') +
    ")(?=[\\s,]|$)",
  'i',
);
const NOT_A_STREET = /^(?:stops?|packages?|parcels?|items?|of|sur|box(?:es)?|kgs?|lbs?|envelopes?|enveloppes?|signatures?|total|remaining|restants?)\b/i;

/**
 * Forge often drops the type ("1234 Hymus, Pointe-Claire"). Accept 1–3 letter-only words then a column
 * separator or a known city, unless the number is a stop label ("Stop 12 Kirkland, QC") or a count ("3 Packages, Dorval").
 * Returns `rest` to use (a comma inserted before a separator-less city, so the key and geocode query match the comma form), or null.
 */
function typelessStreetRest(before: string, rest: string): string | null {
  if (/(?:\bstop|\barr[eê]t|#|\bno\.?)\s*$/i.test(before)) return null;
  const m = /^\s+([a-zà-ÿ'’.-]+(?:\s+[a-zà-ÿ'’.-]+){0,2})\s*[,·•|]\s*[a-zà-ÿ]/i.exec(rest);
  if (m) return NOT_A_STREET.test(m[1]!) ? null : rest;
  const words = rest.trim().split(/\s+/);
  for (let n = 1; n <= 3 && n < words.length; n++) {
    const name = words.slice(0, n).join(' ');
    if (!/^[a-zà-ÿ'’.\s-]+$/i.test(name) || NOT_A_STREET.test(name)) break;
    const city = words.slice(n).join(' ');
    if (CITY_RE.test(stripAccents(city))) return ` ${name}, ${city}`;
  }
  // Row is only "1234 Hymus" (+ postal code): one 3+ letter name word ("Shelf 3 A" isn't), optional French article.
  // Not a city ("12 Dorval" is a stop label) or a direction ("Zone 4 Ouest").
  const bare = /^\s+(?:(?:de|du|des|de\s+la)\s+)?([a-zà-ÿ'’.-]{3,})\s*(?:[a-z]\d[a-z]\s?-?\d[a-z]\d)?[\s.]*$/i.exec(rest);
  if (bare && !NOT_A_STREET.test(bare[1]!) && !CITY_RE.test(stripAccents(bare[1]!)) && !DIRECTIONS[bare[1]!.toLowerCase()]) return rest;
  return null;
}

interface AddressParts {
  rawAddress: string;
  civicNumber: string;
  unit: string | null;
}

function extractAddress(text: string): AddressParts | null {
  CIVIC_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CIVIC_RE.exec(text))) {
    let rest = text.slice(m.index + m[0].length);
    const words = stripAccents(rest).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    // First word must be a name or ordinal ("32e Avenue"), which skips "STOP 12 1234 ..."; street keyword must appear early (first 3 words) and at least one alphabetic name word.
    const keywordAt = words.slice(0, 3).findIndex((w) => STREET_KEYWORDS.has(w));
    // Many Montreal streets carry no type, only a direction: "1234 Sherbrooke O", "1234 René-Lévesque Ouest".
    const dirAt = words.slice(1, 5).findIndex((w) => DIRECTIONS[w] !== undefined);
    const markerAt = keywordAt !== -1 ? keywordAt : dirAt !== -1 ? dirAt + 1 : -1;
    if (!NAME_WORD.test(words[0] ?? '')) continue;
    if (markerAt === -1) {
      const typeless = typelessStreetRest(text.slice(0, m.index), rest);
      if (typeless === null) continue;
      rest = typeless;
    } else if (!words.some((w, i) => i !== markerAt && NAME_WORD.test(w))) continue;
    let rawAddress = (m[0] + rest)
      .replace(/^([^\s,]+)\s*,/, '$1 ') // "1234, rue X" → "1234 rue X" so a leading unit lands after the street
      .replace(/\s+/g, ' ')
      // Column separators ("Hymus · Pointe-Claire · ·") become commas only here: before extraction a
      // "#12 ·" stop number must not look like the "Suite 200, 1234 Rue X" leading unit.
      .replace(/\s*[·•|]\s*/g, ', ')
      .replace(/\s*\(\s*\)/g, '') // "(midi)" after the time is stripped
      .replace(/(\s*,)+/g, ',')
      .replace(/[\s,;|.-]+$/, '')
      .trim();
    // Leading unit "Suite 200, 1234 Rue X, City" → "1234 Rue X #200, City" (the form dedup + geocodeQuery expect).
    const leadingUnit = /(?:#|\b(?:apt|app|appt|unit|suite|ste|bureau|local)\.?)\s*(\d{1,5}[a-z]?)\s*[,;-]?\s*$/i.exec(text.slice(0, m.index));
    if (!m[1] && leadingUnit) rawAddress = rawAddress.replace(/^([^,]*)/, `$1 #${leadingUnit[1]}`);
    let unit = m[1] ?? null;
    const trailingUnit = /(?:#|\b(?:apt|app|appt|unit|suite|ste|bureau|local)\.?)\s*(\d{1,5}[a-z]?|[a-z])\b(?=\s*(?:,|$))/i.exec(rawAddress);
    if (!unit && trailingUnit) unit = trailingUnit[1] ?? null;
    return { rawAddress, civicNumber: (m[2] ?? '').replace('-', '').toLowerCase(), unit: unit?.toLowerCase() ?? null };
  }
  return null;
}

/** Parses one reconstructed manifest row. Returns null for headers/noise without an address. */
/** Between two times of a window: "13:00 - 16:00", "13h00 à 16h00", "1 PM to 4 PM". */
const RANGE_GAP_RE = /^\s*(?:-|–|—|à|a|au|to)\s*$/i;

export function parseRow(row: string): ParsedStop | null {
  const commitTimeMinutes = parseCommitTime(row);
  const found = findTimes(row);
  const times = [...new Set(found.map((t) => t.minutes))].sort((a, b) => a - b);
  // Strip times, EOD and tracking numbers before counting packages ("10:30 x 3" must not read as 30),
  // then strip the count too before address extraction. A window's separator goes with its times.
  const spans = found.map((t) => ({ start: t.start, end: t.end }));
  for (let i = 0; i + 1 < found.length; i++) {
    if (RANGE_GAP_RE.test(row.slice(found[i]!.end, found[i + 1]!.start))) spans[i]!.end = found[i + 1]!.start;
  }
  let cleaned = row;
  // A connector right before the time ("Kirkland à 10h30", "@ 17:00") goes with it; never a bare "a" (could be unit A).
  for (const t of spans.reverse()) cleaned = cleaned.slice(0, t.start).replace(/(?:^|\s)(?:à|@|avant|before|by)\s*$/i, '') + ' ' + cleaned.slice(t.end);
  cleaned = cleaned.replace(new RegExp(EOD_RE.source, 'gi'), ' ').replace(/\b\d{8,}\b/g, ' ');
  const packageCount = parsePackageCount(cleaned);
  cleaned = cleaned
    .replace(new RegExp(PKG_RE.source, 'gi'), ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const addr = extractAddress(cleaned);
  if (!addr) return null;
  return {
    ...addr,
    normalizedAddress: normalizeAddress(addr.rawAddress),
    commitTimeMinutes,
    times,
    packageCount,
  };
}

/**
 * The top-left time of a Forge card, on its own line: times (or EOD) and the words between them, nothing else.
 * A status bar ("9:41 5G 87%") or a header with a clock in it is not one.
 */
function isTimeLine(row: string): boolean {
  if (!findTimes(row).length && !EOD_RE.test(row)) return false;
  let rest = row;
  for (const t of findTimes(row).reverse()) rest = rest.slice(0, t.start) + ' ' + rest.slice(t.end);
  rest = rest.replace(new RegExp(EOD_RE.source, 'gi'), ' ');
  return rest
    .toLowerCase()
    .split(/[\s\-–—:,.()@]+/)
    .every((w) => w === '' || TIME_LINE_WORDS.has(w));
}

/** Words a card's time line may hold besides the times ("de 13h à 16h", "between 1 PM and 4 PM"). */
const TIME_LINE_WORDS = new Set(['à', 'a', 'au', 'to', 'de', 'from', 'between', 'entre', 'et', 'and', 'avant', 'before', 'by']);

/** Rows a card's time may sit above its address with in between (company name, contact). */
const MAX_TIME_CARRY_ROWS = 2;

/**
 * Forge cards put the time top left, on its own line above the address (sometimes with a company name between).
 * A time-only row is carried forward over up to MAX_TIME_CARRY_ROWS rows that are not an address and appended to
 * the first address row without a time of its own; a newer time line replaces it, an address row with its own
 * time drops it.
 */
export function attachTimeLines(rows: string[]): string[] {
  const out: string[] = [];
  let pending: string | null = null;
  let skipped = 0;
  for (const row of rows) {
    if (isTimeLine(row)) {
      [pending, skipped] = [row, 0];
      continue;
    }
    const p = parseRow(row);
    if (p && pending !== null) {
      out.push(p.times.length || EOD_RE.test(row) ? row : `${row} ${pending}`);
      pending = null;
    } else {
      out.push(row);
      if (pending !== null && ++skipped > MAX_TIME_CARRY_ROWS) pending = null;
    }
  }
  return out;
}

/** A pickup's window from its card: first and last time; one time is the close (open still to set); none → 20:00. */
export function pickupWindow(p: Pick<ParsedStop, 'times'>): { windowStartMinutes: number | null; commitTimeMinutes: number } {
  const { times } = p;
  if (times.length >= 2) return { windowStartMinutes: times[0]!, commitTimeMinutes: times[times.length - 1]! };
  return { windowStartMinutes: null, commitTimeMinutes: times[0] ?? DEFAULT_COMMIT_MINUTES };
}

/** Text-paste path (e.g. iOS Live Text copy of the Forge screen): one row per line. */
export function parseManifestText(text: string): ParsedStop[] {
  return dedupeStops(attachTimeLines(text.split(/\r?\n/)).map(parseRow).filter((s): s is ParsedStop => s !== null));
}

export function parseOcrBlocks(blocks: OcrBlock[]): ParsedStop[] {
  return dedupeStops(attachTimeLines(groupBlocksIntoRows(blocks)).map(parseRow).filter((s): s is ParsedStop => s !== null));
}

// ---------------------------------------------------------------- dedup

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

export function similarity(a: string, b: string): number {
  const max = Math.max(a.length, b.length);
  return max === 0 ? 1 : 1 - levenshtein(a, b) / max;
}

type Dedupable = Pick<ParsedStop, 'normalizedAddress' | 'civicNumber' | 'unit'>;

/**
 * Same stop iff civic number and unit match exactly AND the normalized text is ≥ 0.85 similar.
 * Without the exact civic gate "1234 Boul X" and "1236 Boul X" would merge (similarity ≈ 0.94).
 */
export function isSameStop(a: Dedupable, b: Dedupable): boolean {
  if (a.civicNumber !== b.civicNumber || a.unit !== b.unit) return false;
  if (keysMatch(a.normalizedAddress, b.normalizedAddress)) return true;
  // A frame that dropped the type ("555 Lakeshore, Dorval") is the typed scan ("555 Lakeshore Rd"); relaxed only when exactly one side is typeless.
  const ta = withoutTypes(a.normalizedAddress), tb = withoutTypes(b.normalizedAddress);
  return (ta === a.normalizedAddress) !== (tb === b.normalizedAddress) && keysMatch(ta, tb);
}

const withoutTypes = (key: string) => key.split(' ').filter((t) => !TYPE_VALUES.has(t)).join(' ');
// A frame that cut off the city ("1234 boul hymus" vs "… pointe claire"). Only a known city: "saint jean" ≠ "saint jean baptiste", Est ≠ Ouest.
const cityCut = (s: string, l: string) => l.startsWith(s + ' ') && s.includes(' ') && CITY_RE.test(l.slice(s.length + 1));
const keysMatch = (a: string, b: string) => similarity(a, b) >= DEDUP_SIMILARITY || cityCut(a, b) || cityCut(b, a);

/**
 * `incoming` matched `stored` and adds the city `stored` was missing: the merge must adopt incoming's address,
 * else "200 Lakeshore" would swallow both "…, Pointe-Claire" and "…, Beaconsfield".
 */
export const fillsCutCity = (stored: Dedupable, incoming: Dedupable) =>
  cityCut(withoutTypes(stored.normalizedAddress), withoutTypes(incoming.normalizedAddress));

/**
 * Merges newly scanned stops into the captured list. Returns only net-new stops in `added`
 * (drives haptics + badge). A re-scan of an existing stop keeps the earlier commit time and
 * the larger package count (OCR may have missed the count on a partial frame).
 */
export function mergeCaptured<T extends ParsedStop>(existing: T[], incoming: T[]): { stops: T[]; added: T[] } {
  const stops = [...existing];
  const added: T[] = [];
  for (const s of incoming) {
    const idx = stops.findIndex((e) => isSameStop(e, s));
    if (idx === -1) {
      stops.push(s);
      added.push(s);
    } else {
      const e = stops[idx]!;
      stops[idx] = {
        ...e,
        ...(fillsCutCity(e, s) ? { rawAddress: s.rawAddress, normalizedAddress: s.normalizedAddress } : {}),
        commitTimeMinutes: Math.min(e.commitTimeMinutes, s.commitTimeMinutes),
        packageCount: Math.max(e.packageCount, s.packageCount),
      };
    }
  }
  return { stops, added };
}

export function dedupeStops<T extends ParsedStop>(stops: T[]): T[] {
  return mergeCaptured<T>([], stops).stops;
}
