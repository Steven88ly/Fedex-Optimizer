import { haversineKm } from './commitRouteOptimizer';
import { normalizeAddress } from './forgeOcrParser';
import { businessClosing, isStale, type BusinessEntry } from './openingHours';
import { withTimeout } from './roadMatrix';

export interface BusinessHoursCache {
  get(normalizedAddress: string): Promise<BusinessEntry | null>;
  put(normalizedAddress: string, entry: BusinessEntry): Promise<void>;
}

export type HttpFetcher = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export interface HoursTarget {
  normalizedAddress: string;
  latitude: number;
  longitude: number;
}

export interface OsmElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  /** Ways and relations (`out bb`): their bounding box. */
  bounds?: { minlat: number; minlon: number; maxlat: number; maxlon: number };
  tags?: Record<string, string>;
}

/** Metres from the stop to an element: to a node's point, or to the nearest edge of a way's box (0 inside it). */
function metresTo(stop: HoursTarget, e: OsmElement): number | null {
  const b = e.bounds;
  const lat = b ? Math.min(Math.max(stop.latitude, b.minlat), b.maxlat) : e.lat;
  const lon = b ? Math.min(Math.max(stop.longitude, b.minlon), b.maxlon) : e.lon;
  return lat == null || lon == null ? null : haversineKm(stop, { latitude: lat, longitude: lon }) * 1000;
}

/** Main Overpass server, then one mirror. */
const SERVERS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
/** A cold-cache query over ~150 stops can take a while on a queued public server; the server gives up at 40 s first. */
const OVERPASS_SERVER_TIMEOUT_S = 40;
const OVERPASS_CLIENT_TIMEOUT_MS = 45_000;
const NEAR_M = 25;
const SAME_ADDRESS_M = 300;
const CATEGORIES = ['shop', 'office', 'amenity', 'craft', 'company', 'industrial'];
const NOT_A_BUSINESS = new Set(['parking', 'parking_entrance', 'post_box', 'bench']);

/** Leading civic number of a normalized address ("1234a boul hymus" → "1234a"). */
const civicOf = (normalizedAddress: string) => /^(\d{1,6}[a-z]?)\b/.exec(normalizedAddress)?.[1];

/**
 * One batched query: named businesses within 25 m of each stop, or named places with its civic number nearby.
 * `out bb` (not `out center`) so a large building matched by its edge can be re-checked by its edge.
 */
export function overpassQuery(stops: HoursTarget[]): string {
  const parts = stops.flatMap((s) => {
    const at = `${s.latitude},${s.longitude}`;
    const civic = civicOf(s.normalizedAddress);
    return [
      `nwr(around:${NEAR_M},${at})[name][~"^(${CATEGORIES.join('|')})$"~"."];`,
      ...(civic ? [`nwr(around:${SAME_ADDRESS_M},${at})["addr:housenumber"="${civic}"][name];`] : []),
    ];
  });
  return `[out:json][timeout:${OVERPASS_SERVER_TIMEOUT_S}];(${parts.join('')});out tags bb;`;
}

function isBusiness(tags: Record<string, string>): boolean {
  return CATEGORIES.some((k) => tags[k] && !(k === 'amenity' && NOT_A_BUSINESS.has(tags[k]!)));
}

/** The places that belong to one stop: names joined by "; ", one opening_hours line per place (empty when unknown). */
export function matchPlaces(stop: HoursTarget, elements: OsmElement[]): Pick<BusinessEntry, 'name' | 'openingHours'> {
  const civic = civicOf(stop.normalizedAddress);
  const seen = new Set<string>();
  const places: Record<string, string>[] = [];
  for (const e of elements) {
    const tags = e.tags ?? {};
    const metres = metresTo(stop, e);
    if (!tags.name || !isBusiness(tags) || metres == null || seen.has(`${e.type}/${e.id}`)) continue;
    const street = tags['addr:street'] ? normalizeAddress(tags['addr:street']) : '';
    const sameAddress =
      !!civic && tags['addr:housenumber']?.toLowerCase() === civic && !!street && stop.normalizedAddress.includes(street) && metres <= SAME_ADDRESS_M;
    if (metres > NEAR_M && !sameAddress) continue;
    seen.add(`${e.type}/${e.id}`);
    places.push(tags);
  }
  if (!places.length) return { name: null, openingHours: null };
  return { name: places.map((t) => t.name).join('; '), openingHours: places.map((t) => t.opening_hours ?? '').join('\n') };
}

async function queryOverpass(query: string, fetcher: HttpFetcher, timeoutMs: number): Promise<OsmElement[] | null> {
  for (const url of SERVERS) {
    try {
      const body = await withTimeout(
        (async () => {
          const res = await fetcher(url, {
            method: 'POST',
            headers: { 'User-Agent': 'RouteCompanion/0.1', 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `data=${encodeURIComponent(query)}`,
          });
          return res.ok ? ((await res.json()) as { elements?: OsmElement[]; remark?: string }) : null;
        })(),
        timeoutMs,
      );
      if (!body) continue;
      // Overpass reports timeouts and memory errors in `remark` with a 200 and partial or empty elements.
      if (!Array.isArray(body.elements) || /error/i.test(body.remark ?? '')) continue;
      return body.elements;
    } catch {
      // try the next server
    }
  }
  return null;
}

/**
 * Business hours per stop address: fresh cache entries as-is, the rest in one Overpass query whose results
 * (including "no business found") are cached. If both servers fail, those stops are left out and nothing is
 * cached, so the next optimize retries.
 */
export async function lookupBusinessHours(
  stops: HoursTarget[],
  cache: BusinessHoursCache,
  opts: { fetcher?: HttpFetcher; now?: Date; timeoutMs?: number } = {},
): Promise<{ entries: Map<string, BusinessEntry>; offline: boolean }> {
  const now = opts.now ?? new Date();
  const entries = new Map<string, BusinessEntry>();
  const todo: HoursTarget[] = [];
  for (const s of new Map(stops.map((s) => [s.normalizedAddress, s])).values()) {
    const hit = await cache.get(s.normalizedAddress);
    if (hit && !isStale(hit, now)) entries.set(s.normalizedAddress, hit);
    else todo.push(s);
  }
  if (!todo.length) return { entries, offline: false };

  const elements = await queryOverpass(overpassQuery(todo), opts.fetcher ?? fetch, opts.timeoutMs ?? OVERPASS_CLIENT_TIMEOUT_MS);
  if (!elements) return { entries, offline: true };
  for (const s of todo) {
    const entry: BusinessEntry = { ...matchPlaces(s, elements), fetchedAt: now.toISOString() };
    await cache.put(s.normalizedAddress, entry);
    entries.set(s.normalizedAddress, entry);
  }
  return { entries, offline: false };
}

/** Today's closing time per business address, and the businesses closed all day (no order can fix those). */
export function closingsForDay(entries: Map<string, BusinessEntry>, weekday: number): { closing: Record<string, number>; closedToday: string[] } {
  const closing: Record<string, number> = {};
  const closedToday: string[] = [];
  for (const [addr, e] of entries) {
    const c = businessClosing(e, weekday);
    if (c === 'closed') closedToday.push(addr);
    else if (c !== null) closing[addr] = c;
  }
  return { closing, closedToday };
}
