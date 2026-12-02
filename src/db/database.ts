import * as SQLite from 'expo-sqlite';

const MIGRATIONS: string[] = [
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
        await db.execAsync(MIGRATIONS[v]!);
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
