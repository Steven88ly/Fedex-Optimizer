import { commitBucket, consolidateStops, haversineKm, LatLng, optimizeRoute } from '../src/services/commitRouteOptimizer';
import { buildSampleDorvalManifest } from '../src/data/sampleDorvalManifest';
import { createStop, DORVAL_STATION, RouteStop } from '../src/types/models';

const stop = (id: string, commit: number, lat: number | null, lng: number | null, extra: Partial<RouteStop> = {}): RouteStop =>
  createStop('s', { id, rawAddress: id, normalizedAddress: id, commitTimeMinutes: commit, latitude: lat, longitude: lng, ...extra });

describe('commitBucket', () => {
  it('uses inclusive 12:00 and 17:00 boundaries', () => {
    expect([630, 720, 721, 1020, 1021, 1200].map(commitBucket)).toEqual([1, 1, 2, 2, 3, 3]);
  });
});

describe('optimizeRoute', () => {
  it('never schedules 10:30 / 5 PM stops after 8 PM stops even when geographically closer', () => {
    const route = optimizeRoute([
      stop('eod-next-door', 1200, DORVAL_STATION.latitude + 0.001, DORVAL_STATION.longitude),
      stop('pm-far', 1020, 45.6, -73.5),
      stop('am-far', 630, 45.65, -73.55),
      stop('eod-2', 1200, 45.47, -73.75),
    ]);
    expect(route.stops.map((s) => s.id)).toEqual(['am-far', 'pm-far', 'eod-next-door', 'eod-2']);
    expect(route.stops.map((s) => s.sequenceNumber)).toEqual([1, 2, 3, 4]);
  });

  it('keeps bucket order for the full sample manifest', () => {
    const { stops, etaMinutes } = optimizeRoute(buildSampleDorvalManifest('s'));
    expect(stops).toHaveLength(25);
    const buckets = stops.map((s) => commitBucket(s.commitTimeMinutes));
    expect([...buckets].sort()).toEqual(buckets);
    const etas = stops.map((s) => etaMinutes[s.id]!);
    expect([...etas].sort((a, b) => a - b)).toEqual(etas);
  });

  it('reorders within a bucket to avoid a missed deadline', () => {
    // ~57 min drive to the 10:30 stop: direct arrival ≈10:29; NN's detour via the close 12:00 stop lands ≈10:34.
    const route = optimizeRoute(
      [stop('noon-close', 720, 45.47, -73.75), stop('1030-far', 630, 45.65, -73.45)],
      { startMinutes: 572 },
    );
    expect(route.stops[0]!.id).toBe('1030-far');
    expect(route.lateStopIds).toEqual([]);
  });

  it('reports late stops it cannot save', () => {
    const route = optimizeRoute([stop('a', 630, 45.65, -73.45)], { startMinutes: 625 });
    expect(route.lateStopIds).toEqual(['a']);
  });

  it('keeps un-geocoded stops at the end of their own bucket', () => {
    const route = optimizeRoute([stop('eod', 1200, 45.47, -73.75), stop('am-missing', 630, null, null), stop('am', 630, 45.46, -73.74)]);
    expect(route.stops.map((s) => s.id)).toEqual(['am', 'am-missing', 'eod']);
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

  it('still returns a complete, bucket-ordered route when the 2-opt time budget is exhausted', () => {
    const { stops } = optimizeRoute(buildSampleDorvalManifest('s'), { timeBudgetMs: -1 });
    expect(stops).toHaveLength(25);
    const buckets = stops.map((s) => commitBucket(s.commitTimeMinutes));
    expect([...buckets].sort()).toEqual(buckets);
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
    expect(r.stops.map((s) => s.id)).toEqual(['nan', 'a']);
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
