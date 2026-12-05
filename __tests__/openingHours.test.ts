import { businessClosing, closingMinutes, isStale, type BusinessEntry } from '../src/services/openingHours';

const SU = 0, MO = 1, WE = 3, SA = 6;

describe('closingMinutes', () => {
  it.each([
    ['Mo-Fr 08:00-17:00', MO, 1020],
    ['Mo-Fr 08:00-17:00', SA, 'closed'],
    ['Mo-Fr 08:00-17:00; Sa 09:00-12:00', SA, 720],
    ['24/7', WE, 1440],
    ['Mo-Su off', MO, 'closed'],
    ['Mo-Fr 08:00-12:00,13:00-16:30', MO, 990],
    ['Mo-Fr 08:00-17:00; We off', WE, 'closed'],
    ['Mo-Fr 08:00-17:00; We off', MO, 1020],
    ['Fr-Mo 10:00-18:00', SU, 1080],
    ['Mo,We 09:00-15:00', WE, 900],
    ['08:00-20:00', SU, 1200],
    ['Mo-Sa 18:00-02:00', MO, 1560],
    ['Mo-Fr 08:00-17:00; PH off', MO, 1020],
    // An unrecognised rule no longer erases a parsed early closing; it caps today at the 17:00 default.
    ['Mo-Fr 08:00-12:00; Dec 25 off', MO, 720],
    ['Mo-Fr 08:00-19:00; Dec 25 off', MO, 1020],
    ['Sa 10:00-14:00; Su[1] 10:00-12:00', SU, null],
    // Comma between rules (OSM "additional rule" separator).
    ['Mo-Fr 08:00-17:00, Sa 10:00-14:00', SA, 840],
    ['Mo-Fr 08:00-17:00, Sa 10:00-14:00', MO, 1020],
    ['sunrise-sunset', MO, null],
    ['garbage', MO, null],
    ['', MO, null],
  ] as const)('%s on day %i → %s', (oh, day, want) => {
    expect(closingMinutes(oh, day)).toBe(want);
  });
});

describe('businessClosing', () => {
  const e = (name: string | null, openingHours: string | null): BusinessEntry => ({ name, openingHours, fetchedAt: '2026-12-01T00:00:00Z' });
  it('takes the earliest closing over several places', () => {
    expect(businessClosing(e('A; B', 'Mo-Fr 08:00-17:00\nMo-Fr 08:00-12:00'), MO)).toBe(720);
  });
  it('ignores a tenant closed today when another is open', () => {
    expect(businessClosing(e('A; B', 'Mo-Su off\nMo-Fr 09:00-15:00'), MO)).toBe(900);
  });
  it('is closed today when every place is', () => {
    expect(businessClosing(e('A; B', 'Mo-Su off\nSa 09:00-12:00'), MO)).toBe('closed');
  });
  it('is not a business when no place was found', () => {
    expect(businessClosing(e(null, null), MO)).toBeNull();
  });
  it('defaults to 17:00 for missing or unparseable hours', () => {
    expect(businessClosing(e('A', null), MO)).toBe(1020);
    expect(businessClosing(e('A; B', '\nsunrise-sunset'), MO)).toBe(1020);
    expect(businessClosing(e('A; B', 'Mo-Fr 08:00-18:00\n'), MO)).toBe(1020);
  });
});

describe('isStale', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const at = (days: number): BusinessEntry => ({ name: null, openingHours: null, fetchedAt: new Date(now.getTime() - days * 86_400_000).toISOString() });
  it('re-looks up entries older than 90 days', () => {
    expect(isStale(at(89), now)).toBe(false);
    expect(isStale(at(91), now)).toBe(true);
  });
  it('treats an unreadable date as stale', () => {
    expect(isStale({ name: null, openingHours: null, fetchedAt: 'x' }, now)).toBe(true);
  });
});
