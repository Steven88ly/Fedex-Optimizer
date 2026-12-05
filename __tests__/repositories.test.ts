/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite';
import { createStop } from '../src/types/models';
import { normalizeAddress } from '../src/services/forgeOcrParser';

// expo-sqlite stand-in: the real SQL runs on Node's built-in SQLite.
let mockDb = new DatabaseSync(':memory:');
jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: async () => ({
    execAsync: async (sql: string) => mockDb.exec(sql),
    getAllAsync: async (sql: string, ...a: any[]) => mockDb.prepare(sql).all(...a),
    getFirstAsync: async (sql: string, ...a: any[]) => mockDb.prepare(sql).get(...a) ?? null,
    runAsync: async (sql: string, ...a: any[]) => ({ changes: Number(mockDb.prepare(sql).run(...a).changes) }),
    withTransactionAsync: async (fn: () => Promise<void>) => {
      mockDb.exec('BEGIN');
      try { await fn(); mockDb.exec('COMMIT'); } catch (e) { mockDb.exec('ROLLBACK'); throw e; }
    },
  }),
}));

// getDb caches its connection per module instance: load a fresh copy per test.
const load = (): typeof import('../src/db/repositories') => {
  let m: any;
  jest.isolateModules(() => (m = require('../src/db/repositories')));
  return m;
};
const notes = () => mockDb.prepare('SELECT normalized_address AS a, note_text AS t FROM stop_intel ORDER BY a').all();

beforeEach(() => (mockDb = new DatabaseSync(':memory:')));

it('clearing one suite\'s note keeps the other suite\'s note at the same coordinates', async () => {
  const repo = load();
  const at = { latitude: 45.4905, longitude: -73.712 };
  const a = createStop('s', { rawAddress: '1234 Rue X #200', normalizedAddress: normalizeAddress('1234 Rue X #200'), ...at });
  const b = createStop('s', { rawAddress: '1234 Rue X #300', normalizedAddress: normalizeAddress('1234 Rue X #300'), ...at });
  await repo.saveIntel(a, 'Reception 2nd floor');
  await repo.saveIntel(b, 'Buzzer 4021');
  const shown = await repo.findIntelForStops([a, b]);
  await repo.saveIntel(a, '', shown[a.id]);
  expect(notes()).toEqual([{ a: b.normalizedAddress, t: 'Buzzer 4021' }]);
});

it('clearing a coordinate-matched banner removes the note it showed', async () => {
  const repo = load();
  const at = { latitude: 45.4905, longitude: -73.712 };
  const a = createStop('s', { rawAddress: '1234 Rue X', normalizedAddress: '1234 rue x', ...at });
  const b = createStop('s', { rawAddress: '1234 Rue X, Dorval', normalizedAddress: '1234 rue x dorval', ...at });
  await repo.saveIntel(a, 'Dock at rear');
  const shown = await repo.findIntelForStops([b]);
  expect(shown[b.id]?.noteText).toBe('Dock at rear');
  await repo.saveIntel(b, '', shown[b.id]);
  expect(notes()).toEqual([]);
});

it('re-keying migration merges colliding drop notes instead of dropping one', async () => {
  await load().findIntelForStops([]); // runs all migrations
  const oldKey = '1234 ch de la cote de liesse'; // pre-v2 key kept the French articles
  const newKey = normalizeAddress(oldKey);
  expect(newKey).not.toBe(oldKey);
  const ins = mockDb.prepare("INSERT INTO stop_intel (id, normalized_address, note_text, updated_at) VALUES (?, ?, ?, '')");
  ins.run('1', newKey, 'Buzzer 5');
  ins.run('2', oldKey, 'Dock A');
  mockDb.exec('PRAGMA user_version = 1');
  await load().findIntelForStops([]); // re-runs v2 + v3
  expect(notes()).toEqual([{ a: newKey, t: 'Buzzer 5 • Dock A' }]);
});

it('business hours cache round-trips entries, including "no business found"', async () => {
  const repo = load();
  expect(await repo.getBusinessHours('1234 boul hymus')).toBeNull();
  await repo.putBusinessHours('1234 boul hymus', { name: 'A; B', openingHours: 'Mo-Fr 08:00-17:00\n', fetchedAt: '2026-12-01T00:00:00Z' });
  await repo.putBusinessHours('55 ave avro', { name: null, openingHours: null, fetchedAt: '2026-12-01T00:00:00Z' });
  await repo.putBusinessHours('55 ave avro', { name: null, openingHours: null, fetchedAt: '2026-12-02T00:00:00Z' });
  expect(await repo.getBusinessHours('1234 boul hymus')).toEqual({ name: 'A; B', openingHours: 'Mo-Fr 08:00-17:00\n', fetchedAt: '2026-12-01T00:00:00Z' });
  expect(await repo.getBusinessHours('55 ave avro')).toEqual({ name: null, openingHours: null, fetchedAt: '2026-12-02T00:00:00Z' });
});
