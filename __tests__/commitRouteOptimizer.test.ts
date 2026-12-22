import { CLOSE_PENALTY, COMMIT_WEIGHT, commitBucket, consolidateStops, DEFAULT_START_MINUTES, haversineKm, LatLng, optimizeRoute, SERVICE_MINUTES, travelMinutes } from '../src/services/commitRouteOptimizer';
import { buildSampleDorvalManifest } from '../src/data/sampleDorvalManifest';
import { createStop, DORVAL_STATION, RouteStop } from '../src/types/models';

const stop = (id: string, commit: number, lat: number | null, lng: number | null, extra: Partial<RouteStop> = {}): RouteStop =>
  createStop('s', { id, rawAddress: id, normalizedAddress: id, commitTimeMinutes: commit, latitude: lat, longitude: lng, ...extra });

describe('commitBucket', () => {
  it('uses inclusive 12:00 and 17:00 boundaries', () => {
    expect([630, 720, 721, 1020, 1021, 1200].map(commitBucket)).toEqual([1, 1, 2, 2, 3, 3]);
  });
});

const at = (dLatKm: number, extra: Partial<RouteStop> = {}) => ({
  latitude: DORVAL_STATION.latitude + dLatKm / 111.2,
  longitude: DORVAL_STATION.longitude,
  ...extra,
});
const ids = (r: { stops: RouteStop[] }) => r.stops.map((s) => s.id);

