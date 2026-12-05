import { COMMIT_WEIGHT, commitBucket, consolidateStops, haversineKm, LatLng, optimizeRoute, travelMinutes } from '../src/services/commitRouteOptimizer';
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
