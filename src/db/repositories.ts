import { getDb } from './database';
import { coordinateHash, newId, RouteSession, RouteStop, ShelfZone, StopIntel, StopKind } from '../types/models';
import type { LatLng } from '../services/commitRouteOptimizer';
import type { BusinessEntry } from '../services/openingHours';

interface StopRow {
  id: string;
  session_id: string;
  sequence_number: number;
  raw_address: string;
  normalized_address: string;
  latitude: number | null;
  longitude: number | null;
  commit_time_minutes: number;
  package_count: number;
  shelf_zone: string;
  is_oversized: number;
  is_delivered: number;
  delivered_at: string | null;
  geocode_failed: number;
  kind: string;
  window_start_minutes: number | null;
}

const toStop = (r: StopRow): RouteStop => ({
  id: r.id,
  kind: r.kind === 'pickup' ? 'pickup' : ('delivery' as StopKind),
  sessionId: r.session_id,
  sequenceNumber: r.sequence_number,
  rawAddress: r.raw_address,
  normalizedAddress: r.normalized_address,
  latitude: r.latitude,
  longitude: r.longitude,
  commitTimeMinutes: r.commit_time_minutes,
  windowStartMinutes: r.window_start_minutes,
  packageCount: r.package_count,
  shelfZone: r.shelf_zone as ShelfZone,
  isOversized: !!r.is_oversized,
  isDelivered: !!r.is_delivered,
  deliveredAt: r.delivered_at,
  geocodeFailed: !!r.geocode_failed,
});

// ---------------------------------------------------------------- sessions

export async function getActiveSession(): Promise<RouteSession> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ id: string; created_at: string; station_name: string; is_completed: number }>(
    'SELECT * FROM route_session WHERE is_completed = 0 ORDER BY created_at DESC LIMIT 1',
  );
  if (row) return { id: row.id, createdAt: row.created_at, stationName: row.station_name, isCompleted: false };
  return startNewSession();
}

/** Closes the current shift; its stops stay on disk, intel persists across sessions. */
export async function startNewSession(): Promise<RouteSession> {
  const db = await getDb();
  const s: RouteSession = { id: newId(), createdAt: new Date().toISOString(), stationName: 'Dorval (YUL)', isCompleted: false };
  await db.withTransactionAsync(async () => {
    await db.runAsync('UPDATE route_session SET is_completed = 1 WHERE is_completed = 0');
    await db.runAsync('INSERT INTO route_session (id, created_at, station_name, is_completed) VALUES (?, ?, ?, 0)', s.id, s.createdAt, s.stationName);
  });
  return s;
}

// ---------------------------------------------------------------- stops

export async function listStops(sessionId: string): Promise<RouteStop[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<StopRow>('SELECT * FROM route_stop WHERE session_id = ? ORDER BY sequence_number, rowid', sessionId);
  return rows.map(toStop);
}