describe('optimizeRoute', () => {
  it('serves a 17:00 stop next door to a 10:30 stop in passing', () => {
    const r = optimizeRoute([
      stop('d', 630, at(4.4).latitude, at(4.4).longitude),
      stop('b', 1020, at(2.3).latitude, at(2.3).longitude),
      stop('a', 630, at(2.2).latitude, at(2.2).longitude),
    ]);
    expect(ids(r)).toEqual(['a', 'b', 'd']);
    expect(r.stops.map((s) => s.sequenceNumber)).toEqual([1, 2, 3]);
  });

  it('reaches a business closing at 12:00 before 12:00 even when it is far', () => {
    // Ten houses just south of the start (~35 min of service), the business ~24 km north (~46 min).
    const houses = Array.from({ length: 10 }, (_, i) => stop(`h${i}`, 1200, at(-0.03 * (i + 1)).latitude, at(0).longitude));
    const biz = stop('biz', 1200, at(24.5).latitude, at(0).longitude);
    const control = optimizeRoute([...houses, biz], { startMinutes: 660 });
    expect(ids(control).at(-1)).toBe('biz'); // pure driving would leave it for last, after closing
    const r = optimizeRoute([...houses, biz], { startMinutes: 660, closingMinutes: { biz: 720 } });
    expect(r.etaMinutes.biz).toBeLessThan(720);
    expect(r.closedLateStopIds).toEqual([]);
    expect(r.stops).toHaveLength(11);
  });

  it('lets a 10:30 house be late when that saves much more driving', () => {
    const line = [stop('h', 630, at(4).latitude, at(4).longitude), ...[1, 2, 3].map((k) => stop(`e${k}`, 1200, at(k).latitude, at(k).longitude))];
    const r = optimizeRoute(line, { startMinutes: 620 });
    expect(ids(r)).toEqual(['e1', 'e2', 'e3', 'h']);
    expect(r.lateStopIds).toEqual(['h']);
  });

  it('prices an asymmetric matrix in the cheap direction', () => {
    // Geographically C is nearest the start, but the road table makes S→A→B→C the only cheap way round.
    const S = { latitude: 45.5, longitude: -73.7 };
    const pts = { A: { latitude: 45.5, longitude: -73.67 }, B: { latitude: 45.5, longitude: -73.68 }, C: { latitude: 45.5, longitude: -73.69 } };
    const key = (p: LatLng) => Object.entries({ S, ...pts }).find(([, q]) => q.longitude === p.longitude)![0];
    const cheap: Record<string, number> = { SA: 1, AB: 1, BC: 1, SC: 0.9 };
    const travel = { minutes: (a: LatLng, b: LatLng) => (key(a) === key(b) ? 0 : cheap[key(a) + key(b)] ?? 10) };
    const r = optimizeRoute(
      Object.entries(pts).map(([id, p]) => stop(id, 1200, p.latitude, p.longitude)),
      { start: S, travel },
    );
    expect(ids(r)).toEqual(['A', 'B', 'C']);
  });

  it('reports a business it cannot save and keeps the route complete', () => {
    const r = optimizeRoute(
      [stop('biz', 1200, at(55).latitude, at(0).longitude), stop('house', 1200, at(1).latitude, at(1).longitude)],
      { closingMinutes: { biz: 545 } },
    );
    expect(r.closedLateStopIds).toEqual(['biz']);
    expect(ids(r).sort()).toEqual(['biz', 'house']);
  });

  it('gives a full sample manifest non-decreasing ETAs', () => {
    const { stops, etaMinutes } = optimizeRoute(buildSampleDorvalManifest('s'));
    expect(stops).toHaveLength(25);
    const etas = stops.map((s) => etaMinutes[s.id]!);
    expect([...etas].sort((a, b) => a - b)).toEqual(etas);
  });

  it('reports late stops it cannot save', () => {
    const route = optimizeRoute([stop('a', 630, 45.65, -73.45)], { startMinutes: 625 });
    expect(route.lateStopIds).toEqual(['a']);
  });

  it('puts un-geocoded stops at the end of the whole route in commit order', () => {
    const route = optimizeRoute([
      stop('eod-missing', 1200, null, null),
      stop('eod', 1200, 45.47, -73.75),
      stop('am-missing', 630, null, null),
      stop('am', 630, 45.46, -73.74),
    ]);
    expect(ids(route).slice(2)).toEqual(['am-missing', 'eod-missing']);
    expect(route.etaMinutes['am-missing']).toBeUndefined();
  });

  it('handles empty and single-stop input', () => {
    expect(optimizeRoute([]).stops).toEqual([]);
    expect(optimizeRoute([stop('x', 1200, 45.5, -73.6)]).stops[0]!.sequenceNumber).toBe(1);
  });

  it('2-opt never lengthens the nearest-neighbour route and shortens it overall', () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const km = (path: RouteStop[]) =>
      path.reduce((acc, s, i) => acc + haversineKm(i ? (path[i - 1] as LatLng) : DORVAL_STATION, s as LatLng), 0);
    let nnTotal = 0;
    let optTotal = 0;
    for (let t = 0; t < 20; t++) {
      const pts = Array.from({ length: 12 }, (_, i) => stop(`p${i}`, 1200, 45.45 + rand() * 0.06, -73.78 + rand() * 0.08));
      // reference nearest-neighbour order
      const left = [...pts];
      const nn: RouteStop[] = [];
      let pos: LatLng = DORVAL_STATION;
      while (left.length) {
        left.sort((a, b) => haversineKm(pos, a as LatLng) - haversineKm(pos, b as LatLng));
        nn.push(left.shift()!);
        pos = nn[nn.length - 1] as LatLng;
      }
      const opt = optimizeRoute(pts, { startMinutes: 480 }).stops;
      expect(km(opt)).toBeLessThanOrEqual(km(nn) + 1e-9);
      nnTotal += km(nn);
      optTotal += km(opt);
    }
    expect(optTotal).toBeLessThan(nnTotal);
  });

  it('still returns a complete route when the time budget is exhausted', () => {
    const input = buildSampleDorvalManifest('s');
    const { stops } = optimizeRoute(input, { timeBudgetMs: -1 });
    expect(stops.map((s) => s.id).sort()).toEqual(input.map((s) => s.id).sort());
  });
});

