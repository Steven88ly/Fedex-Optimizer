import { Linking, useColorScheme, type PressableStateCallbackType, type TextStyle, type ViewStyle } from 'react-native';
import { commitBucket } from '../services/commitRouteOptimizer';
import type { RouteStop } from '../types/models';

// iOS system colors, so light/dark and contrast match the rest of the phone.
const light = {
  bg: '#F2F2F7', card: '#FFFFFF', fill: 'rgba(118,118,128,0.12)', label: '#000000', secondary: 'rgba(60,60,67,0.6)',
  separator: 'rgba(60,60,67,0.18)', accent: '#4D148C', onAccent: '#FFFFFF', red: '#FF3B30', orange: '#FF9500',
  blue: '#007AFF', green: '#34C759', note: '#FFD60A', onNote: '#000000', inverseAccent: '#B48CF0', failedRow: '#FFE5E3',
  pickup: '#AF52DE',
};
const dark: typeof light = {
  bg: '#000000', card: '#1C1C1E', fill: 'rgba(118,118,128,0.24)', label: '#FFFFFF', secondary: 'rgba(235,235,245,0.6)',
  separator: 'rgba(84,84,88,0.6)', accent: '#B48CF0', onAccent: '#000000', red: '#FF453A', orange: '#FF9F0A',
  blue: '#0A84FF', green: '#30D158', note: '#FFD60A', onNote: '#000000', inverseAccent: '#4D148C', failedRow: '#3A1512',
  pickup: '#BF5AF2',
};
export type Palette = typeof light;

export function useTheme(): Palette {
  return useColorScheme() === 'dark' ? dark : light;
}

/** Pickups purple; deliveries by commit tier: red ≤12:00, orange ≤17:00, blue EOD. */
export function tierColor(stop: Pick<RouteStop, 'commitTimeMinutes'> & Partial<Pick<RouteStop, 'kind'>>, c: Palette = light): string {
  if (stop.kind === 'pickup') return c.pickup;
  return [c.red, c.orange, c.blue][commitBucket(stop.commitTimeMinutes) - 1]!;
}

// iOS text styles (size / leading / tracking); tighter tracking as size grows.
export const type = {
  largeTitle: { fontSize: 34, lineHeight: 41, fontWeight: '700', letterSpacing: 0.4 },
  title: { fontSize: 28, lineHeight: 34, fontWeight: '700', letterSpacing: 0.4 },
  title2: { fontSize: 22, lineHeight: 28, fontWeight: '700', letterSpacing: -0.3 },
  headline: { fontSize: 17, lineHeight: 22, fontWeight: '600', letterSpacing: -0.4 },
  body: { fontSize: 17, lineHeight: 22, letterSpacing: -0.4 },
  subhead: { fontSize: 15, lineHeight: 20, letterSpacing: -0.2 },
  footnote: { fontSize: 13, lineHeight: 18, letterSpacing: -0.1 },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: '500' },
} satisfies Record<string, TextStyle>;

/** Press feedback on touch-down: slight shrink + dim, no delay. */
export const pressed = (base?: ViewStyle | (ViewStyle | false | undefined)[]) => ({ pressed: p }: PressableStateCallbackType) => [
  base,
  p && { opacity: 0.7, transform: [{ scale: 0.97 }] },
];

/** Google Maps app if installed, else its web link; coordinates when known. */
export async function openInGoogleMaps(stop: RouteStop): Promise<void> {
  const d = stop.latitude != null && stop.longitude != null ? `${stop.latitude},${stop.longitude}` : encodeURIComponent(`${stop.rawAddress}, QC`);
  await Linking.openURL(`comgooglemaps://?daddr=${d}&directionsmode=driving`).catch(() =>
    Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${d}&travelmode=driving`),
  );
}
