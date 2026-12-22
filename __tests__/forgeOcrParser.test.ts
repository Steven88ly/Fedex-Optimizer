import {
  groupBlocksIntoRows,
  isSameStop,
  mergeCaptured,
  normalizeAddress,
  OcrBlock,
  parseCommitTime,
  parseManifestText,
  parseOcrBlocks,
  pickupWindow,
  parsePackageCount,
  parseRow,
  similarity,
} from '../src/services/forgeOcrParser';
import { buildSampleDorvalManifest } from '../src/data/sampleDorvalManifest';

describe('normalizeAddress', () => {
  it('treats St-Jean and Saint-Jean / Boul. and Boul identically', () => {
    expect(normalizeAddress('1234 Boul. St-Jean')).toBe(normalizeAddress('1234 Boul Saint-Jean'));
    expect(normalizeAddress('1234 Blvd Saint Jean')).toBe('1234 boul saint jean');
  });
  it('strips accents and handles Ste = sainte vs suite', () => {
    expect(normalizeAddress('20 Côte-Sainte-Catherine')).toBe('20 cote sainte catherine');
    expect(normalizeAddress('20 Ch. Ste-Marie')).toBe('20 ch sainte marie');
    expect(normalizeAddress('1650 Chem. Saint-François')).toBe(normalizeAddress('1650 Ch Saint-François'));
    expect(normalizeAddress('100 Main St Ste 200')).toBe('100 main street unit 200');
  });
  it('reads trailing St as street, leading St as saint', () => {
    expect(normalizeAddress('55 Main St')).toBe('55 main street');
    expect(normalizeAddress('55 St Laurent')).toBe('55 saint laurent');
  });
  it('standardizes directions only as suffix', () => {
    expect(normalizeAddress('7777 Boul. Henri-Bourassa O')).toBe('7777 boul henri bourassa ouest');
  });
});

describe('similarity / dedup', () => {
  it('matches the spec example as one stop', () => {
    const a = parseRow('1234 Boul. St-Jean')!;
    const b = parseRow('1234 Boul Saint-Jean')!;
    expect(similarity(a.normalizedAddress, b.normalizedAddress)).toBeGreaterThanOrEqual(0.85);
    expect(isSameStop(a, b)).toBe(true);
  });
  it('never merges different civic numbers even when text is ~identical', () => {
    const a = parseRow('1234 Boul. St-Jean')!;
    const b = parseRow('1236 Boul. St-Jean')!;
    expect(similarity(a.normalizedAddress, b.normalizedAddress)).toBeGreaterThan(0.85);
    expect(isSameStop(a, b)).toBe(false);
  });
  it('keeps different suites in the same building separate', () => {
    expect(isSameStop(parseRow('100-2305 Ch. Côte-de-Liesse')!, parseRow('200-2305 Ch. Côte-de-Liesse')!)).toBe(false);
  });
  it('dedupes Quebec unit-civic form against #unit / Suite forms', () => {
    const a = parseRow('200-1234 Boul St-Jean, Pointe-Claire 10:30')!;
    expect(a.normalizedAddress).toBe('1234 boul saint jean unit 200 pointe claire');
    expect(isSameStop(a, parseRow('1234 Boul. Saint-Jean #200, Pointe-Claire')!)).toBe(true);
    expect(isSameStop(parseRow('200-1234 Boul St-Jean')!, parseRow('1234 Boul. Saint-Jean Suite 200')!)).toBe(true);
  });
  it('tolerates OCR typos on rescans and reports only net-new stops', () => {
    const first = mergeCaptured([], [parseRow('1234 Boul. St-Jean 10:30')!]);
    const second = mergeCaptured(first.stops, [parseRow('1234 Boul St-Jeam 2 PKG')!, parseRow('455 Boul. Fénelon EOD')!]);
    expect(second.added).toHaveLength(1);
    expect(second.stops).toHaveLength(2);
    expect(second.stops[0]).toMatchObject({ commitTimeMinutes: 630, packageCount: 2 });
  });
});