describe('consolidateStops', () => {
  it('merges identical normalized addresses, summing packages and keeping the earliest commit', () => {
    const merged = consolidateStops([
      stop('a', 1200, null, null, { normalizedAddress: 'x', packageCount: 2 }),
      stop('b', 630, 45.5, -73.6, { normalizedAddress: 'x', packageCount: 3, isOversized: true }),
      stop('c', 1020, 45.4, -73.7, { normalizedAddress: 'y' }),
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ id: 'a', packageCount: 5, commitTimeMinutes: 630, isOversized: true, latitude: 45.5 });
  });
  it('does not mutate its input', () => {
    const input = [stop('a', 1200, null, null, { normalizedAddress: 'x' }), stop('b', 1200, null, null, { normalizedAddress: 'x' })];
    consolidateStops(input);
    expect(input[0]!.packageCount).toBe(1);
  });
});

describe('non-finite coordinates', () => {
  it('treats NaN coordinates as un-geocoded instead of poisoning ETAs', () => {
    const r = optimizeRoute([stop('a', 1200, 45.5, -73.7), stop('nan', 630, NaN, NaN)]);
    expect(r.stops.map((s) => s.id)).toEqual(['a', 'nan']);
    expect(r.etaMinutes.nan).toBeUndefined();
    expect(Number.isFinite(r.etaMinutes.a)).toBe(true);
  });
});

describe('re-optimizing mid-shift', () => {
  it('keeps delivered stops first in delivery order (not old sequence) and plans the rest from the last delivery', () => {
    const route = optimizeRoute(
      [
        stop('todo-near-last', 1200, 45.6, -73.55),
        stop('done-2', 630, 45.6, -73.551, { isDelivered: true, sequenceNumber: 1, deliveredAt: '2026-12-02T15:00:00.000Z' }),
        stop('todo-near-dorval', 1200, DORVAL_STATION.latitude, DORVAL_STATION.longitude + 0.001),
        stop('done-1', 630, 45.5, -73.6, { isDelivered: true, sequenceNumber: 2, deliveredAt: '2026-12-02T14:00:00.000Z' }),
      ],
      { startMinutes: 13 * 60 },
    );
    expect(route.stops.map((s) => s.id)).toEqual(['done-1', 'done-2', 'todo-near-last', 'todo-near-dorval']);
    // Delivered 10:30 stops are not reported late at 13:00, and get no ETA.
    expect(route.lateStopIds).toEqual([]);
    expect(Object.keys(route.etaMinutes).sort()).toEqual(['todo-near-dorval', 'todo-near-last']);
  });
  it('consolidation keeps a stop undelivered if any merged part is', () => {
    const [m] = consolidateStops([
      stop('a', 1200, null, null, { normalizedAddress: 'x', isDelivered: true, deliveredAt: 't' }),
      stop('b', 1200, null, null, { normalizedAddress: 'x' }),
    ]);
    expect([m!.isDelivered, m!.deliveredAt, m!.packageCount]).toEqual([false, null, 2]);
  });
  it('handles co-located suites, all-delivered and all-unlocated routes', () => {
    // Two suites in one tower: zero travel between them, one service time each, nothing late or lost.
    const tower = optimizeRoute([stop('s1', 630, 45.5, -73.7), stop('s2', 630, 45.5, -73.7), stop('far', 1200, 45.6, -73.6)]);
    expect(tower.stops.map((s) => s.id).slice(0, 2).sort()).toEqual(['s1', 's2']);
    expect(Math.abs(tower.etaMinutes.s2! - tower.etaMinutes.s1!)).toBeCloseTo(3.5);
    const done = optimizeRoute([stop('a', 630, 45.5, -73.7, { isDelivered: true, deliveredAt: '2' }), stop('b', 1200, null, null, { isDelivered: true, deliveredAt: '1' })]);
    expect([done.stops.map((s) => s.id), done.lateStopIds, done.etaMinutes]).toEqual([['b', 'a'], [], {}]);
    const lost = optimizeRoute([stop('x', 1200, null, null), stop('y', 630, null, null)]);
    expect([lost.stops.map((s) => s.id), lost.lateStopIds]).toEqual([['y', 'x'], []]);
  });
});

