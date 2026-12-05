import { haversineKm, type LatLng } from './commitRouteOptimizer';
import type { Fetcher } from './montrealGeocoder';

export type TurnDir = 'left' | 'right' | 'slight-left' | 'slight-right' | 'straight' | 'uturn' | 'roundabout' | 'arrive';

export interface Turn {
  text: string;
  dir: TurnDir;
  /** Index into `line` where the maneuver happens. */
  index: number;
}

/** One driving leg, the same shape whatever router produced it. */
export interface DriveRoute {
  line: LatLng[];
  turns: Turn[];
  minutes: number;
}

// ---------------------------------------------------------------- OSRM

interface OsrmStep {
  name?: string;
  maneuver: { type: string; modifier?: string; exit?: number; location: [number, number] };
}

const OSRM_DIR: Record<string, TurnDir> = {
  left: 'left', 'sharp left': 'left', right: 'right', 'sharp right': 'right',
  'slight left': 'slight-left', 'slight right': 'slight-right', straight: 'straight', uturn: 'uturn',
};

function osrmText(s: OsrmStep, dir: TurnDir): string {
  const road = s.name || 'the road';
  const { type, modifier, exit } = s.maneuver;
  if (type === 'arrive') return 'Arrive at stop';
  if (type === 'depart') return `Head out on ${road}`;
  if (dir === 'roundabout') return `Roundabout${exit ? `, exit ${exit}` : ''} onto ${road}`;
  if (dir === 'uturn') return `U-turn onto ${road}`;
  if (dir === 'straight') return `Continue on ${road}`;
  return `${modifier![0]!.toUpperCase()}${modifier!.slice(1)} onto ${road}`;
}

export function parseOsrm(body: unknown): DriveRoute | null {
  const r = (body as { routes?: { duration: number; geometry: { coordinates: [number, number][] }; legs: { steps: OsrmStep[] }[] }[] }).routes?.[0];
  if (!r) return null;
  const line = r.geometry.coordinates.map(([longitude, latitude]) => ({ latitude, longitude }));
  let from = 0;
  const turns = r.legs.flatMap((l) => l.steps).map((s) => {
    const { type, modifier, location } = s.maneuver;
    const dir: TurnDir = type === 'arrive' ? 'arrive' : /roundabout|rotary/.test(type) ? 'roundabout' : OSRM_DIR[modifier ?? 'straight'] ?? 'straight';
    from = nearestIndex(line, { latitude: location[1], longitude: location[0] }, from); // maneuvers come in route order
    return { text: osrmText(s, dir), dir, index: from };
  });
  return { line, turns, minutes: r.duration / 60 };
}

// ---------------------------------------------------------------- Valhalla

