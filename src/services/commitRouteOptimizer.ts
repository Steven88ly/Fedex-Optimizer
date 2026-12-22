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
/** Cost per minute past a business's closing time or a pickup's window close: forbidden whenever an order avoids it. */
export const CLOSE_PENALTY = 1000;
/** Cost per minute parked waiting for a pickup window to open: the same as a minute of driving. */
export const WAIT_WEIGHT = 1;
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
 * Merges deliveries with the same normalized address: packages summed, earliest commit kept,
 * oversized if any part is. Keyed on address only — different suites in one tower stay separate stops.
 * Pickups are never merged: each keeps its own window, even beside a delivery or another pickup at that address.
 */
export function consolidateStops(stops: RouteStop[]): RouteStop[] {
  const byKey = new Map<string, RouteStop>();
  for (const s of stops) {
    if (s.kind === 'pickup') {
      byKey.set(`pickup:${s.id}`, { ...s });
      continue;
    }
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
 * Cost = drive minutes + WAIT_WEIGHT × minutes waiting for a window to open + COMMIT_WEIGHT × commit lateness
 * + CLOSE_PENALTY × lateness past closing. Service at a stop starts at max(arrival, open).
 * Nearest neighbour, then or-opt and 2-opt moves (first improvement), in two phases: first only moves that put a
 * stop next to one of its NEIGHBOURS closest stops (cheap, finds most of the gain early: a phone runs this several
 * times slower than a desktop), then every move, until none improves or the deadline passes.
 * The matrix may be asymmetric, so every candidate is re-priced from the first changed position, with an
 * early exit once its partial cost reaches the current best.
 */
function search(T: number[][], due: number[], close: number[], open: number[], startClock: number, deadline: number): number[] {
  const n = T.length - 1;
  if (n === 0) return [];

  // Hot path: typed arrays and plain comparisons (Math.max over ±Infinity was most of the search's time).
  const dueAt = Float64Array.from(due);
  const closeAt = Float64Array.from(close);
  const openAt = Float64Array.from(open);
  const stepCost = (drive: number, arrive: number, node: number) => {
    let c = drive;
    const o = openAt[node]!;
    if (arrive < o) c += WAIT_WEIGHT * (o - arrive);
    const du = dueAt[node]!;
    if (arrive > du) c += COMMIT_WEIGHT * (arrive - du);
    const cl = closeAt[node]!;
    if (arrive > cl) c += CLOSE_PENALTY * (arrive - cl);
    return c;
  };
  /** Clock when the van leaves a stop it reached at `arrive`. */
  const leave = (arrive: number, node: number) => {
    const o = openAt[node]!;
    return (arrive > o ? arrive : o) + SERVICE_MINUTES;
  };
  // Time-aware nearest neighbour: the next stop is the one cheapest to reach counting any wait for its window,
  // unless going there would make a still-reachable deadline unreachable; then the most urgent of those goes first.
  // Deadlines are the hard ones (pickup close, business closing); on a day with pickups commit times count too,
  // since time then shapes the whole route (measured: a 150-stop day with 15 pickups is within 5% of converged at
  // 1 s this way, 2.4× without). A good start matters: the phone has little time to repair it.
  const construct = (dl: number[]) => {
    const seq: number[] = [];
    const left = new Set(Array.from({ length: n }, (_, k) => k + 1));
    const timed = Array.from({ length: n }, (_, k) => k + 1).filter((k) => dl[k]! < Infinity);
    for (let prev = 0, t = startClock; left.size; ) {
      let best = -1;
      let bestScore = Infinity;
      for (const k of left) {
        const score = T[prev]![k]! + WAIT_WEIGHT * Math.max(0, open[k]! - (t + T[prev]![k]!));
        if (score < bestScore) [best, bestScore] = [k, score];
      }
      const after = leave(t + T[prev]![best]!, best);
      let urgent = -1;
      for (const q of timed) {
        if (q === best || !left.has(q)) continue;
        const reachableNow = t + T[prev]![q]! <= dl[q]!;
        const reachableAfter = after + T[best]![q]! <= dl[q]!;
        if (reachableNow && !reachableAfter && (urgent < 0 || dl[q]! < dl[urgent]!)) urgent = q;
      }
      if (urgent >= 0) best = urgent;
      seq.push(best);
      left.delete(best);
      t = leave(t + T[prev]![best]!, best);
      prev = best;
    }
    return seq;
  };
  const hasWindows = open.some((o) => o > -Infinity) || due.some((d, k) => d === Infinity && close[k]! < Infinity && k > 0);
  let order = construct(hasWindows ? close.map((c, k) => Math.min(c, due[k]!)) : close);
  let stopAt = deadline;
  if (n < 2) return order;


  // pre*[k] = state after the first k stops of `order`; pos[node] = its index in `order`.
  const preClock = new Float64Array(n + 1);
  const preCost = new Float64Array(n + 1);
  const pos = new Int32Array(n + 1);
  // preArrive[k] = arrival at order[k]. nextWait[k] = first position ≥ k whose stop has a window that opens (n if
  // none). Over the stretch order[k..nextWait[k]): segRate = cost per minute of delay (weights of the deadlines
  // already passed), segAhead = least time until a stop passes another deadline, segBehind = least time a passed
  // deadline is behind its stop. A shift d with −segBehind ≤ d ≤ segAhead changes the stretch by exactly d × segRate.
  // sufWait[k] = minutes waited at order[k..] (a delay can save at most that much waiting).
  const preArrive = new Float64Array(n);
  const sufWait = new Float64Array(n + 1);
  const nextWait = new Int32Array(n + 1);
  const segRate = new Float64Array(n + 1);
  const segAhead = new Float64Array(n + 1);
  const segBehind = new Float64Array(n + 1);
  const rebuild = () => {
    preClock[0] = startClock;
    let prev = 0;
    for (let k = 0; k < n; k++) {
      const node = order[k]!;
      pos[node] = k;
      const arrive = preClock[k]! + T[prev]![node]!;
      preCost[k + 1] = preCost[k]! + stepCost(T[prev]![node]!, arrive, node);
      preClock[k + 1] = leave(arrive, node);
      preArrive[k] = arrive;
      prev = node;
    }
    nextWait[n] = n;
    segRate[n] = 0;
    segAhead[n] = Infinity;
    segBehind[n] = Infinity;
    sufWait[n] = 0;
    for (let k = n - 1; k >= 0; k--) {
      const node = order[k]!;
      const waits = open[node]! > -Infinity;
      nextWait[k] = waits ? k : nextWait[k + 1]!;
      sufWait[k] = sufWait[k + 1]! + Math.max(0, open[node]! - preArrive[k]!);
      if (waits) {
        segRate[k] = 0;
        segAhead[k] = Infinity;
        segBehind[k] = Infinity;
        continue;
      }
      let rate = segRate[k + 1]!;
      let ahead = segAhead[k + 1]!;
      let behind = segBehind[k + 1]!;
      const dueGap = due[node]! - preArrive[k]!;
      if (dueGap >= 0) ahead = Math.min(ahead, dueGap);
      else [rate, behind] = [rate + COMMIT_WEIGHT, Math.min(behind, -dueGap)];
      const closeGap = close[node]! - preArrive[k]!;
      if (closeGap >= 0) ahead = Math.min(ahead, closeGap);
      else [rate, behind] = [rate + CLOSE_PENALTY, Math.min(behind, -closeGap)];
      segRate[k] = rate;
      segAhead[k] = ahead;
      segBehind[k] = behind;
    }
  };
  /**
   * Cost of the candidate whose k-th node is `at(k)`; it equals `order` before `from` and from `end` on.
   * Stops early at `bound`. Back on the old order, d is how much later the van leaves than before. Each stretch up
   * to the next stop with a window that opens just shifts by d, so while no stop in it crosses a deadline it costs
   * d × segRate more; that stretch is skipped, and at the window stop the wait absorbs what it can. The walk only
   * resumes where a deadline could be crossed; it ends once the shift is gone. Exact, never estimated.
   */
  const price = (at: (k: number) => number, from: number, end: number, bound: number) => {
    let clock = preClock[from]!;
    let c = preCost[from]!;
    let prev = from === 0 ? 0 : order[from - 1]!;
    let k = from;
    while (k < n && c < bound) {
      const node = at(k);
      const arrive = clock + T[prev]![node]!;
      c += stepCost(T[prev]![node]!, arrive, node);
      clock = leave(arrive, node);
      prev = node;
      k++;
      if (k - 1 < end) continue;
      // Back on the old order from k on: skip what the shift leaves unchanged.
      for (;;) {
        const d = clock - preClock[k]!;
        if (Math.abs(d) < 1e-9 || k >= n) return c + preCost[n]! - preCost[k]!;
        // Later never makes driving or lateness cheaper; it can only save waiting, at most min(d, what is left).
        if (d > 0 && c + preCost[n]! - preCost[k]! - WAIT_WEIGHT * Math.min(d, sufWait[k]!) >= bound) return bound;
        if (d > segAhead[k]! || -d > segBehind[k]!) break; // a deadline is crossed in this stretch: walk it
        const w = nextWait[k]!;
        c += preCost[w]! - preCost[k]! + d * segRate[k]!;
        if (w >= n) return c;
        const nodeW = order[w]!;
        const drive = T[w === 0 ? 0 : order[w - 1]!]![nodeW]!;
        const arriveW = preArrive[w]! + d;
        c += stepCost(drive, arriveW, nodeW);
        clock = leave(arriveW, nodeW);
        prev = nodeW;
        k = w + 1;
        if (c >= bound) return c;
      }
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
  // Stops with a hard close and no commit (pickups): the ones whose place is set by the clock, not the map.
  const windowed = Array.from({ length: n }, (_, k) => k + 1).filter((k) => due[k] === Infinity && close[k]! < Infinity);
  /** Moves a pickup to positions whose planned time falls in its window (≤ 12 of them); true if anything improved. */
  const windowMoves = () => {
    let improved = false;
    for (const node of windowed) {
      if (Date.now() > stopAt) return improved;
      // First position the route reaches by the window's open, last one still before its close.
      let lo = 0;
      while (lo < n && preArrive[lo]! < open[node]!) lo++;
      let hi = lo;
      while (hi < n && preArrive[hi]! <= close[node]!) hi++;
      const from = Math.max(0, lo - 1);
      const span = Math.max(1, hi - from);
      const step = Math.max(1, Math.floor(span / 12));
      for (let k = from; k <= Math.min(n - 1, hi); k += step) {
        if (orOpt(pos[node]!, 1, k > pos[node]! ? k - 1 : k)) {
          improved = true;
          break;
        }
      }
    }
    return improved;
  };

  const fastPass = () => {
    let improved = windowed.length > 0 && windowMoves();
    for (let len = 1; len <= 3; len++) {
      for (let i = 0; i + len <= n; i++) {
        if (Date.now() > stopAt) return false;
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
      if (Date.now() > stopAt) return false;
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
        if (Date.now() > stopAt) return false;
        for (let p = 0; p <= n - len; p++) improved = orOpt(i, len, p) || improved;
      }
    }
    for (let i = 0; i < n - 1; i++) {
      if (Date.now() > stopAt) return false;
      for (let j = i + 1; j < n; j++) improved = twoOpt(i, j) || improved;
    }
    return improved;
  };

  const improve = (until: number) => {
    stopAt = until;
    while (fastPass());
    while (Date.now() <= stopAt && fullPass()) while (fastPass());
  };
  improve(deadline);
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
  /** Deliveries projected past their commit time. */
  lateStopIds: string[];
  /** Businesses reached after their closing time (should be empty). Deliveries only. */
  closedLateStopIds: string[];
  /** Minutes the plan waits at a stop for its window to open; only stops with a wait. */
  waitMinutes: Record<string, number>;
  /** Pickups reached after their window closed (should be empty). */
  missedWindowStopIds: string[];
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
  // A pickup: no commit cost, its window close is the hard limit, and it can't be served before it opens
  // (an open still to be set counts as open from the start of the shift).
  const pickup = (l: Leg) => l.stop.kind === 'pickup';
  const due = [Infinity, ...legs.map((l) => (pickup(l) ? Infinity : l.stop.commitTimeMinutes))];
  const close = [Infinity, ...legs.map((l) => (pickup(l) ? l.stop.commitTimeMinutes : closing[l.stop.normalizedAddress] ?? Infinity))];
  const open = [-Infinity, ...legs.map((l) => (pickup(l) ? l.stop.windowStartMinutes ?? -Infinity : -Infinity))];
  const order = search(T, due, close, open, startClock, deadline);

  const etaMinutes: Record<string, number> = {};
  const waitMinutes: Record<string, number> = {};
  const lateStopIds: string[] = [];
  const closedLateStopIds: string[] = [];
  const missedWindowStopIds: string[] = [];
  let clock = startClock;
  let prev = 0;
  for (const node of order) {
    const leg = legs[node - 1]!;
    const { stop } = leg;
    clock += T[prev]![node]!;
    etaMinutes[stop.id] = clock;
    if (pickup(leg)) {
      if (clock > close[node]!) missedWindowStopIds.push(stop.id);
      if (open[node]! > clock) waitMinutes[stop.id] = open[node]! - clock;
      clock = Math.max(clock, open[node]!);
    } else {
      if (clock > stop.commitTimeMinutes) lateStopIds.push(stop.id);
      if (clock > close[node]!) closedLateStopIds.push(stop.id);
    }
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
    waitMinutes,
    missedWindowStopIds,
  };
}
