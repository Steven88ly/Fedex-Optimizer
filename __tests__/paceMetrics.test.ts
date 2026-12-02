import { paceMetrics } from '../src/services/paceMetrics';

const t0 = Date.parse('2026-12-02T10:00:00Z');
const iso = (min: number) => new Date(t0 + min * 60_000).toISOString();

it('needs two deliveries before projecting', () => {
  expect(paceMetrics([iso(0), null], 10, t0 + 3_600_000)).toEqual({ stopsPerHour: null, estimatedFinish: null });
});
it('computes SPH from the first delivery and projects finish', () => {
  // 13 stops done in the hour after the first → 12 SPH; 12 left → 1 more hour.
  const done = Array.from({ length: 13 }, (_, i) => iso(i * 5));
  const now = t0 + 3_600_000;
  const m = paceMetrics(done, 25, now);
  expect(m.stopsPerHour).toBeCloseTo(12);
  expect(m.estimatedFinish).toBe(now + 3_600_000);
});
