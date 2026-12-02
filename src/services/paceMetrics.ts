export interface PaceMetrics {
  stopsPerHour: number | null;
  /** Projected finish as epoch ms; null until pace is measurable. */
  estimatedFinish: number | null;
}

/** SPH measured from the first completed stop; needs ≥2 deliveries spanning >0 time. */
export function paceMetrics(deliveredAt: (string | null)[], totalStops: number, now = Date.now()): PaceMetrics {
  const times = deliveredAt.filter((t): t is string => !!t).map(Date.parse).filter(Number.isFinite);
  if (times.length < 2) return { stopsPerHour: null, estimatedFinish: null };
  const hours = (now - Math.min(...times)) / 3_600_000;
  if (hours <= 0) return { stopsPerHour: null, estimatedFinish: null };
  const sph = (times.length - 1) / hours;
  const remaining = Math.max(0, totalStops - times.length);
  return { stopsPerHour: sph, estimatedFinish: now + (remaining / sph) * 3_600_000 };
}