describe('parseCommitTime', () => {
  it.each([
    ['10:30', 630],
    ['12:00', 720],
    ['5:00 PM', 1020],
    ['17:00', 1020],
    ['8:00 PM', 1200],
    ['20:00', 1200],
    ['EOD', 1200],
    ['17h00', 1020],
    ['10h30', 630],
    ['20h', 1200],
    ['17 h', 1020],
    ['12:00 PM', 720],
    ['12:30 AM', 30],
    ['5:00', 1020], // bare early hour is afternoon
    ['no time here', 1200],
    ['99:99', 1200],
  ])('%s → %d', (text, expected) => expect(parseCommitTime(text)).toBe(expected));
});

describe('parsePackageCount', () => {
  it.each([
    ['3 PKGS', 3],
    ['Pkg: 4', 4],
    ['2 colis', 2],
    ['x5', 5],
    ['nothing', 1],
    ['0 pkg', 1],
  ])('%s → %d', (text, expected) => expect(parsePackageCount(text)).toBe(expected));
});

describe('parseRow', () => {
  it('extracts address, time and count from a full Forge row', () => {
    expect(parseRow('794512345678 1234 Boul. St-Jean, Pointe-Claire 10:30 2 PKG')).toMatchObject({
      rawAddress: '1234 Boul. St-Jean, Pointe-Claire',
      civicNumber: '1234',
      unit: null,
      commitTimeMinutes: 630,
      packageCount: 2,
    });
  });
  it('parses Quebec unit-civic form and trailing units', () => {
    expect(parseRow('200-2305 Ch. de la Côte-de-Liesse 17:00')).toMatchObject({ civicNumber: '2305', unit: '200' });
    expect(parseRow('100 Main St Apt 4B')).toMatchObject({ civicNumber: '100', unit: '4b' });
    expect(parseRow('1234 Rue Ste Foy')).toMatchObject({ unit: null });
  });
  it('skips stop-number prefixes and accepts numbered avenues', () => {
    expect(parseRow('STOP 12 1234 Boul St-Jean')?.civicNumber).toBe('1234');
    expect(parseRow('1201 32e Avenue, Lachine')?.civicNumber).toBe('1201');
  });
  it('does not take the commit time for a civic number', () => {
    expect(parseRow('10:30 455 Boul. Fénelon')).toMatchObject({ civicNumber: '455', commitTimeMinutes: 630 });
  });
  it('rejects headers and noise', () => {
    expect(parseRow('Stop 12 of 40')).toBeNull();
    expect(parseRow('Manifest 2026-12-02')).toBeNull();
    expect(parseRow('')).toBeNull();
  });
});

describe('groupBlocksIntoRows', () => {
  const b = (text: string, x: number, y: number): OcrBlock => ({ text, x, y, width: 0.2, height: 0.03 });

  it('groups noisy boxes into rows ordered left to right', () => {
    const rows = groupBlocksIntoRows([
      b('10:30', 0.7, 0.101),
      b('1234 Boul. St-Jean', 0.05, 0.1),
      b('2 PKG', 0.85, 0.112),
      b('455 Boul. Fénelon', 0.05, 0.2),
      b('EOD', 0.7, 0.215),
    ]);
    expect(rows).toEqual(['1234 Boul. St-Jean 10:30 2 PKG', '455 Boul. Fénelon EOD']);
  });
  it('does not chain a slow drift into one giant row', () => {
    const blocks = Array.from({ length: 10 }, (_, i) => b(`w${i}`, i * 0.1, 0.1 + i * 0.015));
    expect(groupBlocksIntoRows(blocks).length).toBeGreaterThan(1);
  });
  it('ignores empty blocks', () => {
    expect(groupBlocksIntoRows([b('  ', 0, 0), b('A', 0, 0.5)])).toEqual(['A']);
  });
});

