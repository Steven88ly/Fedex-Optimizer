import { closingsForDay, lookupBusinessHours, matchPlaces, overpassQuery, type HttpFetcher, type OsmElement } from '../src/services/businessHours';
import type { BusinessEntry } from '../src/services/openingHours';

const stop = { normalizedAddress: '1234 boul hymus pointe claire', latitude: 45.47, longitude: -73.8 };
const house = { normalizedAddress: '55 ave avro', latitude: 45.48, longitude: -73.81 };
const M = 1 / 111_200; // degrees latitude per metre
const el = (id: number, metres: number, tags: Record<string, string>): OsmElement => ({ type: 'node', id, lat: stop.latitude + metres * M, lon: stop.longitude, tags });

describe('overpassQuery', () => {
  it('asks for named businesses within 25 m and for the same civic number', () => {
    const q = overpassQuery([stop, house]);
    expect(q).toContain('nwr(around:25,45.47,-73.8)[name][~"^(shop|office|amenity|craft|company|industrial)$"~"."];');
    expect(q).toContain('["addr:housenumber"="1234"]');
    expect(q).toContain('around:25,45.48,-73.81');
    expect(q).toMatch(/^\[out:json\]/);
    expect(q).toMatch(/out tags bb;$/);
  });
});

describe('matchPlaces', () => {
  it('takes a named shop 10 m away', () => {
    expect(matchPlaces(stop, [el(1, 10, { name: 'Dépanneur', shop: 'convenience', opening_hours: 'Mo-Su 07:00-23:00' })])).toEqual({
      name: 'Dépanneur',
      openingHours: 'Mo-Su 07:00-23:00',
    });
  });
  it('ignores a shop 200 m away at another address', () => {
    expect(matchPlaces(stop, [el(1, 200, { name: 'Far', shop: 'bakery', 'addr:housenumber': '1300', 'addr:street': 'Boulevard Hymus' })]).name).toBeNull();
  });
  it('accepts an office 200 m away tagged with the same civic number and street', () => {
    const r = matchPlaces(stop, [{ type: 'way', id: 9, bounds: { minlat: stop.latitude + 200 * M, maxlat: stop.latitude + 210 * M, minlon: stop.longitude, maxlon: stop.longitude }, tags: { name: 'Acme', office: 'company', 'addr:housenumber': '1234', 'addr:street': 'Boulevard Hymus' } }]);
    expect(r.name).toBe('Acme');
  });
  it('takes a large building whose outline is within 25 m even when its middle is ~120 m away', () => {
    // Warehouse footprint from 10 m to 250 m north of the stop: Overpass matched its edge, not its middle.
    const bounds = { minlat: stop.latitude + 10 * M, maxlat: stop.latitude + 250 * M, minlon: stop.longitude - 0.001, maxlon: stop.longitude + 0.001 };
    const r = matchPlaces(stop, [{ type: 'way', id: 7, bounds, tags: { name: 'Entrepôt', industrial: 'warehouse', opening_hours: 'Mo-Fr 07:00-12:00' } }]);
    expect(r).toEqual({ name: 'Entrepôt', openingHours: 'Mo-Fr 07:00-12:00' });
  });
  it('takes a building the stop is inside', () => {
    const bounds = { minlat: stop.latitude - 0.001, maxlat: stop.latitude + 0.001, minlon: stop.longitude - 0.002, maxlon: stop.longitude + 0.002 };
    expect(matchPlaces(stop, [{ type: 'way', id: 8, bounds, tags: { name: 'Mall', shop: 'mall' } }]).name).toBe('Mall');
  });
  it('ignores a building whose nearest edge is 60 m away', () => {
    const bounds = { minlat: stop.latitude + 60 * M, maxlat: stop.latitude + 100 * M, minlon: stop.longitude - 0.001, maxlon: stop.longitude + 0.001 };
    expect(matchPlaces(stop, [{ type: 'way', id: 9, bounds, tags: { name: 'Far', office: 'x' } }]).name).toBeNull();
  });
  it('ignores the same civic number on another street', () => {
    expect(matchPlaces(stop, [el(1, 200, { name: 'X', office: 'company', 'addr:housenumber': '1234', 'addr:street': 'Avenue Avro' })]).name).toBeNull();
  });
  it('ignores a named parking lot', () => {
    expect(matchPlaces(stop, [el(1, 5, { name: 'P1', amenity: 'parking' })]).name).toBeNull();
  });
  it('lists every tenant once, one hours line each (empty when unknown)', () => {
    const shop = el(1, 5, { name: 'A', shop: 'x', opening_hours: 'Mo-Fr 08:00-17:00', 'addr:housenumber': '1234', 'addr:street': 'Boul. Hymus' });
    expect(matchPlaces(stop, [shop, shop, el(2, 8, { name: 'B', office: 'y' })])).toEqual({ name: 'A; B', openingHours: 'Mo-Fr 08:00-17:00\n' });
  });
  it('finds no business when nothing matches', () => {
    expect(matchPlaces(stop, [])).toEqual({ name: null, openingHours: null });
  });
});

