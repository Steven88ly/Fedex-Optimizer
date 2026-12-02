import type { LatLng } from './commitRouteOptimizer';

/** Greater Montreal bounding box from SPEC §2. */
export const MONTREAL_BOUNDS = { south: 45.4, west: -73.98, north: 45.7, east: -73.45 } as const;

export function inMontreal(c: LatLng): boolean {
  return c.latitude >= MONTREAL_BOUNDS.south && c.latitude <= MONTREAL_BOUNDS.north && c.longitude >= MONTREAL_BOUNDS.west && c.longitude <= MONTREAL_BOUNDS.east;
}

export interface GeocodeCache {
  get(normalizedAddress: string): Promise<LatLng | null>;
  put(normalizedAddress: string, c: LatLng): Promise<void>;
}

export type Fetcher = (url: string, init: { headers: Record<string, string> }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

const NOMINATIM_GAP_MS = 1100; // Nominatim usage policy: max 1 request/second

/** Drops unit info Nominatim can't parse: "200-1234 Rue X" prefix and "#200" / "Suite 200" / "app. 4" before a comma or the end. */
export function geocodeQuery(rawAddress: string): string {
  return rawAddress
    .replace(/^\s*\d{1,5}[a-z]?\s*-\s*(?=\d)/i, '')
    .replace(/\s*(?:#|\b(?:apt|app|appt|unit|suite|ste|bureau|local)\.?)\s*\d{1,5}[a-z]?\b(?=\s*(?:,|$))/gi, '')
    .trim();
}

/** Single lookup against Nominatim, bounded to the Montreal viewbox. Returns null when not found or out of bounds. */
export async function geocodeOnline(rawAddress: string, fetcher: Fetcher = fetch): Promise<LatLng | null> {
  const { west, north, east, south } = MONTREAL_BOUNDS;
  const street = geocodeQuery(rawAddress);
  const q = /montr[eé]al|qc|qu[eé]bec/i.test(street) ? street : `${street}, QC, Canada`;
  const url =
    'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=ca&bounded=1' +
    `&viewbox=${west},${north},${east},${south}&q=${encodeURIComponent(q)}`;
  const res = await fetcher(url, { headers: { 'User-Agent': 'FedExCompanion/0.1 (offline route helper)', 'Accept-Language': 'fr,en' } });
  if (!res.ok) return null;
  const body = (await res.json()) as { lat?: string; lon?: string }[];
  const hit = Array.isArray(body) ? body[0] : undefined;
  if (!hit?.lat || !hit.lon) return null;
  const c = { latitude: Number(hit.lat), longitude: Number(hit.lon) };
  return Number.isFinite(c.latitude) && Number.isFinite(c.longitude) && inMontreal(c) ? c : null;
}

export interface GeocodeTarget {
  rawAddress: string;
  normalizedAddress: string;
}

/**
 * Batch geocode unique addresses: cache first (offline, instant), then Nominatim sequentially.
 * Network failures leave the address unresolved instead of failing the whole batch.
 */
export async function geocodeBatch(
  targets: GeocodeTarget[],
  cache: GeocodeCache,
  opts: { fetcher?: Fetcher; sleep?: (ms: number) => Promise<void>; onProgress?: (done: number, total: number) => void } = {},
): Promise<Map<string, LatLng | null>> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const unique = [...new Map(targets.map((t) => [t.normalizedAddress, t])).values()];
  const out = new Map<string, LatLng | null>();
  let calledNetwork = false;
  for (const [i, t] of unique.entries()) {
    let c = await cache.get(t.normalizedAddress);
    if (!c) {
      if (calledNetwork) await sleep(NOMINATIM_GAP_MS);
      calledNetwork = true;
      c = await geocodeOnline(t.rawAddress, opts.fetcher).catch(() => null);
      if (c) await cache.put(t.normalizedAddress, c);
    }
    out.set(t.normalizedAddress, c);
    opts.onProgress?.(i + 1, unique.length);
  }
  return out;
}