describe('parseManifestText', () => {
  it('parses pasted Live Text, dropping headers and duplicates', () => {
    const stops = parseManifestText(['FORGE MANIFEST', '1234 Boul. St-Jean 10:30', '1234 Boul Saint-Jean 10:30', '455 Boul. Fénelon EOD'].join('\n'));
    expect(stops.map((s) => s.civicNumber)).toEqual(['1234', '455']);
  });
});

describe('sample manifest round-trip', () => {
  it.each(buildSampleDorvalManifest('s').map((s) => [s.rawAddress, s]))('%s parses as a Forge row', (raw, stop) => {
    const p = parseRow(`${raw} 10:30`);
    expect(p).not.toBeNull();
    expect(p!.rawAddress).toBe(raw);
    expect(p!.normalizedAddress).toBe(stop.normalizedAddress);
    expect(p!.civicNumber).toBe(/^(?:\d+-)?(\d+)/.exec(raw)![1]);
  });
});

describe('iteration 3 Quebec edge cases', () => {
  it('treats a comma as the end of the street for St / direction suffixes', () => {
    expect(normalizeAddress('1234 Main St, Montreal')).toBe('1234 main street montreal');
    expect(normalizeAddress('1234 Rue Notre-Dame E., Lachine')).toBe('1234 rue notre dame est lachine');
    expect(normalizeAddress('1234, rue St-Jean')).toBe('1234 rue saint jean');
  });

  it.each([
    ['1234 Sherbrooke O, Montreal', '1234 sherbrooke ouest montreal'],
    ['1234 René-Lévesque O, Montréal', '1234 rene levesque ouest montreal'],
    ['1234 de Maisonneuve O', '1234 maisonneuve ouest'],
    ['1234 Jean-Talon Est', '1234 jean talon est'],
  ])('accepts typeless streets with a direction: %s', (row, norm) => {
    expect(parseRow(row)?.normalizedAddress).toBe(norm);
  });

  it.each(['1234 E', 'STOP 12 OF 25', 'Tracking 794612345678 E'])('still rejects noise: %s', (row) => {
    expect(parseRow(row)).toBeNull();
  });

  it('moves a leading unit to the trailing form so it dedups with other spellings', () => {
    const lead = parseRow('Suite 200, 1234 Boul. St-Jean, Pointe-Claire')!;
    expect(lead.rawAddress).toBe('1234 Boul. St-Jean #200, Pointe-Claire');
    expect(lead.unit).toBe('200');
    expect(isSameStop(lead, parseRow('1234 Boul. St-Jean Suite 200, Pointe-Claire')!)).toBe(true);
    expect(isSameStop(parseRow('Suite 200, 1234 Boul. St-Jean')!, parseRow('200-1234 Boul St-Jean')!)).toBe(true);
    expect(isSameStop(parseRow('Suite 200, 1234 Boul. St-Jean')!, parseRow('Suite 300, 1234 Boul. St-Jean')!)).toBe(false);
  });
});

