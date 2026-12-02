import { geocodeBatch, GeocodeCache, geocodeQuery, inMontreal } from '../src/services/montrealGeocoder';

const memCache = (): GeocodeCache & { store: Map<string, { latitude: number; longitude: number }> } => {
  const store = new Map();
  return { store, get: async (k) => store.get(k) ?? null, put: async (k, c) => void store.set(k, c) };
};
const reply = (body: unknown) => async () => ({ ok: true, json: async () => body });

describe('geocodeBatch', () => {
  it('uses cache without network and dedupes addresses', async () => {
    const cache = memCache();
    cache.store.set('a', { latitude: 45.5, longitude: -73.6 });
    const fetcher = jest.fn(reply([]));
    const out = await geocodeBatch([{ rawAddress: 'A', normalizedAddress: 'a' }, { rawAddress: 'A.', normalizedAddress: 'a' }], cache, { fetcher });
    expect(fetcher).not.toHaveBeenCalled();
    expect(out.get('a')).toEqual({ latitude: 45.5, longitude: -73.6 });
  });

  it('caches network hits and rejects results outside Greater Montreal', async () => {
    const cache = memCache();
    const fetcher = jest
      .fn()
      .mockImplementationOnce(reply([{ lat: '45.47', lon: '-73.75' }]))
      .mockImplementationOnce(reply([{ lat: '46.81', lon: '-71.21' }])); // Quebec City
    const out = await geocodeBatch(
      [{ rawAddress: '1 Rue A', normalizedAddress: 'a' }, { rawAddress: '1 Rue B', normalizedAddress: 'b' }],
      cache,
      { fetcher, sleep: async () => {} },
    );
    expect(out.get('a')).toEqual({ latitude: 45.47, longitude: -73.75 });
    expect(out.get('b')).toBeNull();
    expect(cache.store.has('a')).toBe(true);
    expect(cache.store.has('b')).toBe(false);
    expect(String(fetcher.mock.calls[0]![0])).toContain('bounded=1');
  });

  it('survives network errors', async () => {
    const out = await geocodeBatch([{ rawAddress: 'x', normalizedAddress: 'x' }], memCache(), {
      fetcher: async () => { throw new Error('offline'); },
    });
    expect(out.get('x')).toBeNull();
  });
});

it('inMontreal bounds', () => {
  expect(inMontreal({ latitude: 45.4695, longitude: -73.7449 })).toBe(true);
  expect(inMontreal({ latitude: 45.3, longitude: -73.7 })).toBe(false);
});

it('geocodeQuery strips unit info Nominatim cannot parse', () => {
  expect(geocodeQuery('200-1234 Boul St-Jean, Pointe-Claire')).toBe('1234 Boul St-Jean, Pointe-Claire');
  expect(geocodeQuery('1234 Boul. Saint-Jean Suite 200')).toBe('1234 Boul. Saint-Jean');
  expect(geocodeQuery('1500 Rue Ste-Catherine O. app. 4, Montréal')).toBe('1500 Rue Ste-Catherine O., Montréal');
  expect(geocodeQuery('3500 Place Ste-Foy')).toBe('3500 Place Ste-Foy');
});
