import { decodePolyline6, parseOsrm, parseValhalla, PROVIDERS, routeProgress, type DriveRoute } from '../src/services/routeProvider';

// A straight-ish run east along a street, then a right turn south.
const line = [
  { latitude: 45.47, longitude: -73.81 },
  { latitude: 45.47, longitude: -73.8 },
  { latitude: 45.46, longitude: -73.8 },
];

// Standard Google polyline encoder at 1e6 precision (Valhalla's format).
const enc = (pts: typeof line) => {
  let out = '', pl = 0, pg = 0;
  const one = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (n >= 0x20) { s += String.fromCharCode((0x20 | (n & 0x1f)) + 63); n >>= 5; }
    return s + String.fromCharCode(n + 63);
  };
  for (const p of pts) {
    const la = Math.round(p.latitude * 1e6), lo = Math.round(p.longitude * 1e6);
    out += one(la - pl) + one(lo - pg);
    [pl, pg] = [la, lo];
  }
  return out;
};

describe('parseOsrm', () => {
  const body = {
    routes: [{
      duration: 300,
      geometry: { coordinates: line.map((p) => [p.longitude, p.latitude]) },
      legs: [{ steps: [
        { name: 'Boulevard Hymus', maneuver: { type: 'depart', location: [-73.81, 45.47] } },
        { name: 'Avenue Avro', maneuver: { type: 'turn', modifier: 'right', location: [-73.8, 45.47] } },
        { name: '', maneuver: { type: 'arrive', location: [-73.8, 45.46] } },
      ] }],
    }],
  };
  it('reads line, minutes and turns placed on the line', () => {
    const r = parseOsrm(body)!;
    expect(r.line).toEqual(line);
    expect(r.minutes).toBe(5);
    expect(r.turns.map((t) => [t.text, t.dir, t.index])).toEqual([
      ['Head out on Boulevard Hymus', 'straight', 0],
      ['Right onto Avenue Avro', 'right', 1],
      ['Arrive at stop', 'arrive', 2],
    ]);
  });
  it('returns null when OSRM finds no route', () => expect(parseOsrm({ code: 'NoRoute', routes: [] })).toBeNull());
});

describe('parseValhalla', () => {
  it('decodes the polyline6 shape and maps maneuver types', () => {
    const shape = enc(line);
    const r = parseValhalla({
      trip: { summary: { time: 120 }, legs: [{ shape, maneuvers: [
        { type: 1, instruction: 'Drive east on Boulevard Hymus.', begin_shape_index: 0 },
        { type: 10, instruction: 'Turn right onto Avenue Avro.', begin_shape_index: 1 },
        { type: 4, instruction: 'You have arrived at your destination.', begin_shape_index: 2 },
      ] }] },
    })!;
    expect(r.line).toEqual(line);
    expect(r.line).toEqual(line);
    expect(r.minutes).toBe(2);
    expect(r.turns.map((t) => [t.text, t.dir])).toEqual([
      ['Drive east on Boulevard Hymus', 'straight'],
      ['Turn right onto Avenue Avro', 'right'],
      ['You have arrived at your destination', 'arrive'],
    ]);
  });
  it('round-trips a polyline6 encoding', () => {
    expect(decodePolyline6(enc(line))).toEqual(line);
  });
  it('returns null on an error body', () => expect(parseValhalla({ error: 'No path' })).toBeNull());
});

describe('routeProgress', () => {
  const route: DriveRoute = {
    line,
    minutes: 4,
    turns: [
      { text: 'Head east', dir: 'straight', index: 0 },
      { text: 'Right onto Avenue Avro', dir: 'right', index: 1 },
      { text: 'Arrive at stop', dir: 'arrive', index: 2 },
    ],
  };
  it('points at the next turn ahead with the distance to it', () => {
    const p = routeProgress(route, { latitude: 45.47, longitude: -73.805 }); // halfway along the first segment
    expect(p.turn?.text).toBe('Right onto Avenue Avro');
    expect(p.meters).toBeGreaterThan(350);
    expect(p.meters).toBeLessThan(430); // ~390 m
    expect(p.offRoute).toBe(false);
    expect(p.minutesLeft).toBeLessThan(4);
  });
  it('after the turn, the next maneuver is arriving', () => {
    expect(routeProgress(route, { latitude: 45.465, longitude: -73.8 }).turn?.dir).toBe('arrive');
  });
  it('flags off-route when more than ~60 m from the line', () => {
    expect(routeProgress(route, { latitude: 45.472, longitude: -73.805 }).offRoute).toBe(true); // ~220 m north
  });
});

describe('providers', () => {
  const ok = (body: unknown) => async () => ({ ok: true, json: async () => body });
  it('OSRM builds a lon,lat URL and parses the reply', async () => {
    let url = '';
    const r = await PROVIDERS.osrm.get(line[0]!, line[2]!, async (u, i) => { url = u; return ok({ routes: [] })(); });
    expect(url).toContain('/driving/-73.81,45.47;-73.8,45.46?');
    expect(r).toBeNull();
  });
  it('Valhalla returns null on an HTTP error', async () => {
    expect(await PROVIDERS.valhalla.get(line[0]!, line[2]!, async () => ({ ok: false, json: async () => ({}) }))).toBeNull();
  });
});
