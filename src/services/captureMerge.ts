import { createStop, RouteStop, StopKind } from '../types/models';
import { fillsCutCity, isSameStop, ParsedStop, parseRow, pickupWindow } from './forgeOcrParser';

/** Address key of a stored stop, as the parser would read it. */
const keyOf = (s: RouteStop) => parseRow(s.rawAddress) ?? { normalizedAddress: s.normalizedAddress, civicNumber: '', unit: null };

/** A parsed stop as stop fields: `times` is the card's raw reading, not a stop field. */
const fieldsOf = ({ times: _times, ...rest }: ParsedStop) => rest;

/**
 * Adds scanned stops of one kind (the Scan tab's Deliveries | Pickups switch) to the captured list.
 * A rescan only ever matches a stop of the same kind: a pickup at a delivery's address is a separate stop.
 * Deliveries: earliest commit and most packages kept; a full address replaces one whose city was cut off.
 * Pickups: a rescan takes the new window only when the card had both times (a one-time rescan never shrinks a full
 * window or one the driver set). Any change to a deadline resets the routed order.
 */
export function mergeScanned(existing: RouteStop[], parsed: ParsedStop[], kind: StopKind, sessionId: string): { stops: RouteStop[]; added: number } {
  const next = [...existing];
  // Parsed once: re-parsing per comparison froze big pastes. null = another kind, never matched.
  const keys: (ReturnType<typeof keyOf> | null)[] = next.map((s) => (s.kind === kind ? keyOf(s) : null));
  let added = 0;
  for (const p of parsed) {
    const idx = keys.findIndex((k) => k !== null && isSameStop(k, p));
    if (idx === -1) {
      next.push(createStop(sessionId, { ...fieldsOf(p), kind, ...(kind === 'pickup' ? pickupWindow(p) : {}) }));
      keys.push(p);
      added++;
      continue;
    }
    const e = next[idx]!;
    const cityFilled = fillsCutCity(keys[idx]!, p);
    if (cityFilled) keys[idx] = p;
    // City was cut off the stored frame: take the full address (and re-geocode it, like an edit does).
    const address = cityFilled
      ? { rawAddress: p.rawAddress, normalizedAddress: p.normalizedAddress, latitude: null, longitude: null, geocodeFailed: false, sequenceNumber: 0 }
      : {};
    const packageCount = Math.max(e.packageCount, p.packageCount);
    if (kind === 'pickup') {
      const w = pickupWindow(p);
      const full = w.windowStartMinutes !== null;
      const changed = full && (w.windowStartMinutes !== e.windowStartMinutes || w.commitTimeMinutes !== e.commitTimeMinutes);
      next[idx] = { ...e, ...address, packageCount, ...(changed ? { ...w, sequenceNumber: 0 } : {}) };
      continue;
    }
    const commitTimeMinutes = Math.min(e.commitTimeMinutes, p.commitTimeMinutes);
    next[idx] = {
      ...e,
      ...address,
      commitTimeMinutes,
      packageCount,
      // A rescan that tightens the deadline (missed time → 10:30) invalidates the routed order.
      ...(commitTimeMinutes !== e.commitTimeMinutes ? { sequenceNumber: 0 } : {}),
    };
  }
  return { stops: next, added };
}