describe('iteration 4 edge cases', () => {
  it.each([
    ['1234 Rue Peel 10:30 x 3', 630, 3],
    ['1234 Rue Peel 17:00 x 2', 1020, 2],
    ['1234 Rue Peel 10:30-12:00', 630, 1],
    ['1234 Rue Peel x3 10:30', 630, 3],
  ])('never reads commit-time digits as a package count: %s', (row, commit, pkgs) => {
    expect(parseRow(row)).toMatchObject({ rawAddress: '1234 Rue Peel', commitTimeMinutes: commit, packageCount: pkgs });
  });

  it('keeps an explicit time over EOD (never loosens a deadline)', () => {
    expect(parseCommitTime('1234 Rue Peel 17h00 EOD')).toBe(1020);
    expect(parseCommitTime('EOD')).toBe(1200);
    expect(parseCommitTime('', NaN)).toBeNaN();
    expect(parseCommitTime('EOD', NaN)).toBe(1200);
  });

  it('treats civic suffix 1234-A as 1234A', () => {
    const a = parseRow('1234-A Rue Saint-Denis')!;
    const b = parseRow('1234A Rue Saint-Denis')!;
    expect(a.civicNumber).toBe('1234a');
    expect(a.normalizedAddress).toBe(b.normalizedAddress);
    expect(isSameStop(a, b)).toBe(true);
    expect(parseRow('200-1234 Rue Peel')).toMatchObject({ civicNumber: '1234', unit: '200' });
  });

  it('puts English postfix street types in French order', () => {
    expect(normalizeAddress('1234 St-Jean Blvd')).toBe(normalizeAddress('1234 Boul. St-Jean'));
    expect(normalizeAddress('1234 Des Sources Blvd, DDO')).toBe('1234 boul sources ddo');
    expect(normalizeAddress('1234 Sherbrooke St W')).toBe('1234 sherbrooke street ouest');
    expect(normalizeAddress('1234 Rue de la Côte')).toBe('1234 rue cote');
    expect(normalizeAddress('1201 32e Avenue, Lachine')).toBe('1201 32e ave lachine');
    expect(normalizeAddress('1234 Main St #200')).toBe('1234 main street unit 200');
  });
});

describe('iteration 5 edge cases', () => {
  it('turns bullet/pipe column separators into commas in the raw address', () => {
    const p = parseRow('STOP 12 · 1234 Boul. Hymus · Pointe-Claire · 10:30 · 2 PKG')!;
    expect(p.rawAddress).toBe('1234 Boul. Hymus, Pointe-Claire');
    expect([p.commitTimeMinutes, p.packageCount, p.unit]).toEqual([630, 2, null]);
    expect(parseRow('1234 Boul. Hymus | Pointe-Claire | EOD')!.rawAddress).toBe('1234 Boul. Hymus, Pointe-Claire');
  });
  it('does not read a "#12 ·" stop number as a leading unit', () => {
    const p = parseRow('#12 · 1234 Boul. Hymus · Pointe-Claire · 10:30')!;
    expect(p.unit).toBeNull();
    expect(p.rawAddress).toBe('1234 Boul. Hymus, Pointe-Claire');
    // A real leading suite is still kept.
    expect(parseRow('Suite 200, 1234 Rue Sherbrooke O')!.unit).toBe('200');
  });
  it('drops the postal code from the key so a cut-off frame still dedups', () => {
    expect(normalizeAddress('1234 Boul. Saint-Laurent H2X 2T1')).toBe('1234 boul saint laurent');
    expect(normalizeAddress('7600 Boul. Henri-Bourassa O. Apt 4B, H4S1W3')).toBe('7600 boul henri bourassa ouest unit 4b');
    expect(isSameStop(parseRow('1234 Boul. Saint-Laurent H2X 2T1 17:00')!, parseRow('1234 Boul. Saint-Laurent')!)).toBe(true);
  });
  it('moves an English postfix type even without a comma, but never a French type or a Côte-* city', () => {
    expect(normalizeAddress('1234 Hymus Blvd Pointe-Claire')).toBe(normalizeAddress('1234 Boul. Hymus Pointe-Claire'));
    expect(normalizeAddress('5800 Cavendish Côte-Saint-Luc')).toBe(normalizeAddress('5800 Cavendish, Côte-Saint-Luc'));
    expect(normalizeAddress('5800 Cavendish Côte-Saint-Luc')).toBe('5800 cavendish cote saint luc');
  });
});

