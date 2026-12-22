import * as SQLite from 'expo-sqlite';
import { normalizeAddress } from '../services/forgeOcrParser';

/** Re-keys rows after a normalizeAddress change so cached coords and drop notes still match (old keys re-normalize to new ones). */
async function rekeyAddresses(db: SQLite.SQLiteDatabase): Promise<void> {
  for (const table of ['geocode_cache', 'stop_intel', 'route_stop']) {
    const rows = await db.getAllAsync<{ k: string }>(`SELECT DISTINCT normalized_address AS k FROM ${table}`);
    for (const { k } of rows) {
      const nk = normalizeAddress(k);
      if (nk === k) continue;
      // Unique tables: if the new key already exists keep that row and drop the old one.
      await db.runAsync(`UPDATE OR IGNORE ${table} SET normalized_address = ? WHERE normalized_address = ?`, nk, k);
      // A drop note is user data: on collision append the old note to the kept one instead of losing it.
      if (table === 'stop_intel')
        await db.runAsync(
          `UPDATE stop_intel SET note_text = note_text || ' • ' || (SELECT note_text FROM stop_intel WHERE normalized_address = ?1)
           WHERE normalized_address = ?2 AND note_text <> (SELECT note_text FROM stop_intel WHERE normalized_address = ?1)`,
          k,
          nk,
        );
      await db.runAsync(`DELETE FROM ${table} WHERE normalized_address = ?`, k);
    }
  }
}

/** Adds the pickup columns; skips any already there, so the step is safe to run twice like the others. */
async function addPickupColumns(db: SQLite.SQLiteDatabase): Promise<void> {
  const have = new Set((await db.getAllAsync<{ name: string }>('PRAGMA table_info(route_stop)')).map((c) => c.name));
  if (!have.has('kind')) await db.execAsync("ALTER TABLE route_stop ADD COLUMN kind TEXT NOT NULL DEFAULT 'delivery'");
  if (!have.has('window_start_minutes')) await db.execAsync('ALTER TABLE route_stop ADD COLUMN window_start_minutes INTEGER');
}

const MIGRATIONS: (string | ((db: SQLite.SQLiteDatabase) => Promise<void>))[] = [
  `CREATE TABLE IF NOT EXISTS route_session (
     id TEXT PRIMARY KEY NOT NULL,
     created_at TEXT NOT NULL,
     station_name TEXT NOT NULL DEFAULT 'Dorval (YUL)',
     is_completed INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE IF NOT EXISTS route_stop (
     id TEXT PRIMARY KEY NOT NULL,
     session_id TEXT NOT NULL REFERENCES route_session(id) ON DELETE CASCADE,
     sequence_number INTEGER NOT NULL,
     raw_address TEXT NOT NULL,
     normalized_address TEXT NOT NULL,
     latitude REAL,
     longitude REAL,
     commit_time_minutes INTEGER NOT NULL,
     package_count INTEGER NOT NULL DEFAULT 1,
     shelf_zone TEXT NOT NULL,
     is_oversized INTEGER NOT NULL DEFAULT 0,
     is_delivered INTEGER NOT NULL DEFAULT 0,
     delivered_at TEXT,
     geocode_failed INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX IF NOT EXISTS idx_stop_session ON route_stop(session_id, sequence_number);
   CREATE TABLE IF NOT EXISTS stop_intel (
     id TEXT PRIMARY KEY NOT NULL,
     normalized_address TEXT NOT NULL,
     coordinate_hash TEXT NOT NULL DEFAULT '',
     note_text TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE UNIQUE INDEX IF NOT EXISTS idx_intel_addr ON stop_intel(normalized_address);
   CREATE INDEX IF NOT EXISTS idx_intel_hash ON stop_intel(coordinate_hash);
   CREATE TABLE IF NOT EXISTS geocode_cache (
     normalized_address TEXT PRIMARY KEY NOT NULL,
     latitude REAL NOT NULL,
     longitude REAL NOT NULL,
     resolved_at TEXT NOT NULL
   );`,
  // v2: French articles dropped from normalized addresses.
  rekeyAddresses,
  // v3: trailing province/country ("qc", "quebec", "canada") dropped.
  rekeyAddresses,
  // v4: business closing times from OpenStreetMap; name NULL = no business at that address.
  `CREATE TABLE IF NOT EXISTS business_hours (
     normalized_address TEXT PRIMARY KEY NOT NULL,
     name TEXT,
     opening_hours TEXT,
     fetched_at TEXT NOT NULL
   );`,
  // v5: pickups. A pickup's window close lives in commit_time_minutes; NULL open = window still to be set.
  addPickupColumns,
];

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

/** Opens the DB once and applies pending migrations (tracked with PRAGMA user_version). */
export function getDb(): Promise<SQLite.SQLiteDatabase> {
  dbPromise ??= (async () => {
    const db = await SQLite.openDatabaseAsync('fedex_companion.db');
    await db.execAsync('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
    for (let v = row?.user_version ?? 0; v < MIGRATIONS.length; v++) {
      await db.withTransactionAsync(async () => {
        const m = MIGRATIONS[v]!;
        await (typeof m === 'string' ? db.execAsync(m) : m(db));
        await db.execAsync(`PRAGMA user_version = ${v + 1}`);
      });
    }
    return db;
  })().catch((e) => {
    dbPromise = null; // allow retry after a failed open
    throw e;
  });
  return dbPromise;
}
