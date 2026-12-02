import { createStop, RouteStop } from '../types/models';
import { normalizeAddress } from '../services/forgeOcrParser';

// Coordinates are approximate (street-level) so the sample routes fully offline in Expo Go.
const SAMPLE: [raw: string, commit: number, pkgs: number, lat: number, lng: number, oversized?: boolean][] = [
  ['352 Av. Dorval, Dorval', 630, 2, 45.4487, -73.7446],
  ['455 Boul. Fénelon, Dorval', 1200, 1, 45.4503, -73.7521],
  ['735 Ch. du Bord-du-Lac-Lakeshore, Dorval', 1200, 1, 45.4401, -73.7479],
  ['1800 Rte Transcanadienne, Dorval', 1020, 3, 45.4700, -73.7600, true],
  ['1950 Ch. Saint-François, Dorval', 720, 1, 45.4807, -73.7590],
  ['6801 Rte Transcanadienne, Pointe-Claire', 720, 6, 45.4627, -73.8193],
  ['1000 Boul. St-Jean, Pointe-Claire', 1020, 1, 45.4651, -73.8231],
  ['300 Av. Avro, Pointe-Claire', 630, 2, 45.4695, -73.7905],
  ['185 Boul. Hymus, Pointe-Claire', 1020, 1, 45.4731, -73.8016],
  ['3500 Boul. des Sources, Dollard-des-Ormeaux', 1200, 1, 45.4840, -73.7990],
  ['16766 Rte Transcanadienne, Kirkland', 1020, 2, 45.4554, -73.8653],
  ['200-2305 Ch. de la Côte-de-Liesse, Saint-Laurent', 630, 1, 45.4905, -73.7120],
  ['2000 Rue Pitfield, Saint-Laurent', 720, 4, 45.4985, -73.7060, true],
  ['3500 Boul. de la Côte-Vertu, Saint-Laurent', 1020, 1, 45.5010, -73.7120],
  ['1255 Boul. Marcel-Laurin, Saint-Laurent', 1200, 1, 45.5145, -73.6920],
  ['5000 Rue Levy, Saint-Laurent', 1020, 2, 45.4900, -73.7180],
  ['6600 Ch. Saint-François, Saint-Laurent', 720, 1, 45.5000, -73.7450],
  ['7777 Boul. Henri-Bourassa O, Saint-Laurent', 1200, 1, 45.5150, -73.7200],
  ['8505 Ch. de la Côte-de-Liesse, Saint-Laurent', 1020, 5, 45.4790, -73.7280, true],
  ['1825 Rue Notre-Dame, Lachine', 1200, 1, 45.4325, -73.6920],
  ['500 Boul. Saint-Joseph, Lachine', 1200, 1, 45.4370, -73.6800],
  ['2901 Rue Remembrance, Lachine', 1020, 1, 45.4480, -73.6840],
  ['1201 32e Avenue, Lachine', 630, 2, 45.4420, -73.6950],
  ['3195 Rue Sherbrooke, Lachine', 1200, 1, 45.4455, -73.7005],
  ['2500 Boul. Saint-Joseph, Lachine', 1200, 1, 45.4392, -73.6965],
];

export function buildSampleDorvalManifest(sessionId: string): RouteStop[] {
  return SAMPLE.map(([rawAddress, commitTimeMinutes, packageCount, latitude, longitude, isOversized = false]) =>
    createStop(sessionId, {
      rawAddress,
      normalizedAddress: normalizeAddress(rawAddress),
      commitTimeMinutes,
      packageCount,
      latitude,
      longitude,
      isOversized,
    }),
  );
}