describe('French civic comma and time connectors', () => {
  it('dedups "1234, St-Jean Blvd" against "1234 Boul. St-Jean"', () => {
    expect(isSameStop(parseRow('1234, St-Jean Blvd, Pointe-Claire')!, parseRow('1234 Boul. St-Jean, Pointe-Claire')!)).toBe(true);
  });
  it('keeps a space when the civic comma has none ("1234,rue") and normalizes typed edits', () => {
    expect(parseRow('1234,rue Sherbrooke O')!.rawAddress).toBe('1234 rue Sherbrooke O');
    expect(normalizeAddress('1234,St-Jean Blvd')).toBe(normalizeAddress('1234 Boul. St-Jean'));
    expect(normalizeAddress('1234-A, rue X')).toBe(normalizeAddress('1234A rue X'));
  });
  it('handles a civic comma in unit-civic and leading-unit forms', () => {
    expect(parseRow('200-1234, Boul Hymus')!.normalizedAddress).toBe('1234 boul hymus unit 200');
    expect(parseRow('Suite 200, 1234, St-Jean Blvd, Pointe-Claire')!.rawAddress).toBe('1234 St-Jean Blvd #200, Pointe-Claire');
  });
  it('drops "à" / "@" before a commit time but keeps a unit letter A', () => {
    const p = parseRow('1234 Boul. Saint-Charles, Kirkland à 10h30')!;
    expect(p.rawAddress).toBe('1234 Boul. Saint-Charles, Kirkland');
    expect(p.commitTimeMinutes).toBe(630);
    expect(parseRow('1234 Boul. Saint-Charles @ 17:00')!.rawAddress).toBe('1234 Boul. Saint-Charles');
    const a = parseRow('1234 Rue X app A 10:30')!;
    expect(a.unit).toBe('a');
    expect(a.commitTimeMinutes).toBe(630);
  });
});

describe('postal codes and French articles', () => {
  it('never reads a postal code like H9H / H3H as a commit time', () => {
    const p = parseRow('17000 Boul. Hymus, Kirkland QC H9H 5G5')!;
    expect(p.commitTimeMinutes).toBe(1200);
    expect(p.rawAddress).toBe('17000 Boul. Hymus, Kirkland QC H9H 5G5');
    expect(parseRow('2250 Rue Guy, Montréal QC H3H 2M3 17h')!.commitTimeMinutes).toBe(1020);
  });
  it('dedups with or without French articles (de la, du, des, d\')', () => {
    expect(normalizeAddress('455 Ch. Côte-de-Liesse')).toBe(normalizeAddress('455 Chemin de la Côte-de-Liesse'));
    expect(normalizeAddress("100 Rue d'Youville")).toBe(normalizeAddress('100 Rue Youville'));
    expect(normalizeAddress('3500 Côte-Vertu Blvd')).toBe(normalizeAddress('3500 Boul. de la Côte-Vertu'));
    // A unit letter D is not an article.
    expect(parseRow('15 Rue X app D')!.normalizedAddress).toBe('15 rue x unit d');
  });
  it('re-normalizes keys stored before the change to the new key (db v2 migration)', () => {
    expect(normalizeAddress('455 ch de la cote de liesse dorval')).toBe(normalizeAddress('455 Ch. de la Côte-de-Liesse, Dorval'));
    expect(normalizeAddress('3500 cote vertu boul saint laurent')).toBe(normalizeAddress('3500 Côte-Vertu Blvd, Saint-Laurent'));
  });
  it('reads "midi" as 12:00 and drops "avant" before a time, but keeps Rue du Midi', () => {
    const p = parseRow('300 Boul. des Sources, Pointe-Claire midi')!;
    expect(p.commitTimeMinutes).toBe(720);
    expect(p.rawAddress).toBe('300 Boul. des Sources, Pointe-Claire');
    expect(parseRow('2250 Rue Guy, Montréal AVANT 10:30')!.rawAddress).toBe('2250 Rue Guy, Montréal');
    const r = parseRow('12 Rue du Midi, Lachine')!;
    expect(r.commitTimeMinutes).toBe(1200);
    expect(r.rawAddress).toBe('12 Rue du Midi, Lachine');
  });
});