describe('lookupBusinessHours', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const fresh: BusinessEntry = { name: 'Cached', openingHours: null, fetchedAt: '2026-11-01T00:00:00Z' };
  const stale: BusinessEntry = { name: 'Old', openingHours: null, fetchedAt: '2026-01-01T00:00:00Z' };
  const memCache = (seed: Record<string, BusinessEntry> = {}) => {
    const store = new Map(Object.entries(seed));
    const puts: string[] = [];
    return { store, puts, get: async (a: string) => store.get(a) ?? null, put: async (a: string, e: BusinessEntry) => void (puts.push(a), store.set(a, e)) };
  };
  const reply = (body: unknown, ok = true) => ({ ok, json: async () => body });
  const shopAt = { type: 'node', id: 1, lat: stop.latitude, lon: stop.longitude, tags: { name: 'Shop', shop: 'x', opening_hours: 'Mo-Fr 08:00-12:00' } };

  it('uses a fresh cache entry without any request', async () => {
    const urls: string[] = [];
    const cache = memCache({ [stop.normalizedAddress]: fresh });
    const r = await lookupBusinessHours([stop], cache, { now, fetcher: async (u) => (urls.push(u), reply({ elements: [] })) });
    expect(urls).toEqual([]);
    expect(r.entries.get(stop.normalizedAddress)).toEqual(fresh);
  });
  it('looks up stale and missing stops in one POST and caches every result, houses included', async () => {
    const calls: { url: string; body?: string; method?: string }[] = [];
    const cache = memCache({ [stop.normalizedAddress]: stale });
    const fetcher: HttpFetcher = async (url, init) => (calls.push({ url, ...init }), reply({ elements: [shopAt] }));
    const r = await lookupBusinessHours([stop, house, stop], cache, { now, fetcher });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe('https://overpass-api.de/api/interpreter');
    expect(decodeURIComponent(calls[0]!.body!.replace(/^data=/, ''))).toContain('around:25,45.48,-73.81');
    expect(r.offline).toBe(false);
    expect(r.entries.get(stop.normalizedAddress)).toMatchObject({ name: 'Shop', openingHours: 'Mo-Fr 08:00-12:00', fetchedAt: now.toISOString() });
    expect(r.entries.get(house.normalizedAddress)).toMatchObject({ name: null });
    expect(cache.puts.sort()).toEqual([house.normalizedAddress, stop.normalizedAddress].sort());
  });
  it('tries the mirror when the main server fails or returns a runtime error', async () => {
    for (const bad of [reply({}, false), reply({ elements: [], remark: 'runtime error: Query timed out' })]) {
      const urls: string[] = [];
      const r = await lookupBusinessHours([stop], memCache(), { now, fetcher: async (u) => (urls.push(u), urls.length === 1 ? bad : reply({ elements: [shopAt] })) });
      expect(urls[1]).toBe('https://overpass.kumi.systems/api/interpreter');
      expect(r.entries.get(stop.normalizedAddress)?.name).toBe('Shop');
    }
  });
  it('continues without hours and caches nothing when both servers fail', async () => {
    const cache = memCache({ [stop.normalizedAddress]: stale });
    const r = await lookupBusinessHours([stop, house], cache, { now, fetcher: async () => { throw new Error('offline'); } });
    expect(r.offline).toBe(true);
    expect(r.entries.size).toBe(0);
    expect(cache.puts).toEqual([]);
  });
  it('sends a generic User-Agent', async () => {
    let headers: Record<string, string> = {};
    await lookupBusinessHours([stop], memCache(), { now, fetcher: async (_u, i) => ((headers = i.headers), reply({ elements: [] })) });
    expect(headers['User-Agent']).toBe('RouteCompanion/0.1');
  });
});

describe('closingsForDay', () => {
  it('maps businesses to closing minutes and lists those closed today', () => {
    const t = '2026-12-01T00:00:00Z';
    const r = closingsForDay(
      new Map<string, BusinessEntry>([
        ['biz', { name: 'A', openingHours: 'Mo-Fr 08:00-12:00', fetchedAt: t }],
        ['house', { name: null, openingHours: null, fetchedAt: t }],
        ['shut', { name: 'B', openingHours: 'Mo-Su off', fetchedAt: t }],
      ]),
      1,
    );
    expect(r).toEqual({ closing: { biz: 720 }, closedToday: ['shut'] });
  });
});

describe('lookupBusinessHours with a hanging connection', () => {
  it('gives up on each server after the timeout and continues without hours', async () => {
    const stop = { normalizedAddress: '1 rue x', latitude: 45.47, longitude: -73.8 };
    const r = await lookupBusinessHours([stop], { get: async () => null, put: async () => {} }, { fetcher: () => new Promise(() => {}), timeoutMs: 20 });
    expect(r.offline).toBe(true);
  });
});

describe('lookupBusinessHours on a slow cold-cache query', () => {
  afterEach(() => jest.useRealTimers());
  it('waits long enough for a 20 s Overpass answer instead of giving up', async () => {
    jest.useFakeTimers();
    const stop = { normalizedAddress: '1 rue x', latitude: 45.47, longitude: -73.8 };
    const slow = () => new Promise<{ ok: boolean; json(): Promise<unknown> }>((r) => setTimeout(() => r({ ok: true, json: async () => ({ elements: [] }) }), 20_000));
    const pending = lookupBusinessHours([stop], { get: async () => null, put: async () => {} }, { fetcher: slow });
    await jest.advanceTimersByTimeAsync(60_000);
    expect((await pending).offline).toBe(false);
  });
});
