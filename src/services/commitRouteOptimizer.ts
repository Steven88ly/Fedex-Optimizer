import { DORVAL_STATION, RouteStop } from '../types/models';

export interface LatLng {
  latitude: number;
  longitude: number;
}

export const AVG_SPEED_KMH = 32;
export const SERVICE_MINUTES = 3.5;
export const DEFAULT_START_MINUTES = 9 * 60;
/** Cost per minute past a commit time: 5 min late ≈ 1 min of driving, so commits mostly break near-ties. */
export const COMMIT_WEIGHT = 0.2;
/** Cost per minute past a business's closing time: effectively forbidden whenever some order avoids it. */
export const CLOSE_PENALTY = 1000;
const DEFAULT_BUDGET_MS = 3000;
/** Candidate list size for the fast first phase of the search. */
const NEIGHBOURS = 10;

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

/** Driving minutes between two points; may be asymmetric (one-ways, ramps). */
export interface TravelTimes {
  minutes(a: LatLng, b: LatLng): number;
}

export const straightLine: TravelTimes = { minutes: travelMinutes };

/** Exact coordinate key: the same point always maps to the same matrix row. */
export function coordKey(c: LatLng): string {
  return `${c.latitude},${c.longitude}`;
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

/**
 * Whole-route local search over a fixed-start, free-end path. Node 0 is the start, node k is legs[k-1].
 * Cost = drive minutes + COMMIT_WEIGHT × commit lateness + CLOSE_PENALTY × lateness past closing.
 * Nearest neighbour, then or-opt and 2-opt moves (first improvement), in two phases: first only moves that put a
 * stop next to one of its NEIGHBOURS closest stops (cheap, finds most of the gain early: a phone runs this several
 * times slower than a desktop), then every move, until none improves or the deadline passes.
 * The matrix may be asymmetric, so every candidate is re-priced from the first changed position, with an
 * early exit once its partial cost reaches the current best.
 */
function search(T: number[][], due: number[], close: number[], startClock: number, deadline: number): number[] {
  const n = T.length - 1;
  if (n === 0) return [];

  // Nearest neighbour by drive time.
  let order: number[] = [];
  const left = new Set(Array.from({ length: n }, (_, k) => k + 1));
  for (let prev = 0; left.size; ) {
    let best = -1;
    for (const k of left) if (best < 0 || T[prev]![k]! < T[prev]![best]!) best = k;
    order.push(best);
    left.delete(best);
    prev = best;
  }
  if (n < 2) return order;

  // pre*[k] = state after the first k stops of `order`; pos[node] = its index in `order`.
  const preClock = new Float64Array(n + 1);
  const preCost = new Float64Array(n + 1);
  const pos = new Int32Array(n + 1);
  // preArrive[k] = arrival at order[k]; slack[k] = least time any of order[k..] can slip before a deadline.
  const preArrive = new Float64Array(n);
  const slack = new Float64Array(n + 1);
  const stepCost = (drive: number, arrive: number, node: number) =>
    drive + COMMIT_WEIGHT * Math.max(0, arrive - due[node]!) + CLOSE_PENALTY * Math.max(0, arrive - close[node]!);
  const rebuild = () => {
    preClock[0] = startClock;
    let prev = 0;
    for (let k = 0; k < n; k++) {
      const node = order[k]!;
      pos[node] = k;
      const arrive = preClock[k]! + T[prev]![node]!;
      preCost[k + 1] = preCost[k]! + stepCost(T[prev]![node]!, arrive, node);
      preClock[k + 1] = arrive + SERVICE_MINUTES;
      preArrive[k] = arrive;
      prev = node;
    }
    slack[n] = Infinity;
    for (let k = n - 1; k >= 0; k--) slack[k] = Math.min(slack[k + 1]!, Math.min(due[order[k]!]!, close[order[k]!]!) - preArrive[k]!);
  };
  /**
   * Cost of the candidate whose k-th node is `at(k)`; it equals `order` before `from` and from `end` on.
   * Stops early at `bound`. Once back on the old order at `end`, the rest of the route only shifts in time by d:
   * if d ≥ 0 the old suffix cost is a lower bound, and if no later stop can turn late it is exact, so the suffix
   * is walked only when lateness there can actually change.
   */
  const price = (at: (k: number) => number, from: number, end: number, bound: number) => {
    let clock = preClock[from]!;
    let c = preCost[from]!;
    let prev = from === 0 ? 0 : order[from - 1]!;
    for (let k = from; k < n && c < bound; k++) {
      const node = at(k);
      const arrive = clock + T[prev]![node]!;
      c += stepCost(T[prev]![node]!, arrive, node);
      if (k === end) {
        const d = arrive - preArrive[k]!;
        const rest = preCost[n]! - preCost[k + 1]!;
        if (d >= -1e-9 && c + rest >= bound) return c + rest;
        if (Math.abs(d) < 1e-9 || (slack[k + 1]! >= 0 && d <= slack[k + 1]!)) return c + rest;
      }
      clock = arrive + SERVICE_MINUTES;
      prev = node;
    }
    return c;
  };
  rebuild();

  /** Applies the candidate if it beats the current order. */
  const tryCandidate = (at: (k: number) => number, from: number, end: number) => {
    const best = preCost[n]! - 1e-9;
    if (price(at, from, end, best) >= best) return false;
    order = Array.from({ length: n }, (_, k) => at(k));
    rebuild();
    return true;
  };
  const twoOpt = (i: number, j: number) => tryCandidate((k) => (k >= i && k <= j ? order[j - (k - i)]! : order[k]!), i, j + 1);
  /** Moves the run order[i..i+len-1] so it starts at position p of the sequence without it. */
  const orOpt = (i: number, len: number, p: number) => {
    if (p === i || p < 0 || p > n - len) return false;
    const at =
      p < i
        ? (k: number) => (k < p || k >= i + len ? order[k]! : k < p + len ? order[i + (k - p)]! : order[k - len]!)
        : (k: number) => (k < i || k >= p + len ? order[k]! : k >= p ? order[i + (k - p)]! : order[k + len]!);
    return tryCandidate(at, Math.min(i, p), Math.max(i, p) + len);
  };

  // Each node's closest stops, either direction (node 0 = start included as a source).
  const near = T.map((row, a) =>
    Array.from({ length: n }, (_, k) => k + 1)
      .filter((b) => b !== a)
      .sort((x, y) => Math.min(row[x]!, T[x]![a]!) - Math.min(row[y]!, T[y]![a]!))
      .slice(0, NEIGHBOURS),
  );

  /** One pass of neighbour-list moves; true if anything improved. */
  const fastPass = () => {
    let improved = false;
    for (let len = 1; len <= 3; len++) {
      for (let i = 0; i + len <= n; i++) {
        if (Date.now() > deadline) return false;
        // Put the run right after a neighbour of its first stop, right before a neighbour of its last, or first.
        if (orOpt(i, len, 0)) improved = true;
        for (const m of near[order[i]!]!) {
          const q = pos[m]!;
          if (q < i || q >= i + len) improved = orOpt(i, len, q < i ? q + 1 : q + 1 - len) || improved;
        }
        for (const m of near[order[i + len - 1]!]!) {
          const q = pos[m]!;
          if (q < i || q >= i + len) improved = orOpt(i, len, q < i ? q : q - len) || improved;
        }
      }
    }
    for (let i = 0; i < n - 1; i++) {
      if (Date.now() > deadline) return false;
      // New edges after reversing order[i..j]: prev(i)→order[j] and order[i]→order[j+1].
      for (const m of near[i === 0 ? 0 : order[i - 1]!]!) if (pos[m]! > i) improved = twoOpt(i, pos[m]!) || improved;
      for (const m of near[order[i]!]!) if (pos[m]! - 1 > i) improved = twoOpt(i, pos[m]! - 1) || improved;
      improved = twoOpt(i, n - 1) || improved;
    }
    return improved;
  };

  /** One pass of every or-opt and 2-opt move; true if anything improved. */
  const fullPass = () => {
    let improved = false;
    for (let len = 1; len <= 3; len++) {
      for (let i = 0; i + len <= n; i++) {
        if (Date.now() > deadline) return false;
        for (let p = 0; p <= n - len; p++) improved = orOpt(i, len, p) || improved;
      }
    }
    for (let i = 0; i < n - 1; i++) {
      if (Date.now() > deadline) return false;
      for (let j = i + 1; j < n; j++) improved = twoOpt(i, j) || improved;
    }
    return improved;
  };

  while (fastPass());
  while (Date.now() <= deadline && fullPass()) while (fastPass());
  return order;
}

export interface OptimizeOptions {
  start?: LatLng;
  startMinutes?: number;
  /** Wall-clock cap for the search; the best order found so far is kept. */
  timeBudgetMs?: number;
  /** Road driving times; defaults to straight line at AVG_SPEED_KMH. */
  travel?: TravelTimes;
  /** Today's closing time (minutes from midnight) per normalizedAddress; businesses only. */
  closingMinutes?: Record<string, number>;
}

export interface OptimizedRoute {
  stops: RouteStop[];
  /** Estimated arrival (minutes from midnight) per stop id; absent for un-geocoded stops. */
  etaMinutes: Record<string, number>;
  lateStopIds: string[];
  /** Businesses reached after their closing time (should be empty). */
  closedLateStopIds: string[];
}

/**
 * One whole-day route: no commit groups. Commit times are a soft cost, business closing times a near-hard one,
 * so areas emerge from driving cost. Stops without coordinates go at the end in commit order.
 * Re-optimizing mid-shift: delivered stops stay first in delivery order (no ETA, never late)
 * and the rest is planned from the last delivered stop's location.
 */
export function optimizeRoute(input: RouteStop[], opts: OptimizeOptions = {}): OptimizedRoute {
  // deliveredAt, not sequenceNumber: drivers skip and come back, and edits reset the sequence to 0.
  const done = input.filter((s) => s.isDelivered).sort((a, b) => (a.deliveredAt ?? '').localeCompare(b.deliveredAt ?? ''));
  const lastDone = done.map(coordOf).filter((c): c is LatLng => c !== null).pop();
  const from = lastDone ?? opts.start ?? DORVAL_STATION;
  const startClock = opts.startMinutes ?? DEFAULT_START_MINUTES;
  const travel = opts.travel ?? straightLine;
  const closing = opts.closingMinutes ?? {};
  // Runs on the JS thread; cap it so a large or infeasible day can't freeze the UI.
  const deadline = Date.now() + (opts.timeBudgetMs ?? DEFAULT_BUDGET_MS);

  const legs: Leg[] = [];
  const unlocated: RouteStop[] = [];
  for (const s of input) {
    if (s.isDelivered) continue;
    const at = coordOf(s);
    if (at) legs.push({ stop: s, at });
    else unlocated.push(s);
  }
  const pts = [from, ...legs.map((l) => l.at)];
  const T = pts.map((a) => pts.map((b) => travel.minutes(a, b)));
  const due = [0, ...legs.map((l) => l.stop.commitTimeMinutes)];
  const close = [Infinity, ...legs.map((l) => closing[l.stop.normalizedAddress] ?? Infinity)];
  const order = search(T, due, close, startClock, deadline);

  const etaMinutes: Record<string, number> = {};
  const lateStopIds: string[] = [];
  const closedLateStopIds: string[] = [];
  let clock = startClock;
  let prev = 0;
  for (const node of order) {
    const { stop } = legs[node - 1]!;
    clock += T[prev]![node]!;
    etaMinutes[stop.id] = clock;
    if (clock > stop.commitTimeMinutes) lateStopIds.push(stop.id);
    if (clock > close[node]!) closedLateStopIds.push(stop.id);
    clock += SERVICE_MINUTES;
    prev = node;
  }
  unlocated.sort((a, b) => a.commitTimeMinutes - b.commitTimeMinutes);
  const ordered = [...done, ...order.map((node) => legs[node - 1]!.stop), ...unlocated];

  return {
    stops: ordered.map((s, i) => ({ ...s, sequenceNumber: i + 1 })),
    etaMinutes,
    lateStopIds,
    closedLateStopIds,
  };
}
