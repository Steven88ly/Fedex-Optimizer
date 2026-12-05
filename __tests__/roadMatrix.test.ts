import { fetchTravelTimes, matrixTimes } from '../src/services/roadMatrix';
import { optimizeRoute, travelMinutes, type LatLng } from '../src/services/commitRouteOptimizer';
import { createStop } from '../src/types/models';

const p = (i: number): LatLng => ({ latitude: 45.45 + i * 0.001, longitude: -73.8 + i * 0.0005 });
const noSleep = async () => {};
/** Fake OSRM table server: duration (s) = 60 × (to index − from index) mod 1000, i.e. asymmetric. */
const osrm = (calls: string[]) => async (url: string) => {
  calls.push(url);
  const coords = url.split('/driving/')[1]!.split('?')[0]!.split(';').map((c) => c.split(',').map(Number) as [number, number]);
  const idx = (c: [number, number]) => Math.round((c[1] - 45.45) / 0.001);
  return {
    ok: true,
    json: async () => ({ code: 'Ok', durations: coords.map((a) => coords.map((b) => 60 * ((idx(b) - idx(a) + 1000) % 1000))) }),
  };
};

describe('matrixTimes', () => {
  it('reads seconds as minutes and keeps each direction', () => {
    const t = matrixTimes([p(0), p(1)], [[0, 120], [600, 0]]);
    expect(t.minutes(p(0), p(1))).toBe(2);
    expect(t.minutes(p(1), p(0))).toBe(10);
  });
  it('gives 0 between co-located points', () => {
    expect(matrixTimes([p(0)], [[0]]).minutes(p(0), { ...p(0) })).toBe(0);
  });
  it('falls back to straight line for a null (unroutable) cell or an unknown point', () => {
    const t = matrixTimes([p(0), p(1)], [[0, null], [60, 0]]);
    expect(t.minutes(p(0), p(1))).toBeCloseTo(travelMinutes(p(0), p(1)));
    expect(t.minutes(p(1), p(0))).toBe(1);
    expect(t.minutes(p(0), p(5))).toBeCloseTo(travelMinutes(p(0), p(5)));
  });
});

describe('fetchTravelTimes', () => {
  it('makes one lon,lat table request for a small route', async () => {
    const calls: string[] = [];
    const { times, offline } = await fetchTravelTimes([p(0), p(1), p(2), p(1)], { fetcher: osrm(calls), sleep: noSleep });
    expect(offline).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('router.project-osrm.org/table/v1/driving/-73.8,45.45;');
    expect(calls[0]!.split('/driving/')[1]!.split('?')[0]!.split(';')).toHaveLength(3); // deduped
    expect(times.minutes(p(0), p(2))).toBe(2);
    expect(times.minutes(p(2), p(0))).toBe(998);
  });
  it('fetches 120 points in blocks of 50 with every pair filled', async () => {
    const calls: string[] = [];
    const pts = Array.from({ length: 120 }, (_, i) => p(i));
    const { times, offline } = await fetchTravelTimes(pts, { fetcher: osrm(calls), sleep: noSleep });
    expect(offline).toBe(false);
    expect(calls).toHaveLength(3); // 3 blocks → pairs (0,1) (0,2) (1,2)
    for (const u of calls) expect(u.split('/driving/')[1]!.split('?')[0]!.split(';').length).toBeLessThanOrEqual(100);
    expect(times.minutes(p(3), p(110))).toBe(107);
    expect(times.minutes(p(110), p(3))).toBe(893);
    expect(times.minutes(p(60), p(70))).toBe(10);
  });
  it('falls back to straight line when offline, and the route is still complete', async () => {
    const pts = [p(0), p(1), p(2)];
    const { times, offline } = await fetchTravelTimes(pts, { fetcher: async () => { throw new Error('offline'); }, sleep: noSleep });
    expect(offline).toBe(true);
    expect(times.minutes(p(0), p(2))).toBeCloseTo(travelMinutes(p(0), p(2)));
    const stops = pts.map((c, i) => createStop('s', { id: `s${i}`, rawAddress: `${i}`, normalizedAddress: `${i}`, ...c }));
    expect(optimizeRoute(stops, { travel: times }).stops).toHaveLength(3);
  });
  it('treats an OSRM error code as offline', async () => {
    const r = await fetchTravelTimes([p(0), p(1)], { fetcher: async () => ({ ok: true, json: async () => ({ code: 'InvalidQuery' }) }), sleep: noSleep });
    expect(r.offline).toBe(true);
  });
  it('makes no request for fewer than two distinct points', async () => {
    const calls: string[] = [];
    const r = await fetchTravelTimes([p(0), p(0)], { fetcher: osrm(calls), sleep: noSleep });
    expect([calls.length, r.offline]).toEqual([0, false]);
  });
});

describe('fetchTravelTimes with a hanging connection', () => {
  it('gives up after the timeout and falls back to straight line', async () => {
    const r = await fetchTravelTimes([p(0), p(1)], { fetcher: () => new Promise(() => {}), sleep: noSleep, timeoutMs: 20 });
    expect(r.offline).toBe(true);
  });
});
