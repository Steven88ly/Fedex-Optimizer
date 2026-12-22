import { mergeScanned } from '../src/services/captureMerge';
import { parseManifestText } from '../src/services/forgeOcrParser';
import { createStop, RouteStop } from '../src/types/models';

const scan = (text: string) => parseManifestText(text);

describe('mergeScanned', () => {
  it('adds deliveries and merges rescans as before', () => {
    const first = mergeScanned([], scan('1234 Boul Hymus, Pointe-Claire x 2\n55 Ave Avro'), 'delivery', 's');
    expect(first.added).toBe(2);
    expect(first.stops.map((s) => [s.kind, s.commitTimeMinutes, s.packageCount])).toEqual([['delivery', 1200, 2], ['delivery', 1200, 1]]);
    expect(first.stops[0]).not.toHaveProperty('times');

    const routed = first.stops.map((s, i) => ({ ...s, sequenceNumber: i + 1, latitude: 45.5, longitude: -73.8 }));
    const again = mergeScanned(routed, scan('1234 Boul Hymus, Pointe-Claire 10:30 x 1\n55 Ave Avro, Pointe-Claire'), 'delivery', 's');
    expect(again.added).toBe(0);
    // Earliest commit, most packages; the tightened deadline resets the order.
    expect(again.stops[0]).toMatchObject({ commitTimeMinutes: 630, packageCount: 2, sequenceNumber: 0, latitude: 45.5 });
    // The city was cut off the stored frame: the full address is adopted and re-geocoded.
    expect(again.stops[1]).toMatchObject({ rawAddress: '55 Ave Avro, Pointe-Claire', latitude: null, sequenceNumber: 0 });
  });

  it('a pickup at a delivery address is added, the delivery untouched', () => {
    const { stops } = mergeScanned([], scan('1234 Boul Hymus x 3'), 'delivery', 's');
    const after = mergeScanned(stops, scan('13:00 - 16:00\n1234 Boul Hymus'), 'pickup', 's');
    expect(after.added).toBe(1);
    expect(after.stops[0]).toEqual(stops[0]);
    expect(after.stops[1]).toMatchObject({ kind: 'pickup', windowStartMinutes: 780, commitTimeMinutes: 960, packageCount: 1 });
  });

  it('a delivery at a pickup address is added too', () => {
    const { stops } = mergeScanned([], scan('13:00 - 16:00\n1234 Boul Hymus'), 'pickup', 's');
    expect(mergeScanned(stops, scan('1234 Boul Hymus'), 'delivery', 's').stops.map((s) => s.kind)).toEqual(['pickup', 'delivery']);
  });

  it('a new pickup gets its window', () => {
    const { stops } = mergeScanned([], scan('13h00 à 16h00\n55 Ave Avro\n16:00\n1234 Boul Hymus\n77 Rue Dorval'), 'pickup', 's');
    expect(stops.map((s) => [s.windowStartMinutes, s.commitTimeMinutes])).toEqual([[780, 960], [null, 960], [null, 1200]]);
  });

  it('a one-time pickup rescan keeps the full window', () => {
    const { stops } = mergeScanned([], scan('13:00 - 16:00\n55 Ave Avro'), 'pickup', 's');
    const routed = stops.map((s) => ({ ...s, sequenceNumber: 4 }));
    const again = mergeScanned(routed, scan('13:00\n55 Ave Avro'), 'pickup', 's');
    expect(again.added).toBe(0);
    expect(again.stops).toEqual(routed);
  });

  it('a full-window rescan fixes an incomplete pickup and resets the route order', () => {
    const { stops } = mergeScanned([], scan('16:00\n55 Ave Avro'), 'pickup', 's');
    const routed = stops.map((s) => ({ ...s, sequenceNumber: 4 }));
    const again = mergeScanned(routed, scan('13:00-16:00\n55 Ave Avro'), 'pickup', 's');
    expect(again.stops[0]).toMatchObject({ id: routed[0]!.id, windowStartMinutes: 780, commitTimeMinutes: 960, sequenceNumber: 0 });
  });

  it('keeps a window the driver set by hand when a rescan has none', () => {
    const set: RouteStop = createStop('s', { rawAddress: '55 Ave Avro', normalizedAddress: '55 ave avro', kind: 'pickup', windowStartMinutes: 600, commitTimeMinutes: 720 });
    expect(mergeScanned([set], scan('55 Ave Avro'), 'pickup', 's').stops).toEqual([set]);
  });
});
