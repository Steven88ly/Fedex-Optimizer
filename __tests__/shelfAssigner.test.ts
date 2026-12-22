import { ALL_ZONES, assignShelves, filterChecklist, relayout } from '../src/services/shelfAssigner';
import { optimizeRoute } from '../src/services/commitRouteOptimizer';
import { buildSampleDorvalManifest } from '../src/data/sampleDorvalManifest';
import { createStop, RouteStop } from '../src/types/models';

const seq = (n: number, oversized: number[] = []): RouteStop[] =>
  Array.from({ length: n }, (_, i) =>
    createStop('s', { rawAddress: `${i + 1} Rue X`, normalizedAddress: `${i + 1} rue x`, sequenceNumber: i + 1, isOversized: oversized.includes(i + 1) }),
  );

describe('assignShelves', () => {
  it('splits 25 stops evenly into 5 shelves of 5 in route order', () => {
    const zones = assignShelves(seq(25)).map((s) => s.shelfZone);
    for (let z = 0; z < 5; z++) expect(zones.slice(z * 5, z * 5 + 5).every((x) => x === ALL_ZONES[z])).toBe(true);
  });
  it('sends oversized stops to Rear-Floor without consuming a shelf slot', () => {
    const out = assignShelves(seq(11, [3, 7]));
    expect(out.filter((s) => s.shelfZone === 'Rear-Floor').map((s) => s.sequenceNumber)).toEqual([3, 7]);
    // First non-oversized always Front-Left, last always Rear-Left.
    const regular = out.filter((s) => !s.isOversized);
    expect(regular[0]!.shelfZone).toBe('Front-Left Shelf');
    expect(regular[regular.length - 1]!.shelfZone).toBe('Rear-Left Shelf');
  });
  it('uses all 6 zones for the routed sample manifest', () => {
    const { stops } = optimizeRoute(buildSampleDorvalManifest('s'));
    expect(new Set(assignShelves(stops).map((s) => s.shelfZone))).toEqual(new Set(ALL_ZONES));
  });
  it('pickups take no shelf band', () => {
    // 13 stops in route order, pickups at 2, 7 and 11: the 10 deliveries split 2 per shelf, pickups untouched.
    const stops = seq(13).map((s) =>
      [2, 7, 11].includes(s.sequenceNumber) ? { ...s, kind: 'pickup' as const, windowStartMinutes: 780, shelfZone: 'Rear-Floor' as const } : s,
    );
    const out = assignShelves(stops);
    expect(out.filter((s) => s.kind === 'pickup').map((s) => s.shelfZone)).toEqual(['Rear-Floor', 'Rear-Floor', 'Rear-Floor']);
    const zones = out.filter((s) => s.kind === 'delivery').map((s) => s.shelfZone);
    expect(zones).toEqual(ALL_ZONES.slice(0, 5).flatMap((z) => [z, z]));
  });
  it('handles empty, fewer-than-5 and all-oversized lists', () => {
    expect(assignShelves([])).toEqual([]);
    expect(assignShelves(seq(3)).map((s) => s.shelfZone)).toEqual(['Front-Left Shelf', 'Front-Right Shelf', 'Mid-Right Shelf']);
    expect(assignShelves(seq(2, [1, 2])).map((s) => s.shelfZone)).toEqual(['Rear-Floor', 'Rear-Floor']);
  });
  it('is monotonic: zone index never decreases along the route', () => {
    const idx = assignShelves(seq(37)).map((s) => ALL_ZONES.indexOf(s.shelfZone));
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  });
});

describe('relayout', () => {
  it('renumbers a routed list 1..n in route order and rebalances shelves after a delete', () => {
    const out = relayout(seq(6).filter((s) => s.sequenceNumber !== 2).reverse());
    expect(out.map((s) => s.rawAddress)).toEqual(['1 Rue X', '3 Rue X', '4 Rue X', '5 Rue X', '6 Rue X']);
    expect(out.map((s) => s.sequenceNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(out.map((s) => s.shelfZone)).toEqual(ALL_ZONES.slice(0, 5));
  });
  it('leaves an unrouted list (any stop at sequence 0) untouched', () => {
    const list = [...seq(3), createStop('s', { rawAddress: '9 Rue Y', normalizedAddress: '9 rue y' })];
    expect(relayout(list)).toBe(list);
  });
});

describe('filterChecklist', () => {
  const stops = assignShelves(optimizeRoute(buildSampleDorvalManifest('s')).stops);
  it('finds by street with abbreviation and accent insensitivity', () => {
    expect(filterChecklist(stops, 'fenelon').map((s) => s.rawAddress)).toEqual(['455 Boul. Fénelon, Dorval']);
    expect(filterChecklist(stops, 'boulevard saint-joseph')).toHaveLength(2);
  });
  it('finds by stop number', () => {
    expect(filterChecklist(stops, '#3').map((s) => s.sequenceNumber)).toContain(3);
  });
  it('returns everything for an empty query', () => {
    expect(filterChecklist(stops, '  ')).toHaveLength(25);
  });
});