describe('search speed and exact pricing', () => {
  // 150 stops in 12 clusters over a 7×9 km box: 12% 10:30, 23% 17:00, rest EOD. A phone runs this several
  // times slower than Node, so a good route must come early in the 3 s budget.
  const day = () => {
    let seed = 11;
    const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const centers = Array.from({ length: 12 }, () => ({ latitude: 45.44 + r() * 0.063, longitude: -73.83 + r() * 0.115 }));
    return Array.from({ length: 150 }, (_, i) => {
      const c = centers[i % 12]!;
      const u = r();
      return stop(`p${i}`, u < 0.12 ? 630 : u < 0.35 ? 1020 : 1200, c.latitude + (r() - 0.5) * 0.006, c.longitude + (r() - 0.5) * 0.008);
    });
  };
  const cost = (r: { stops: RouteStop[]; etaMinutes: Record<string, number> }) => {
    let prev: LatLng = DORVAL_STATION;
    let c = 0;
    for (const s of r.stops) {
      c += travelMinutes(prev, s as LatLng) + COMMIT_WEIGHT * Math.max(0, r.etaMinutes[s.id]! - s.commitTimeMinutes);
      prev = s as LatLng;
    }
    return c;
  };
  it('gets within 15% of the converged route cost in a third of the budget', () => {
    // Before neighbour lists and suffix shortcuts this scored ~1.7× converged at 1 s.
    const converged = cost(optimizeRoute(day(), { timeBudgetMs: 60_000 }));
    expect(cost(optimizeRoute(day(), { timeBudgetMs: 1000 }))).toBeLessThanOrEqual(converged * 1.15);
  }, 90_000);
  it('rejects a move that helps a commit but pushes a later business past closing', () => {
    // Order A,U,B,C. Moving U first saves 0.9 of commit cost for +0.5 min of driving, but makes C (after the point
    // where the route rejoins the old order) arrive 0.5 min later, past its closing with 0.2 min of slack.
    // Pricing that skipped the rest of the route would accept it.
    const S = { latitude: 45.5, longitude: -73.7 };
    const pts = {
      A: { latitude: 45.5, longitude: -73.69 },
      U: { latitude: 45.5, longitude: -73.68 },
      B: { latitude: 45.5, longitude: -73.67 },
      C: { latitude: 45.5, longitude: -73.66 },
    };
    const key = (p: LatLng) => Object.entries({ S, ...pts }).find(([, q]) => q.longitude === p.longitude)![0];
    const table: Record<string, number> = { SA: 5, SU: 5, AU: 1, UB: 1, UA: 1.5, AB: 1, BC: 1 };
    const travel = { minutes: (a: LatLng, b: LatLng) => (key(a) === key(b) ? 0 : table[key(a) + key(b)] ?? 10) };
    const r = optimizeRoute(
      (['A', 'U', 'B', 'C'] as const).map((id) => stop(id, id === 'U' ? 540 : 1200, pts[id].latitude, pts[id].longitude)),
      // A long budget: inexact pricing flips between the two orders until it runs out instead of settling.
      { start: S, travel, closingMinutes: { C: 558.7 }, timeBudgetMs: 60_000 },
    );
    expect(ids(r)).toEqual(['A', 'U', 'B', 'C']);
    expect(r.closedLateStopIds).toEqual([]);
  });
});

