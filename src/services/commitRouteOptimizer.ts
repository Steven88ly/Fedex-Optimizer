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
  return !Number.isFinite(s.latitude) || !Number.isFinite(s.longitude) ? null : { latitude: s.latitude!, longitude: s.longitude! };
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
    // Still undelivered if any part is, so a merged-in package can't vanish from the route.
    if (!s.isDelivered) Object.assign(e, { isDelivered: false, deliveredAt: null });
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

/**
 * Open-path 2-opt (fixed start, free end) minimizing travel + lateness penalty.
 * Uses a travel-time matrix, cached prefix state, in-place candidate walks and early exit once a
 * candidate's partial cost reaches the best.
 */
function twoOpt(from: LatLng, startClock: number, path: Leg[], deadline: number): Leg[] {
  const n = path.length;
  if (n < 2) return path;
  // Node 0 = start position, node k = path[k-1].
  const pts = [from, ...path.map((l) => l.at)];
  const due = [0, ...path.map((l) => l.stop.commitTimeMinutes)];
  const T = pts.map((a) => pts.map((b) => travelMinutes(a, b)));
  const order = path.map((_, k) => k + 1);

  // pre[k] = state after visiting the first k stops of `order`.
  const preClock = new Float64Array(n + 1);
  const preCost = new Float64Array(n + 1);
  const preTravel = new Float64Array(n + 1);
  const rebuild = () => {
    preClock[0] = startClock;
    let prev = 0;
    for (let k = 0; k < n; k++) {
      const node = order[k]!;
      const arrive = preClock[k]! + T[prev]![node]!;
      preTravel[k + 1] = preTravel[k]! + T[prev]![node]!;
      preCost[k + 1] = preCost[k]! + T[prev]![node]! + Math.max(0, arrive - due[node]!) * LATE_PENALTY_PER_MIN;
      preClock[k + 1] = arrive + SERVICE_MINUTES;
      prev = node;
    }
  };
  rebuild();

  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 0; i < n - 1; i++) {
      if (Date.now() > deadline) return order.map((node) => path[node - 1]!);
      for (let j = i + 1; j < n; j++) {
        const best = preCost[n]!;
        // T is symmetric, so reversal only changes the two boundary edges; lateness ≥ 0 makes
        // (new travel) a lower bound on the candidate cost — skip without walking if it can't win.
        const before = i === 0 ? 0 : order[i - 1]!;
        const after = j + 1 < n ? order[j + 1]! : -1;
        const dTravel =
          T[before]![order[j]!]! - T[before]![order[i]!]! + (after < 0 ? 0 : T[order[i]!]![after]! - T[order[j]!]![after]!);
        if (preTravel[n]! + dTravel >= best - 1e-9) continue;
        let clock = preClock[i]!;
        let c = preCost[i]!;
        let prev = before;
        // Walk order[j..i] reversed, then order[j+1..]; bail out as soon as it can't win.
        for (let k = i; k < n && c < best; k++) {
          const node = order[k <= j ? j - (k - i) : k]!;
          const arrive = clock + T[prev]![node]!;
          c += T[prev]![node]! + Math.max(0, arrive - due[node]!) * LATE_PENALTY_PER_MIN;
          clock = arrive + SERVICE_MINUTES;
          prev = node;
        }
        if (c < best - 1e-9) {
          for (let a = i, b = j; a < b; a++, b--) [order[a], order[b]] = [order[b]!, order[a]!];
          rebuild();
          improved = true;
        }
      }
    }
  }
  return order.map((node) => path[node - 1]!);
}

export interface OptimizeOptions {
  start?: LatLng;
  startMinutes?: number;
  /** Wall-clock cap for 2-opt across all buckets; NN order is kept for whatever remains. */
  timeBudgetMs?: number;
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
 * Re-optimizing mid-shift: delivered stops stay first in their previous order (no ETA, never late)
 * and the rest is planned from the last delivered stop's location.
 */
export function optimizeRoute(input: RouteStop[], opts: OptimizeOptions = {}): OptimizedRoute {
  // deliveredAt, not sequenceNumber: drivers skip and come back, and edits reset the sequence to 0.
  const done = input.filter((s) => s.isDelivered).sort((a, b) => (a.deliveredAt ?? '').localeCompare(b.deliveredAt ?? ''));
  const lastDone = done.map(coordOf).filter((c): c is LatLng => c !== null).pop();
  let pos = lastDone ?? opts.start ?? DORVAL_STATION;
  let clock = opts.startMinutes ?? DEFAULT_START_MINUTES;
  // Runs on the JS thread; cap it so an overloaded (infeasible) day can't freeze the UI.
  const deadline = Date.now() + (opts.timeBudgetMs ?? 1500);
  const ordered: RouteStop[] = [...done];
  const etaMinutes: Record<string, number> = {};
  const lateStopIds: string[] = [];

  for (const bucket of [1, 2, 3] as const) {
    const inBucket = input.filter((s) => !s.isDelivered && commitBucket(s.commitTimeMinutes) === bucket);
    const legs: Leg[] = [];
    const unlocated: RouteStop[] = [];
    for (const s of inBucket) {
      const at = coordOf(s);
      if (at) legs.push({ stop: s, at });
      else unlocated.push(s);
    }
    const path = twoOpt(pos, clock, nearestNeighbor(pos, legs), deadline);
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
