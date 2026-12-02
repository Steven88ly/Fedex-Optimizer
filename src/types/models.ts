export type ShelfZone =
  | 'Front-Left Shelf'
  | 'Front-Right Shelf'
  | 'Mid-Left Shelf'
  | 'Mid-Right Shelf'
  | 'Rear-Left Shelf'
  | 'Rear-Floor';

export interface RouteSession {
  id: string;
  createdAt: string;
  stationName: string; // Default: "Dorval (YUL)"
  isCompleted: boolean;
}

export interface RouteStop {
  id: string;
  sessionId: string;
  sequenceNumber: number;
  rawAddress: string;
  normalizedAddress: string;
  latitude: number | null;
  longitude: number | null;
  commitTimeMinutes: number; // Minutes from midnight (10:30 = 630, 17:00 = 1020, 20:00 = 1200)
  packageCount: number;
  shelfZone: ShelfZone;
  isOversized: boolean;
  isDelivered: boolean;
  deliveredAt: string | null;
  geocodeFailed: boolean;
}

export interface StopIntel {
  id: string;
  normalizedAddress: string;
  coordinateHash: string;
  noteText: string;
  updatedAt: string;
}

export const DEFAULT_COMMIT_MINUTES = 1200;
export const DORVAL_STATION = { latitude: 45.4695, longitude: -73.7449 } as const;

export function formatMinutes(m: number): string {
  const h = Math.floor(m / 60) % 24;
  return `${String(h).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`;
}

export function coordinateHash(lat: number | null, lng: number | null): string | null {
  return lat == null || lng == null ? null : `${lat.toFixed(4)},${lng.toFixed(4)}`;
}

export function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createStop(sessionId: string, fields: Pick<RouteStop, 'rawAddress' | 'normalizedAddress'> & Partial<RouteStop>): RouteStop {
  return {
    id: newId(),
    sessionId,
    sequenceNumber: 0,
    latitude: null,
    longitude: null,
    commitTimeMinutes: DEFAULT_COMMIT_MINUTES,
    packageCount: 1,
    shelfZone: 'Front-Left Shelf',
    isOversized: false,
    isDelivered: false,
    deliveredAt: null,
    geocodeFailed: false,
    ...fields,
  };
}