describe('pickups', () => {
  const pu = (id: string, open: number | null, close: number, lat: number | null, lng: number | null, extra: Partial<RouteStop> = {}) =>
    stop(id, close, lat, lng, { kind: 'pickup', windowStartMinutes: open, ...extra });
  /** When service actually starts at a stop: arrival plus any planned wait. */
  const serviceAt = (r: { etaMinutes: Record<string, number>; waitMinutes: Record<string, number> }, id: string) => r.etaMinutes[id]! + (r.waitMinutes[id] ?? 0);

  it('waits for a window to open when nothing can fill the gap', () => {
    const r = optimizeRoute([pu('p', 600, 960, at(0.5).latitude, at(0.5).longitude)]);
    expect(serviceAt(r, 'p')).toBeCloseTo(600);
    expect(r.waitMinutes.p).toBeCloseTo(600 - r.etaMinutes.p!);
    expect(r.missedWindowStopIds).toEqual([]);
  });

  it('does nearby deliveries instead of waiting for a pickup to open', () => {
    const near = Array.from({ length: 8 }, (_, i) => stop(`d${i}`, 1200, at(-0.15 * (i + 1)).latitude, DORVAL_STATION.longitude + 0.002 * (i % 2)));
    const r = optimizeRoute([pu('p', 570, 960, at(1).latitude, at(1).longitude), ...near]);
    expect(ids(r)[0]).not.toBe('p');
    expect(serviceAt(r, 'p')).toBeGreaterThanOrEqual(570 - 1e-6);
    expect(Object.values(r.waitMinutes).reduce((a, b) => a + b, 0)).toBeLessThan(5);
  });

  it('serves a far pickup before its window closes', () => {
    const houses = Array.from({ length: 10 }, (_, i) => stop(`h${i}`, 1200, at(-0.03 * (i + 1)).latitude, at(0).longitude));
    const r = optimizeRoute([...houses, pu('p', 660, 720, at(24.5).latitude, at(0).longitude)], { startMinutes: 660 });
    expect(r.etaMinutes.p).toBeLessThan(720);
    expect(r.missedWindowStopIds).toEqual([]);
    expect(r.stops).toHaveLength(11);
  });

  it('reports a pickup it cannot make and keeps the route', () => {
    const r = optimizeRoute([pu('p', 540, 545, at(55).latitude, at(0).longitude), stop('d', 1200, at(1).latitude, at(1).longitude)]);
    expect(r.missedWindowStopIds).toEqual(['p']);
    expect(r.closedLateStopIds).toEqual([]);
    expect(r.lateStopIds).toEqual([]);
    expect(ids(r).sort()).toEqual(['d', 'p']);
  });

  it('reports a closed window when re-optimizing mid-shift', () => {
    const r = optimizeRoute([pu('p', 780, 960, at(1).latitude, at(1).longitude)], { startMinutes: 1000 });
    expect(r.missedWindowStopIds).toEqual(['p']);
  });

  it('keeps two pickups at one address with different windows', () => {
    const here = at(2);
    const input = [
      pu('early', 600, 660, here.latitude, here.longitude, { normalizedAddress: 'x' }),
      pu('late', 900, 960, here.latitude, here.longitude, { normalizedAddress: 'x' }),
      stop('d1', 1200, at(1).latitude, at(1).longitude),
      stop('d2', 1200, at(3).latitude, at(3).longitude),
    ];
    const merged = consolidateStops(input);
    expect(merged.map((s) => s.id).sort()).toEqual(['d1', 'd2', 'early', 'late']);
    const r = optimizeRoute(merged);
    for (const [id, open, close] of [['early', 600, 660], ['late', 900, 960]] as const) {
      expect(serviceAt(r, id)).toBeGreaterThanOrEqual(open - 1e-6);
      expect(r.etaMinutes[id]).toBeLessThanOrEqual(close);
    }
  });

  it('never merges a pickup into a delivery at the same address', () => {
    const merged = consolidateStops([
      stop('d', 1200, 45.5, -73.7, { normalizedAddress: 'x' }),
      pu('p', 780, 960, 45.5, -73.7, { normalizedAddress: 'x' }),
      stop('d2', 630, 45.5, -73.7, { normalizedAddress: 'x' }),
    ]);
    expect(merged.map((s) => [s.id, s.kind, s.packageCount])).toEqual([['d', 'delivery', 2], ['p', 'pickup', 1]]);
  });

  it('lets delivery commit times only break ties', () => {
    // Equal driving either way round; the 10:30 stop first keeps it on time.
    const r = optimizeRoute([stop('eod', 1200, at(-1).latitude, at(-1).longitude), stop('am', 630, at(1).latitude, at(1).longitude)], { startMinutes: 625 });
    expect(ids(r)).toEqual(['am', 'eod']);
  });

  it('prices exactly around a later pickup that absorbs the shift', () => {
    // The start is A,U,B,C,P with U 1.5 min late. Moving U first costs +0.5 min of driving and saves 0.3 of commit
    // cost, but every later stop shifts 0.5 min later and P, which waits for its window anyway, waits 0.5 less:
    // −0.3 overall. A shortcut that assumed the rest of the route merely shifts would reject the move.
    const S = { latitude: 45.5, longitude: -73.7 };
    const pts = {
      A: { latitude: 45.5, longitude: -73.69 },
      U: { latitude: 45.5, longitude: -73.68 },
      B: { latitude: 45.5, longitude: -73.67 },
      C: { latitude: 45.5, longitude: -73.66 },
      P: { latitude: 45.5, longitude: -73.65 },
    };
    const key = (p: LatLng) => Object.entries({ S, ...pts }).find(([, q]) => q.longitude === p.longitude)![0];
    const table: Record<string, number> = { SA: 5, SU: 5, AU: 1, UA: 1.5, AB: 1, UB: 1, BC: 1, CP: 1 };
    const travel = { minutes: (a: LatLng, b: LatLng) => (key(a) === key(b) ? 0 : table[key(a) + key(b)] ?? 10) };
    const r = optimizeRoute(
      [
        stop('A', 1200, pts.A.latitude, pts.A.longitude),
        stop('U', 548, pts.U.latitude, pts.U.longitude),
        stop('B', 1200, pts.B.latitude, pts.B.longitude),
        stop('C', 1200, pts.C.latitude, pts.C.longitude),
        pu('P', 600, 960, pts.P.latitude, pts.P.longitude),
      ],
      { start: S, travel },
    );
    // Any order reaching P before 10:00 costs the same driving + waiting, so only U's place is pinned.
    expect(ids(r)[0]).toBe('U');
    expect(ids(r)[4]).toBe('P');
    expect(r.lateStopIds).toEqual([]);
  });

  it('gets within 15% of the converged cost in a third of the budget with pickups', () => {
    let seed = 11;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const centers = Array.from({ length: 12 }, () => ({ latitude: 45.44 + rnd() * 0.063, longitude: -73.83 + rnd() * 0.115 }));
    const day = () => {
      seed = 1234;
      return Array.from({ length: 150 }, (_, i) => {
        const c = centers[i % 12]!;
        const lat = c.latitude + (rnd() - 0.5) * 0.006;
        const lng = c.longitude + (rnd() - 0.5) * 0.008;
        if (i % 10 === 0) {
          const open = 600 + ((i / 10) % 5) * 60;
          return pu(`p${i}`, open, open + 150, lat, lng);
        }
        return stop(`d${i}`, rnd() < 0.12 ? 630 : 1200, lat, lng);
      });
    };
    const cost = (r: { stops: RouteStop[] }) => {
      let prev: LatLng = DORVAL_STATION;
      let clock = 540;
      let c = 0;
      for (const s of r.stops) {
        const drive = travelMinutes(prev, s as LatLng);
        const arrive = clock + drive;
        const open = s.kind === 'pickup' ? (s.windowStartMinutes ?? -Infinity) : -Infinity;
        c += drive + Math.max(0, open - arrive);
        c += s.kind === 'pickup' ? 1000 * Math.max(0, arrive - s.commitTimeMinutes) : COMMIT_WEIGHT * Math.max(0, arrive - s.commitTimeMinutes);
        clock = Math.max(arrive, open) + 3.5;
        prev = s as LatLng;
      }
      return c;
    };
    const converged = cost(optimizeRoute(day(), { timeBudgetMs: 60_000 }));
    expect(cost(optimizeRoute(day(), { timeBudgetMs: 1000 }))).toBeLessThanOrEqual(converged * 1.15);
  }, 90_000);
});

