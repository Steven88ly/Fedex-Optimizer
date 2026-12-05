import { coordKey, straightLine, type LatLng, type TravelTimes } from './commitRouteOptimizer';
import type { Fetcher } from './montrealGeocoder';

/** The public OSRM server caps a table request at 100 coordinates: two blocks of 50 per request. */
const BLOCK_SIZE = 50;
const OSRM_GAP_MS = 1100; // public demo server: ~1 request/second
/** A weak signal can leave a request hanging; past this, treat it as no connection. */
export const REQUEST_TIMEOUT_MS = 15_000;

/** Rejects if `p` hasn't settled within `ms`. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), ms)));
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Road times from an OSRM duration table (seconds). Same point → 0; null cell or unknown point → straight line. */
export function matrixTimes(points: LatLng[], seconds: (number | null)[][]): TravelTimes {
  const row = new Map(points.map((p, i) => [coordKey(p), i]));
  return {
    minutes(a, b) {
      const ka = coordKey(a);
      const kb = coordKey(b);
      if (ka === kb) return 0;
      const s = seconds[row.get(ka) ?? -1]?.[row.get(kb) ?? -1];
      return typeof s === 'number' && Number.isFinite(s) ? s / 60 : straightLine.minutes(a, b);
    },
  };
}

/**
 * Full stop-to-stop driving matrix from the public OSRM table service. Points are deduped and split into blocks
 * of 50; each request covers the union of two blocks (≤100 coordinates), so k blocks take k(k−1)/2 requests.
 * Any failed request → straight-line times for the whole matrix, flagged `offline`.
 */
export async function fetchTravelTimes(
  points: LatLng[],
  opts: { fetcher?: Fetcher; sleep?: (ms: number) => Promise<void>; blockSize?: number; timeoutMs?: number } = {},
): Promise<{ times: TravelTimes; offline: boolean }> {
  const fetcher = opts.fetcher ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const size = opts.blockSize ?? BLOCK_SIZE;
  const pts = [...new Map(points.map((p) => [coordKey(p), p])).values()];
  if (pts.length < 2) return { times: matrixTimes(pts, pts.map(() => [0])), offline: false };

  const blocks: number[][] = [];
  for (let i = 0; i < pts.length; i += size) blocks.push(pts.slice(i, i + size).map((_, k) => i + k));
  const pairs: number[][] = blocks.length === 1 ? [blocks[0]!] : [];
  for (let a = 0; a < blocks.length; a++) for (let b = a + 1; b < blocks.length; b++) pairs.push([...blocks[a]!, ...blocks[b]!]);

  const seconds: (number | null)[][] = pts.map(() => pts.map(() => null));
  try {
    for (const [n, idx] of pairs.entries()) {
      if (n > 0) await sleep(OSRM_GAP_MS);
      const coords = idx.map((i) => `${pts[i]!.longitude},${pts[i]!.latitude}`).join(';');
      const body = await withTimeout(
        (async () => {
          const res = await fetcher(`https://router.project-osrm.org/table/v1/driving/${coords}?annotations=duration`, {
            headers: { 'User-Agent': 'RouteCompanion/0.1' },
          });
          if (!res.ok) throw new Error('OSRM table HTTP error');
          return (await res.json()) as { code?: string; durations?: (number | null)[][] };
        })(),
        opts.timeoutMs ?? REQUEST_TIMEOUT_MS,
      );
      if (body.code !== 'Ok' || !Array.isArray(body.durations)) throw new Error(`OSRM table: ${body.code}`);
      idx.forEach((from, r) => idx.forEach((to, c) => (seconds[from]![to] = body.durations![r]?.[c] ?? null)));
    }
  } catch {
    return { times: straightLine, offline: true };
  }
  return { times: matrixTimes(pts, seconds), offline: false };
}
