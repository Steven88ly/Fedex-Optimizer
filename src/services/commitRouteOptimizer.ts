import { DORVAL_STATION, RouteStop } from '../types/models';

export interface LatLng {
  latitude: number;
  longitude: number;
}

export const AVG_SPEED_KMH = 32;
export const SERVICE_MINUTES = 3.5;
export const DEFAULT_START_MINUTES = 9 * 60;
const LATE_PENALTY_PER_MIN = 100; // lateness dominates distance in the 2-opt objective

export type CommitBucket = 1 | 2 | 3;

/** 1: ≤12:00, 2: 12:01–17:00, 3: >17:00 */
export function commitBucket(minutes: number): CommitBucket {
  return minutes <= 720 ? 1 : minutes <= 1020 ? 2 : 3;
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLng = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function travelMinutes(a: LatLng, b: LatLng): number {
  return (haversineKm(a, b) / AVG_SPEED_KMH) * 60;
}

function coordOf(s: RouteStop): LatLng | null {
  return s.latitude == null || s.longitude == null ? null : { latitude: s.latitude, longitude: s.longitude };
}

/**
 * Merges stops with the same normalized address: packages summed, earliest commit kept,
 * oversized if any part is. Keyed on address only — different suites in one tower stay separate stops.
 */
export function consolidateStops(stops: RouteStop[]): RouteStop[] {
  const byKey = new Map<string, RouteStop>();
  for (const s of stops) {
    const e = byKey.get(s.normalizedAddress);
    if (!e) {
      byKey.set(s.normalizedAddress, { ...s });
      continue;
    }
    e.packageCount += s.packageCount;
    e.commitTimeMinutes = Math.min(e.commitTimeMinutes, s.commitTimeMinutes);
    e.isOversized ||= s.isOversized;
    if (e.latitude == null && s.latitude != null) {
      e.latitude = s.latitude;
      e.longitude = s.longitude;
      e.geocodeFailed = false;
    }
  }
  return [...byKey.values()];
}

interface Leg {
  stop: RouteStop;
  at: LatLng;
}

/** Simulates driving `path` from `from` at `clock`. Returns end clock, travel time and total lateness. */
function simulate(from: LatLng, clock: number, path: Leg[]): { clock: number; travel: number; late: number; pos: LatLng } {
  let pos = from;
  let travel = 0;
  let late = 0;
  for (const leg of path) {
    const t = travelMinutes(pos, leg.at);
    travel += t;
    clock += t;
    late += Math.max(0, clock - leg.stop.commitTimeMinutes);
    clock += SERVICE_MINUTES;
    pos = leg.at;
  }
  return { clock, travel, late, pos };
}

function cost(from: LatLng, clock: number, path: Leg[]): number {
  const r = simulate(from, clock, path);
  return r.travel + r.late * LATE_PENALTY_PER_MIN;
}

function nearestNeighbor(from: LatLng, legs: Leg[]): Leg[] {
  const left = [...legs];
  const out: Leg[] = [];
  let pos = from;
  while (left.length) {
    let best = 0;
    for (let i = 1; i < left.length; i++) {
      if (haversineKm(pos, left[i]!.at) < haversineKm(pos, left[best]!.at)) best = i;
    }
    const [next] = left.splice(best, 1);
    out.push(next!);
    pos = next!.at;
  }
  return out;
}

/** Open-path 2-opt (fixed start, free end) on travel + lateness penalty. */
function twoOpt(from: LatLng, clock: number, path: Leg[]): Leg[] {
  let best = path;
  let bestCost = cost(from, clock, best);
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 0; i < best.length - 1; i++) {
      for (let j = i + 1; j < best.length; j++) {
        const cand = [...best.slice(0, i), ...best.slice(i, j + 1).reverse(), ...best.slice(j + 1)];
        const c = cost(from, clock, cand);
        if (c < bestCost - 1e-9) {
          best = cand;
          bestCost = c;
          improved = true;
        }
      }
    }
  }
  return best;
}

export interface OptimizeOptions {
  start?: LatLng;
  startMinutes?: number;
}

export interface OptimizedRoute {
  stops: RouteStop[];
  /** Estimated arrival (minutes from midnight) per stop id; absent for un-geocoded stops. */
  etaMinutes: Record<string, number>;
  lateStopIds: string[];
}

/**
 * Bucketed NN + 2-opt. Buckets are strictly ordered (all ≤12:00 before 12:01–17:00 before >17:00),
 * each bucket starting from where the previous ended. Stops without coordinates are kept at the
 * end of their bucket so the driver still sees them in commit order.
 */
export function optimizeRoute(input: RouteStop[], opts: OptimizeOptions = {}): OptimizedRoute {
  let pos = opts.start ?? DORVAL_STATION;
  let clock = opts.startMinutes ?? DEFAULT_START_MINUTES;
  const ordered: RouteStop[] = [];
  const etaMinutes: Record<string, number> = {};
  const lateStopIds: string[] = [];

  for (const bucket of [1, 2, 3] as const) {
    const inBucket = input.filter((s) => commitBucket(s.commitTimeMinutes) === bucket);
    const legs: Leg[] = [];
    const unlocated: RouteStop[] = [];
    for (const s of inBucket) {
      const at = coordOf(s);
      if (at) legs.push({ stop: s, at });
      else unlocated.push(s);
    }
    const path = twoOpt(pos, clock, nearestNeighbor(pos, legs));
    for (const leg of path) {
      clock += travelMinutes(pos, leg.at);
      etaMinutes[leg.stop.id] = clock;
      if (clock > leg.stop.commitTimeMinutes) lateStopIds.push(leg.stop.id);
      clock += SERVICE_MINUTES;
      pos = leg.at;
      ordered.push(leg.stop);
    }
    ordered.push(...unlocated);
  }

  return {
    stops: ordered.map((s, i) => ({ ...s, sequenceNumber: i + 1 })),
    etaMinutes,
    lateStopIds,
  };
}