describe('typeless streets and midi / noon', () => {
  it.each([
    ['1234 Hymus, Pointe-Claire 10:30', '1234 Hymus, Pointe-Claire', 630],
    ['#12 · 1234 Hymus · Pointe-Claire · 10:30', '1234 Hymus, Pointe-Claire', 630],
    ['5800 Côte-de-Liesse, Dorval', '5800 Côte-de-Liesse, Dorval', 1200],
    ['1234 de Salaberry, Montréal EOD', '1234 de Salaberry, Montréal', 1200],
  ])('accepts a street with no type when a separator follows the name: %s', (row, raw, commit) => {
    expect(parseRow(row)).toMatchObject({ rawAddress: raw, commitTimeMinutes: commit, civicNumber: raw.split(' ')[0] });
  });
  it.each(['Stop 12, Pointe-Claire', 'Stop 12 Kirkland, QC', 'Arrêt 12 Dorval, YUL', 'STOP 12 OF 25, Dorval', '#12 · Pointe-Claire', '3 Packages, Dorval'])(
    'still rejects stop labels as typeless streets: %s',
    (row) => expect(parseRow(row)).toBeNull(),
  );
  it.each([
    ['300 Boul. des Sources 12 midi', 720],
    ['300 Boul. des Sources 12h midi', 720],
    ['300 Boul. des Sources avant-midi', 720],
    ['300 Boul. des Sources AVANT MIDI', 720],
    ['300 Boul. des Sources noon', 720],
    ['300 Boul. des Sources 12 PM', 720],
  ])('reads %s as noon and strips it from the address', (row, commit) => {
    expect(parseRow(row)).toMatchObject({ rawAddress: '300 Boul. des Sources', commitTimeMinutes: commit });
  });
  it('keeps Midi as a street name after a street type', () => {
    expect(parseRow('12 Rue Midi, Lachine')).toMatchObject({ rawAddress: '12 Rue Midi, Lachine', commitTimeMinutes: 1200 });
  });
});

describe('province / country suffix', () => {
  it.each(['1234 Boul. Hymus, Pointe-Claire, QC', '1234 Boul. Hymus, Pointe-Claire (Québec)', '1234 Boul. Hymus, Pointe-Claire, QC, Canada'])(
    'drops it from the key: %s',
    (raw) => expect(normalizeAddress(raw)).toBe(normalizeAddress('1234 Boul. Hymus, Pointe-Claire')),
  );
  it('keeps streets named Québec / Canada', () => {
    expect(normalizeAddress('1234 Rue de Québec')).toBe('1234 rue quebec');
    expect(normalizeAddress('1234 Avenue du Canada, Montréal')).toBe('1234 ave canada montreal');
  });
  it('re-normalizes a stored key ending in qc (db v3 migration)', () => {
    expect(normalizeAddress('1234 boul hymus pointe claire qc')).toBe('1234 boul hymus pointe claire');
  });
});

describe('afternoon / before-noon phrases', () => {
  it.each([
    ['1234 Hymus, Pointe-Claire après-midi', 1020],
    ['1234 Hymus, Pointe-Claire en apres-midi', 1020],
    ['1234 Hymus, Pointe-Claire Before Noon', 720],
    ['1234 Hymus, Pointe-Claire by noon', 720],
  ])('%s → %i with the phrase stripped from the address', (row, commit) => {
    expect(parseRow(row)).toMatchObject({ rawAddress: '1234 Hymus, Pointe-Claire', normalizedAddress: '1234 hymus pointe claire', commitTimeMinutes: commit });
  });
});