describe('exact pricing with pickups and late stops', () => {
  // Independent cost of a whole order: drive + wait + 0.2 × commit lateness + 1000 × lateness past a pickup's close.
  const fullCost = (order: RouteStop[]) => {
    let prev: LatLng = DORVAL_STATION;
    let clock = DEFAULT_START_MINUTES;
    let c = 0;
    for (const s of order) {
      const drive = travelMinutes(prev, s as LatLng);
      const arrive = clock + drive;
      const open = s.kind === 'pickup' ? (s.windowStartMinutes ?? -Infinity) : -Infinity;
      c += drive + Math.max(0, open - arrive);
      c += (s.kind === 'pickup' ? CLOSE_PENALTY : COMMIT_WEIGHT) * Math.max(0, arrive - s.commitTimeMinutes);
      clock = Math.max(arrive, open) + SERVICE_MINUTES;
      prev = s as LatLng;
    }
    return c;
  };
  /** Every or-opt (runs of 1–3) and 2-opt neighbour of `order`. */
  function* neighbours(order: RouteStop[]) {
    const n = order.length;
    for (let len = 1; len <= 3; len++)
      for (let i = 0; i + len <= n; i++) {
        const run = order.slice(i, i + len);
        const rest = [...order.slice(0, i), ...order.slice(i + len)];
        for (let p = 0; p <= rest.length; p++) if (p !== i) yield [...rest.slice(0, p), ...run, ...rest.slice(p)];
      }
    for (let i = 0; i < n - 1; i++)
      for (let j = i + 1; j < n; j++) yield [...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)];
  }

  it.each([3, 7, 19, 42, 77, 101])('a converged route has no improving move (seed %i)', (seed0) => {
    let seed = seed0;
    const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    // 24 stops over ~6 km (about 2.5 h of work from 9:00). Half the deliveries are due before the shift starts, so
    // they are late wherever they go and every shift of the route moves their cost; 5 pickups open between 10:20 and
    // 11:40 for 30–60 min, so the route waits at some. Both pricing shortcuts (a stretch that only shifts, and how much
    // a delay can save in waiting) fire on nearly every candidate here.
    const stops = Array.from({ length: 24 }, (_, i) => {
      const lat = DORVAL_STATION.latitude + (r() - 0.5) * 0.06;
      const lng = DORVAL_STATION.longitude + (r() - 0.5) * 0.08;
      if (i % 5 === 0) {
        const open = 620 + Math.floor(r() * 80);
        return stop(`p${i}`, open + 30 + Math.floor(r() * 30), lat, lng, { kind: 'pickup', windowStartMinutes: open });
      }
      return stop(`d${i}`, r() < 0.5 ? 500 : 1200, lat, lng);
    });
    expectLocalOptimum(stops);
  });

  it.each([5, 11, 23, 58, 90, 123])('a converged route that must wait has no improving move (seed %i)', (seed0) => {
    let seed = seed0;
    const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    // 12 deliveries (an hour of work) and pickups opening 10:00, 11:20 and 12:40 for 20 min: the route has to wait
    // between them, so a delay before a pickup is absorbed there and the rest of the route doesn't move.
    const stops = [
      ...Array.from({ length: 12 }, (_, i) =>
        stop(`d${i}`, r() < 0.5 ? 500 : 1200, DORVAL_STATION.latitude + (r() - 0.5) * 0.04, DORVAL_STATION.longitude + (r() - 0.5) * 0.05),
      ),
      ...[600, 680, 760].map((open, i) =>
        stop(`p${i}`, open + 20, DORVAL_STATION.latitude + (r() - 0.5) * 0.04, DORVAL_STATION.longitude + (r() - 0.5) * 0.05, {
          kind: 'pickup',
          windowStartMinutes: open,
        }),
      ),
    ];
    expectLocalOptimum(stops);
  });

  function expectLocalOptimum(stops: RouteStop[]) {
    const route = optimizeRoute(stops, { timeBudgetMs: 20_000 }).stops;
    const base = fullCost(route);
    for (const cand of neighbours(route)) expect(fullCost(cand)).toBeGreaterThanOrEqual(base - 1e-6);
  }
});