async function upsert(db: Awaited<ReturnType<typeof getDb>>, s: RouteStop): Promise<void> {
  await db.runAsync(
    `INSERT OR REPLACE INTO route_stop (id, session_id, sequence_number, raw_address, normalized_address, latitude, longitude,
       commit_time_minutes, package_count, shelf_zone, is_oversized, is_delivered, delivered_at, geocode_failed,
       kind, window_start_minutes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    s.id, s.sessionId, s.sequenceNumber, s.rawAddress, s.normalizedAddress, s.latitude, s.longitude,
    s.commitTimeMinutes, s.packageCount, s.shelfZone, s.isOversized ? 1 : 0, s.isDelivered ? 1 : 0, s.deliveredAt, s.geocodeFailed ? 1 : 0,
    s.kind, s.windowStartMinutes,
  );
}

export async function saveStop(stop: RouteStop): Promise<void> {
  await upsert(await getDb(), stop);
}

/** Replaces the whole stop list of a session atomically (used after optimize / consolidation). */
export async function replaceStops(sessionId: string, stops: RouteStop[]): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync('DELETE FROM route_stop WHERE session_id = ?', sessionId);
    for (const s of stops) await upsert(db, s);
  });
}

// ---------------------------------------------------------------- stop intel

interface IntelRow {
  id: string;
  normalized_address: string;
  coordinate_hash: string;
  note_text: string;
  updated_at: string;
}

const toIntel = (r: IntelRow): StopIntel => ({
  id: r.id,
  normalizedAddress: r.normalized_address,
  coordinateHash: r.coordinate_hash,
  noteText: r.note_text,
  updatedAt: r.updated_at,
});

/** Notes for a set of stops, matched by normalized address first, then by rounded coordinates. */
export async function findIntelForStops(stops: RouteStop[]): Promise<Record<string, StopIntel>> {
  const db = await getDb();
  const rows = (await db.getAllAsync<IntelRow>('SELECT * FROM stop_intel')).map(toIntel);
  const byAddr = new Map(rows.map((r) => [r.normalizedAddress, r]));
  const byHash = new Map(rows.filter((r) => r.coordinateHash).map((r) => [r.coordinateHash, r]));
  const out: Record<string, StopIntel> = {};
  for (const s of stops) {
    const hash = coordinateHash(s.latitude, s.longitude);
    const hit = byAddr.get(s.normalizedAddress) ?? (hash ? byHash.get(hash) : undefined);
    if (hit) out[s.id] = hit;
  }
  return out;
}

/** One note per address; saving again overwrites. Empty text deletes `shown`, the note the stop displayed. */
export async function saveIntel(stop: RouteStop, noteText: string, shown?: StopIntel): Promise<void> {
  const db = await getDb();
  const text = noteText.trim();
  if (!text) {
    // By id: a coordinate match must not also take the own note of another suite at the same point.
    if (shown) await db.runAsync('DELETE FROM stop_intel WHERE id = ?', shown.id);
    return;
  }
  await db.runAsync(
    `INSERT INTO stop_intel (id, normalized_address, coordinate_hash, note_text, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(normalized_address) DO UPDATE SET note_text = excluded.note_text,
       coordinate_hash = excluded.coordinate_hash, updated_at = excluded.updated_at`,
    newId(), stop.normalizedAddress, coordinateHash(stop.latitude, stop.longitude) ?? '', text, new Date().toISOString(),
  );
}

// ---------------------------------------------------------------- geocode cache

export async function getCachedCoords(normalizedAddress: string): Promise<LatLng | null> {
  const row = await (await getDb()).getFirstAsync<{ latitude: number; longitude: number }>(
    'SELECT latitude, longitude FROM geocode_cache WHERE normalized_address = ?',
    normalizedAddress,
  );
  return row ? { latitude: row.latitude, longitude: row.longitude } : null;
}

export async function putCachedCoords(normalizedAddress: string, c: LatLng): Promise<void> {
  await (await getDb()).runAsync(
    'INSERT OR REPLACE INTO geocode_cache (normalized_address, latitude, longitude, resolved_at) VALUES (?, ?, ?, ?)',
    normalizedAddress, c.latitude, c.longitude, new Date().toISOString(),
  );
}

// ---------------------------------------------------------------- business hours cache

export async function getBusinessHours(normalizedAddress: string): Promise<BusinessEntry | null> {
  const row = await (await getDb()).getFirstAsync<{ name: string | null; opening_hours: string | null; fetched_at: string }>(
    'SELECT name, opening_hours, fetched_at FROM business_hours WHERE normalized_address = ?',
    normalizedAddress,
  );
  return row ? { name: row.name, openingHours: row.opening_hours, fetchedAt: row.fetched_at } : null;
}

export async function putBusinessHours(normalizedAddress: string, e: BusinessEntry): Promise<void> {
  await (await getDb()).runAsync(
    'INSERT OR REPLACE INTO business_hours (normalized_address, name, opening_hours, fetched_at) VALUES (?, ?, ?, ?)',
    normalizedAddress, e.name, e.openingHours, e.fetchedAt,
  );
}