describe('typeless street before a known city, no separator', () => {
  it.each([
    ['1234 Hymus Pointe-Claire 10:30', '1234 Hymus, Pointe-Claire', 630],
    ['1234 HYMUS POINTE-CLAIRE', '1234 HYMUS, POINTE-CLAIRE', 1200],
    ['555 Lakeshore Dorval 2 PKG', '555 Lakeshore, Dorval', 1200],
    ['1234 de Salaberry Montréal EOD', '1234 de Salaberry, Montréal', 1200],
    ['200 Brunswick Dollard-des-Ormeaux', '200 Brunswick, Dollard-des-Ormeaux', 1200],
  ])('%s', (row, raw, commit) => {
    const p = parseRow(row)!;
    expect(p).toMatchObject({ rawAddress: raw, commitTimeMinutes: commit });
    expect(p.normalizedAddress).toBe(normalizeAddress(raw));
  });
  it.each(['Stop 12 Dorval', '3 Packages Dorval', '2 Pkgs, Dorval 10:30', '1234 Hymus Toronto'])('still rejects %s', (row) => expect(parseRow(row)).toBeNull());
});

describe('typed vs typeless dedup', () => {
  const k = (raw: string) => parseRow(raw)!;
  it('merges a frame that dropped the street type', () => {
    expect(isSameStop(k('555 Lakeshore, Dorval'), k('555 Lakeshore Rd, Dorval'))).toBe(true);
    expect(isSameStop(k('1234 Hymus Pointe-Claire'), k('1234 Boul. Hymus, Pointe-Claire'))).toBe(true);
  });
  it('never merges two different street types', () => {
    // Short keys, so plain similarity (0.73) is below 0.85 and only the type relaxation could merge them.
    expect(isSameStop(k('12 Rue Elm'), k('12 Boul Elm'))).toBe(false);
  });
});

describe('bare typeless street (no type, no city)', () => {
  it.each([
    ['1234 Hymus', 1200],
    ['1234 Hymus 10h30', 630],
    ['1234 Hymus midi', 720],
    ['1234 Hymus 12 noon', 720],
    ['1234 Hymus Midi.', 720],
    ['1234 Hymus H9R 1A1', 1200],
  ])('%s', (row, commit) => expect(parseRow(row)).toMatchObject({ normalizedAddress: '1234 hymus', civicNumber: '1234', commitTimeMinutes: commit }));
  it.each(['1 Box', '12 Kg', '2 Lbs', '3 Envelopes', '1 Signature', '100 Total', 'Page 1', 'Seq 12 Dorval', 'Route 25', '12 Dorval', '25 Stops', 'Zone 4 Ouest', '25 Remaining', '12 Restants', '1234 Hymus Toronto'])(
    'still rejects %s',
    (row) => expect(parseRow(row)).toBeNull(),
  );
  it('drops empty parentheses left by a stripped "(midi)"', () => {
    expect(parseRow('1234 Boul St-Jean (midi)')).toMatchObject({ rawAddress: '1234 Boul St-Jean', commitTimeMinutes: 720 });
  });
});

describe('frame that cut off the city', () => {
  const k = (raw: string) => parseRow(raw)!;
  it('merges with the full scan', () => {
    expect(isSameStop(k('1234 Boul Hymus'), k('1234 Boul Hymus, Pointe-Claire'))).toBe(true);
    expect(isSameStop(k('1234 Hymus'), k('1234 Boul. Hymus, Pointe-Claire'))).toBe(true);
  });
  it('never merges a longer street name or a direction', () => {
    expect(isSameStop(k('1234 Boul St-Jean'), k('1234 Boul St-Jean-Baptiste'))).toBe(false);
    expect(isSameStop(k('1234 Sherbrooke'), k('1234 Sherbrooke O'))).toBe(false);
  });
});

describe('city-cut frames: article cities, merge upgrade, short noise', () => {
  const k = (raw: string) => parseRow(raw)!;
  it.each(['200 Brunswick, Dollard-des-Ormeaux', '200 Lakeshore, Sainte-Anne-de-Bellevue', "200 Lakeshore, Baie-D'Urfé"])('merges a cut frame with %s', (full) => {
    expect(isSameStop(k(full.split(',')[0]!), k(full))).toBe(true);
  });
  it('adopts the full address so a cut frame cannot swallow two cities', () => {
    const { stops } = mergeCaptured([], [k('200 Lakeshore'), k('200 Lakeshore Rd, Pointe-Claire'), k('200 Lakeshore Rd, Beaconsfield')]);
    expect(stops.map((s) => s.rawAddress)).toEqual(['200 Lakeshore Rd, Pointe-Claire', '200 Lakeshore Rd, Beaconsfield']);
  });
  it.each(['Shelf 3 A', 'Bay 2 C'])('rejects %s', (row) => expect(parseRow(row)).toBeNull());
});

