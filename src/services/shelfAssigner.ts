import { RouteStop, ShelfZone } from '../types/models';
import { normalizeAddress } from './forgeOcrParser';

export const SEQUENTIAL_ZONES: readonly ShelfZone[] = [
  'Front-Left Shelf',
  'Front-Right Shelf',
  'Mid-Left Shelf',
  'Mid-Right Shelf',
  'Rear-Left Shelf',
];
export const ALL_ZONES: readonly ShelfZone[] = [...SEQUENTIAL_ZONES, 'Rear-Floor'];

/**
 * Assigns zones by route order: non-oversized deliveries are split into 5 even ~20% bands;
 * oversized deliveries always go to Rear-Floor and don't consume a shelf band. Pickups load nothing,
 * so they take no band and keep the zone they have.
 */
export function assignShelves(stops: RouteStop[]): RouteStop[] {
  const sorted = [...stops].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
  const n = sorted.filter((s) => !s.isOversized && s.kind !== 'pickup').length;
  let i = 0;
  return sorted.map((s) =>
    s.kind === 'pickup'
      ? s
      : { ...s, shelfZone: s.isOversized ? 'Rear-Floor' : SEQUENTIAL_ZONES[Math.floor((i++ * SEQUENTIAL_ZONES.length) / n)]! },
  );
}

/**
 * After an edit, delete or oversized flip: a fully routed list is renumbered 1..n in route order and its
 * shelf bands rebalanced; an unrouted list (any sequenceNumber 0) is returned unchanged.
 */
export function relayout(stops: RouteStop[]): RouteStop[] {
  if (!stops.length || stops.some((s) => s.sequenceNumber <= 0)) return stops;
  return assignShelves(stops).map((s, i) => ({ ...s, sequenceNumber: i + 1 }));
}

/** Load checklist search: matches stop number, raw address or normalized address (accent/abbrev-insensitive). */
export function filterChecklist(stops: RouteStop[], query: string): RouteStop[] {
  const q = query.trim();
  if (!q) return stops;
  if (/^#?\d+$/.test(q)) {
    const n = Number(q.replace('#', ''));
    return stops.filter((s) => s.sequenceNumber === n || s.rawAddress.includes(q));
  }
  const nq = normalizeAddress(q);
  const lq = q.toLowerCase();
  return stops.filter((s) => s.normalizedAddress.includes(nq) || s.rawAddress.toLowerCase().includes(lq) || s.shelfZone.toLowerCase().includes(lq));
}