/** Valhalla's 6-digit Google polyline encoding. */
export function decodePolyline6(s: string): LatLng[] {
  const out: LatLng[] = [];
  let i = 0, lat = 0, lng = 0;
  const next = () => {
    let shift = 0, result = 0, b: number;
    do {
      b = s.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < s.length) {
    lat += next();
    lng += next();
    out.push({ latitude: lat / 1e6, longitude: lng / 1e6 });
  }
  return out;
}

// https://valhalla.github.io/valhalla/api/turn-by-turn/api-reference/ maneuver types
const VALHALLA_DIR: Record<number, TurnDir> = {
  4: 'arrive', 5: 'arrive', 6: 'arrive', 9: 'slight-right', 10: 'right', 11: 'right', 12: 'uturn', 13: 'uturn', 14: 'left', 15: 'left',
  16: 'slight-left', 18: 'slight-right', 19: 'slight-left', 20: 'slight-right', 21: 'slight-left', 23: 'slight-right', 24: 'slight-left',
  26: 'roundabout', 27: 'roundabout',
};

export function parseValhalla(body: unknown): DriveRoute | null {
  const trip = (body as { trip?: { summary: { time: number }; legs: { shape: string; maneuvers: { type: number; instruction: string; begin_shape_index: number }[] }[] } }).trip;
  const leg = trip?.legs[0];
  if (!trip || !leg) return null;
  return {
    line: decodePolyline6(leg.shape),
    turns: leg.maneuvers.map((m) => ({ text: m.instruction.replace(/\.$/, ''), dir: VALHALLA_DIR[m.type] ?? 'straight', index: m.begin_shape_index })),
    minutes: trip.summary.time / 60,
  };
}

// ---------------------------------------------------------------- providers

export type ProviderId = 'osrm' | 'valhalla';

/** Swap or add a router here; the Drive screen only sees DriveRoute. */
export const PROVIDERS: Record<ProviderId, { label: string; color: string; get: (a: LatLng, b: LatLng, fetcher?: Fetcher) => Promise<DriveRoute | null> }> = {
  osrm: {
    label: 'OSRM',
    color: '#0A84FF',
    get: async (a, b, fetcher = fetch) => {
      // shortcut: public OSRM demo server (no SLA, ~1 req/s); self-host or move to MapKit when it matters.
      const url = `https://router.project-osrm.org/route/v1/driving/${a.longitude},${a.latitude};${b.longitude},${b.latitude}?overview=full&geometries=geojson&steps=true`;
      const res = await fetcher(url, { headers: { 'User-Agent': 'RouteCompanion/0.1' } });
      return res.ok ? parseOsrm(await res.json()) : null;
    },
  },
  valhalla: {
    label: 'Valhalla',
    color: '#BF5AF2',
    get: async (a, b, fetcher = fetch) => {
      // shortcut: FOSSGIS public Valhalla (no SLA); same upgrade path as OSRM.
      const q = { locations: [{ lat: a.latitude, lon: a.longitude }, { lat: b.latitude, lon: b.longitude }], costing: 'auto', units: 'kilometers' };
      const res = await fetcher(`https://valhalla1.openstreetmap.de/route?json=${encodeURIComponent(JSON.stringify(q))}`, { headers: { 'User-Agent': 'RouteCompanion/0.1' } });
      return res.ok ? parseValhalla(await res.json()) : null;
    },
  },
};

// ---------------------------------------------------------------- progress along a route

/** Metres from p to segment ab (flat-earth approximation, fine at city scale). */
function segmentMeters(p: LatLng, a: LatLng, b: LatLng): number {
  const k = Math.cos((p.latitude * Math.PI) / 180);
  const ax = (a.longitude - p.longitude) * k, ay = a.latitude - p.latitude;
  const bx = (b.longitude - p.longitude) * k, by = b.latitude - p.latitude;
  const dx = bx - ax, dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy) * 111_320;
}

function nearestIndex(line: LatLng[], p: LatLng, from = 0): number {
  let best = from;
  for (let i = from; i < line.length; i++) if (haversineKm(p, line[i]!) < haversineKm(p, line[best]!)) best = i;
  return best;
}

export interface Progress {
  turn: Turn | null;
  /** Metres to that turn. */
  meters: number;
  minutesLeft: number;
  offRoute: boolean;
}

const OFF_ROUTE_M = 60;

/** Where the driver is on `route`: next maneuver, distance to it, and whether they left the line. */
export function routeProgress(route: DriveRoute, pos: LatLng): Progress {
  const { line } = route;
  let seg = 0, segD = Infinity;
  for (let i = 0; i + 1 < line.length; i++) {
    const d = segmentMeters(pos, line[i]!, line[i + 1]!);
    if (d < segD) [seg, segD] = [i, d];
  }
  const turn = route.turns.find((t) => t.index > seg) ?? null;
  const metersBetween = (from: number, to: number) => {
    let m = 0;
    for (let i = from; i < to; i++) m += haversineKm(line[i]!, line[i + 1]!) * 1000;
    return m;
  };
  const toNext = line.length > 1 ? haversineKm(pos, line[seg + 1]!) * 1000 : 0;
  const total = metersBetween(0, line.length - 1) || 1;
  const left = toNext + metersBetween(seg + 1, line.length - 1);
  return {
    turn,
    meters: turn ? toNext + metersBetween(seg + 1, turn.index) : left,
    minutesLeft: route.minutes * Math.min(1, left / total),
    offRoute: line.length > 1 && segD > OFF_ROUTE_M,
  };
}
