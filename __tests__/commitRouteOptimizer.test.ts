import { commitBucket, consolidateStops, optimizeRoute } from '../src/services/commitRouteOptimizer';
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

  it('2-opt untangles a crossing NN path', () => {
    const pts: [number, number][] = [[45.50, -73.70], [45.52, -73.70], [45.50, -73.68], [45.52, -73.68], [45.51, -73.66]];
    const route = optimizeRoute(pts.map(([la, lo], i) => stop(`p${i}`, 1200, la, lo)));
    expect(route.stops).toHaveLength(5);
    expect(route.lateStopIds).toEqual([]);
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