describe('cards', () => {
  it('a time line above the address belongs to it', () => {
    const [s, ...rest] = parseManifestText('10:30\n1234 Boul Hymus, Pointe-Claire');
    expect(rest).toEqual([]);
    expect(s).toMatchObject({ civicNumber: '1234', commitTimeMinutes: 630, times: [630] });
  });
  it.each(['13:00-16:00', '13:00 – 16:00', '1:00 PM - 4:00 PM', '13h-16h', '13h00 à 16h00'])('reads a pickup window written %s', (w) => {
    const [s] = parseManifestText(`${w}\n55 Ave Avro, Pointe-Claire`);
    expect(s).toMatchObject({ civicNumber: '55', times: [780, 960] });
    expect(s!.rawAddress).not.toMatch(/\d{1,2}[:h]|[–-]\s*$|à/);
  });
  it('carries the time over a company-name line', () => {
    const stops = parseManifestText('13:00 - 16:00\nACME INC\n1234 Boul Hymus');
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ civicNumber: '1234', times: [780, 960] });
  });
  it('a status bar line is not a card time', () => {
    expect(parseManifestText('9:41 5G 87%\n1234 Boul Hymus')[0]!.times).toEqual([]);
  });
  it('a time does not carry past the app header to the first card', () => {
    expect(parseManifestText('9:41\nForge\nStops\nPickups\n1234 Boul Hymus')[0]!.times).toEqual([]);
  });
  it('a time carries over a company name and a contact line', () => {
    expect(parseManifestText('10:30\nACME INC\nAttn Shipping\n1234 Boul Hymus')[0]!.times).toEqual([630]);
  });
  it('an address line with its own time keeps it', () => {
    expect(parseManifestText('13:00\n1234 Boul Hymus 10:30')[0]!.times).toEqual([630]);
  });
  it('a time line only goes to the next card', () => {
    const stops = parseManifestText('10:30\n1234 Boul Hymus\n55 Ave Avro');
    expect(stops.map((s) => s.times)).toEqual([[630], []]);
  });
  it('a same-line row still reads as before', () => {
    expect(parseRow('1234 Boul. St-Jean 10:30')).toMatchObject({ commitTimeMinutes: 630, times: [630] });
    expect(parseRow('1234 Boul. St-Jean')!.times).toEqual([]);
  });
  it('groups camera rows into cards the same way', () => {
    const b = (text: string, y: number) => ({ text, x: 0.05, y, width: 0.3, height: 0.02 });
    const [s] = parseOcrBlocks([b('13:00 - 16:00', 0.1), b('1234 Boul Hymus', 0.2)]);
    expect(s!.times).toEqual([780, 960]);
  });
});

describe('pickupWindow', () => {
  it('reads first and last time as open and close', () => {
    expect(pickupWindow({ times: [780, 960] })).toEqual({ windowStartMinutes: 780, commitTimeMinutes: 960 });
    expect(pickupWindow({ times: [600, 720, 960] })).toEqual({ windowStartMinutes: 600, commitTimeMinutes: 960 });
  });
  it('one time is the close, with the open still to set', () => {
    expect(pickupWindow({ times: [960] })).toEqual({ windowStartMinutes: null, commitTimeMinutes: 960 });
  });
  it('no time: close at 20:00, open to set', () => {
    expect(pickupWindow({ times: [] })).toEqual({ windowStartMinutes: null, commitTimeMinutes: 1200 });
  });
});
