import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, FlatList, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import MapView, { Marker, Polyline } from 'react-native-maps';
import { BlurView } from 'expo-blur';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import * as Haptics from 'expo-haptics';
import Animated, { FadeIn, FadeInDown, FadeOut } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-screens/experimental';
import { DORVAL_STATION, formatMinutes, isPickup, RouteStop, StopIntel } from '../../src/types/models';
import type { LatLng } from '../../src/services/commitRouteOptimizer';
import { paceMetrics } from '../../src/services/paceMetrics';
import { PROVIDERS, routeProgress, type DriveRoute, type ProviderId, type TurnDir } from '../../src/services/routeProvider';
import { findIntelForStops, getActiveSession, listStops, saveIntel, saveStop } from '../../src/db/repositories';
import { SlideToConfirm } from '../../src/components/SlideToConfirm';
import { StopIntelModal } from '../../src/components/StopIntelModal';
import { openInGoogleMaps, pressed, tierColor, type, useTheme } from '../../src/ui/theme';

const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];
const TURN_SYMBOL: Record<TurnDir, SymbolViewProps['name']> = {
  left: 'arrow.turn.up.left', right: 'arrow.turn.up.right', 'slight-left': 'arrow.up.left', 'slight-right': 'arrow.up.right',
  straight: 'arrow.up', uturn: 'arrow.uturn.down', roundabout: 'arrow.triangle.turn.up.right.circle', arrive: 'mappin.and.ellipse',
};
const REROUTE_GAP_MS = 15_000;
const UNDO_MS = 5_000;

const coordOf = (s: RouteStop | undefined): LatLng | null =>
  s?.latitude != null && s.longitude != null ? { latitude: s.latitude, longitude: s.longitude } : null;
const fmtDistance = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.max(10, Math.round(m / 10) * 10)} m`);
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export default function DriveScreen() {
  const c = useTheme();
  const map = useRef<MapView>(null);
  const [stops, setStops] = useState<RouteStop[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [intel, setIntel] = useState<Record<string, StopIntel>>({});
  const [focusId, setFocusId] = useState<string | null>(null);
  const [pos, setPos] = useState<LatLng | null>(null);
  const [following, setFollowing] = useState(true);
  const [provider, setProvider] = useState<ProviderId>('osrm');
  const [compare, setCompare] = useState(false);
  const [routes, setRoutes] = useState<Partial<Record<ProviderId, DriveRoute | null>>>({});
  const [reroute, setReroute] = useState(0);
  const lastFetch = useRef(0);
  const [undo, setUndo] = useState<RouteStop | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [noteFor, setNoteFor] = useState<RouteStop | null>(null);
  const [now, setNow] = useState(Date.now());

  const reload = useCallback(async () => {
    const s = await getActiveSession();
    const list = await listStops(s.id);
    setStops(list);
    setIntel(await findIntelForStops(list));
    setLoaded(true);
  }, []);
  useFocusEffect(useCallback(() => void reload().catch((e) => Alert.alert('Database error', String(e))), [reload]));
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const routed = stops.length > 0 && stops.every((s) => s.sequenceNumber > 0);
  const remaining = stops.filter((s) => !s.isDelivered);
  const focus = remaining.find((s) => s.id === focusId) ?? remaining[0];
  const target = coordOf(focus);
  const lastDone = [...stops].filter((s) => s.isDelivered && coordOf(s)).sort((a, b) => (a.deliveredAt ?? '').localeCompare(b.deliveredAt ?? '')).pop();
  const origin = pos ?? coordOf(lastDone) ?? DORVAL_STATION;

  // Fetch the leg to the focused stop from the chosen router(s). Origin is read, not watched: moving re-routes only when off the line.
  // New stop or router: drop the old lines. A reroute keeps the current line until the new one lands (no flicker off-route).
  useEffect(() => setRoutes({}), [focus?.id, provider, compare]);
  useEffect(() => {
    if (!target) return;
    let live = true;
    lastFetch.current = Date.now();
    for (const id of compare ? PROVIDER_IDS : [provider]) {
      PROVIDERS[id]
        .get(origin, target)
        .catch(() => null)
        .then((r) => live && setRoutes((prev) => ({ ...prev, [id]: r })));
    }
    return () => void (live = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.id, target?.latitude, target?.longitude, provider, compare, reroute]);

  const route = routes[provider];
  const progress = useMemo(() => (route && pos ? routeProgress(route, pos) : null), [route, pos]);
  useEffect(() => {
    if (progress?.offRoute && Date.now() - lastFetch.current > REROUTE_GAP_MS) setReroute((n) => n + 1);
  }, [progress?.offRoute, pos]);

  // Until the phone knows where it is, frame the whole leg.
  useEffect(() => {
    if (route && (!pos || !following)) map.current?.fitToCoordinates(route.line, { edgePadding: { top: 160, right: 40, bottom: 320, left: 40 }, animated: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route]);

  const pace = paceMetrics(stops.map((s) => s.deliveredAt), stops.length, now);
  const etaMs = now + (progress?.minutesLeft ?? route?.minutes ?? 0) * 60_000;

  /** True while the current time is before a pickup's window opens: get there, then wait. */
  const waitUntil = (stop: RouteStop) => {
    if (!isPickup(stop) || stop.windowStartMinutes == null) return false;
    const t = new Date();
    return t.getHours() * 60 + t.getMinutes() < stop.windowStartMinutes;
  };

  const setDelivered = async (stop: RouteStop, isDelivered: boolean) => {
    const updated = { ...stop, isDelivered, deliveredAt: isDelivered ? new Date().toISOString() : null };
    setStops((prev) => prev.map((s) => (s.id === stop.id ? updated : s)));
    await saveStop(updated);
  };

  const deliver = (stop: RouteStop) => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setFocusId(null);
    setUndo(stop);
    setDelivered(stop, true).catch((e) => Alert.alert('Could not save', String(e)));
  };
  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => setUndo(null), UNDO_MS);
    return () => clearTimeout(t);
  }, [undo]);

  const writeNote = async (stop: RouteStop, text: string) => {
    await saveIntel(stop, text, intel[stop.id]);
    setNoteFor(null);
    setIntel(await findIntelForStops(stops));
  };

  if (loaded && !routed) {
    return (
      <View style={[styles.center, { backgroundColor: c.bg }]}>
        <SymbolView name="map" size={56} tintColor={c.secondary} />
        <Text style={[type.title2, { color: c.label }]}>{stops.length ? 'Route out of date' : 'No route yet'}</Text>
        <Text style={[type.body, styles.centerText, { color: c.secondary }]}>
          {stops.length ? 'Stops changed since the last optimize.' : 'Scan your Forge manifest, then optimize it.'}
        </Text>
        <Pressable style={pressed([styles.primary, { backgroundColor: c.accent }])} onPress={() => router.navigate(stops.length ? '/load' : '/scan')}>
          <Text style={[type.headline, { color: c.onAccent }]}>{stops.length ? 'Optimize on Load' : 'Go to Scan'}</Text>
        </Pressable>
      </View>
    );
  }

  const shownRoutes = compare ? PROVIDER_IDS : [provider];
  const turn = progress?.turn ?? route?.turns[1] ?? null;

  return (
    <View style={[styles.screen, { backgroundColor: c.bg }]}>
      <MapView
        ref={map}
        style={StyleSheet.absoluteFill}
        initialRegion={{ ...DORVAL_STATION, latitudeDelta: 0.15, longitudeDelta: 0.2 }}
        showsUserLocation
        showsCompass={false}
        showsPointsOfInterests={false}
        onPanDrag={() => following && setFollowing(false)}
        onUserLocationChange={(e) => {
          const u = e.nativeEvent.coordinate;
          if (!u) return;
          setPos({ latitude: u.latitude, longitude: u.longitude });
          if (following) {
            map.current?.animateCamera(
              { center: u, heading: u.heading != null && u.heading >= 0 ? u.heading : undefined, pitch: 45, zoom: 16 },
              { duration: 600 },
            );
          }
        }}
        accessibilityLabel="Route map"
      >
        {shownRoutes.map((id) =>
          routes[id] ? (
            <Polyline key={id} coordinates={routes[id]!.line} strokeColor={PROVIDERS[id].color} strokeWidth={id === provider ? 7 : 5} lineCap="round" />
          ) : null,
        )}
        {target && routes[provider] === null && <Polyline coordinates={[origin, target]} strokeColor={c.secondary} strokeWidth={3} lineDashPattern={[8, 8]} />}
        {remaining.slice(0, 12).map((s) => {
          const at = coordOf(s);
          if (!at) return null;
          const isFocus = s.id === focus?.id;
          return (
            // tracksViewChanges is off for speed, so a pin that changes look needs a new key to redraw.
            <Marker key={`${s.id}:${isFocus}`} coordinate={at} onPress={() => setFocusId(s.id)} tracksViewChanges={false} zIndex={isFocus ? 2 : 1}>
              <View style={[styles.pin, isFocus && styles.pinFocus, { backgroundColor: tierColor(s, c) }]}>
                <Text style={[styles.pinText, isFocus && styles.pinTextFocus]}>{s.sequenceNumber}</Text>
              </View>
            </Marker>
          );
        })}
      </MapView>

      {/* Next maneuver, readable from a dash mount. */}
      <SafeAreaView edges={{ top: true }} style={styles.top} pointerEvents="box-none">
        {focus && (
          <BlurView intensity={80} tint="systemThickMaterial" style={styles.banner}>
            {turn ? (
              <>
                <SymbolView name={TURN_SYMBOL[turn.dir]} size={40} weight="bold" tintColor={c.label} />
                <View style={styles.flex}>
                  {progress && <Text style={[type.title, { color: c.label }]}>{fmtDistance(progress.meters)}</Text>}
                  <Text style={[type.headline, { color: c.label }]} numberOfLines={2}>{turn.text}</Text>
                </View>
              </>
            ) : (
              <Text style={[type.headline, styles.flex, { color: c.secondary }]}>
                {!target ? 'Stop not located — use Maps' : route === null ? 'No route — straight line shown' : 'Finding route…'}
              </Text>
            )}
          </BlurView>
        )}
        <View style={styles.chips}>
          {compare ? (
            PROVIDER_IDS.map((id) => (
              <Pressable
                key={id}
                onPress={() => {
                  setProvider(id);
                  setCompare(false);
                }}
                style={pressed([styles.chip, { backgroundColor: c.card, borderColor: PROVIDERS[id].color }])}
                accessibilityRole="button"
                accessibilityLabel={`Use ${PROVIDERS[id].label}`}
              >
                <View style={[styles.dot, { backgroundColor: PROVIDERS[id].color }]} />
                <Text style={[type.footnote, { color: c.label }]}>
                  {PROVIDERS[id].label} {routes[id] ? `${Math.round(routes[id]!.minutes)} min` : routes[id] === null ? '—' : '…'}
                </Text>
              </Pressable>
            ))
          ) : (
            <Pressable
              onPress={() => setProvider(PROVIDER_IDS[(PROVIDER_IDS.indexOf(provider) + 1) % PROVIDER_IDS.length]!)}
              onLongPress={() => {
                void Haptics.selectionAsync();
                setCompare(true);
              }}
              style={pressed([styles.chip, { backgroundColor: c.card, borderColor: c.separator }])}
              accessibilityRole="button"
              accessibilityLabel={`Router: ${PROVIDERS[provider].label}`}
              accessibilityHint="Tap to switch router, hold to compare"
            >
              <View style={[styles.dot, { backgroundColor: PROVIDERS[provider].color }]} />
              <Text style={[type.footnote, { color: c.label }]}>{PROVIDERS[provider].label}</Text>
              <SymbolView name="arrow.triangle.swap" size={13} tintColor={c.secondary} />
            </Pressable>
          )}
          {!following && pos && (
            <Pressable
              onPress={() => setFollowing(true)}
              style={pressed([styles.chip, { backgroundColor: c.card, borderColor: c.separator }])}
              accessibilityRole="button"
              accessibilityLabel="Recenter on my position"
            >
              <SymbolView name="location.fill" size={15} tintColor={c.blue} />
            </Pressable>
          )}
        </View>
      </SafeAreaView>

      <SafeAreaView edges={{ bottom: true }} style={styles.bottom} pointerEvents="box-none">
        {undo && (
          <Animated.View entering={FadeInDown.duration(200)} exiting={FadeOut.duration(150)} style={[styles.toast, { backgroundColor: c.label }]}>
            <Text style={[type.subhead, styles.flex, { color: c.bg }]} numberOfLines={1}>#{undo.sequenceNumber} delivered</Text>
            <Pressable
              hitSlop={12}
              onPress={() => {
                setDelivered(undo, false).catch((e) => Alert.alert('Could not save', String(e)));
                setFocusId(undo.id);
                setUndo(null);
              }}
              accessibilityRole="button"
            >
              <Text style={[type.headline, { color: c.inverseAccent }]}>Undo</Text>
            </Pressable>
          </Animated.View>
        )}

        <View style={[styles.card, { backgroundColor: c.card }]}>
          <Pressable onPress={() => setListOpen(true)} style={styles.paceRow} accessibilityRole="button" accessibilityLabel="All stops">
            <Text style={[type.footnote, { color: c.secondary }]}>
              {stops.length - remaining.length}/{stops.length} done
              {pace.stopsPerHour != null ? ` · ${pace.stopsPerHour.toFixed(1)}/h · finish ≈ ${clock(pace.estimatedFinish!)}` : ''}
            </Text>
            <SymbolView name="list.bullet" size={16} tintColor={c.secondary} />
          </Pressable>

          {focus ? (
            // Keyed by stop: the next stop arrives as a new card, not a text swap.
            <Animated.View key={focus.id} entering={FadeIn.duration(220)} style={styles.stopBlock}>
              <View style={styles.stopHead}>
                <View style={[styles.badge, { backgroundColor: tierColor(focus, c) }]}>
                  <Text style={styles.badgeText}>{focus.sequenceNumber}</Text>
                </View>
                <View style={styles.flex}>
                  <Text style={[type.title2, { color: c.label }]} numberOfLines={2}>{focus.rawAddress}</Text>
                  {isPickup(focus) ? (
                    <Text style={[type.subhead, { color: c.secondary }]}>
                      {focus.windowStartMinutes == null
                        ? `Pickup by ${formatMinutes(focus.commitTimeMinutes)}`
                        : `Pickup ${formatMinutes(focus.windowStartMinutes)}–${formatMinutes(focus.commitTimeMinutes)}`}
                      {route ? ` · ETA ${clock(etaMs)}` : ''}
                      {waitUntil(focus) ? <Text style={{ color: c.pickup }}> · Wait until {formatMinutes(focus.windowStartMinutes!)}</Text> : null}
                    </Text>
                  ) : (
                    <Text style={[type.subhead, { color: c.secondary }]}>
                      Due {formatMinutes(focus.commitTimeMinutes)}
                      {route ? ` · ETA ${clock(etaMs)}` : ''} · {focus.packageCount} pkg · {focus.shelfZone.replace(' Shelf', '')}
                    </Text>
                  )}
                </View>
              </View>

              <Pressable
                onPress={() => setNoteFor(focus)}
                style={pressed([styles.note, intel[focus.id] ? { backgroundColor: c.note } : { backgroundColor: c.fill }])}
                accessibilityRole="button"
                accessibilityLabel={intel[focus.id] ? `Drop note: ${intel[focus.id]!.noteText}. Edit` : 'Add a drop note'}
              >
                <SymbolView name={intel[focus.id] ? 'note.text' : 'plus'} size={16} tintColor={intel[focus.id] ? c.onNote : c.secondary} />
                <Text style={[intel[focus.id] ? type.headline : type.subhead, styles.flex, { color: intel[focus.id] ? c.onNote : c.secondary }]} numberOfLines={3}>
                  {intel[focus.id]?.noteText ?? 'Gate code, dock, hours…'}
                </Text>
              </Pressable>

              <View style={styles.actions}>
                <Pressable onPress={() => void openInGoogleMaps(focus)} style={pressed([styles.secondaryBtn, { backgroundColor: c.fill }])} accessibilityRole="button">
                  <SymbolView name="arrow.up.forward.app" size={16} tintColor={c.blue} />
                  <Text style={[type.subhead, { color: c.blue }]}>Google Maps</Text>
                </Pressable>
              </View>

              <SlideToConfirm key={focus.id} label={isPickup(focus) ? 'Slide when picked up' : 'Slide when delivered'} color={c.green} trackColor={c.fill} textColor={c.label} onConfirm={() => deliver(focus)} />
            </Animated.View>
          ) : (
            <View style={styles.stopBlock}>
              <Text style={[type.title2, { color: c.label }]}>Route complete</Text>
              <Text style={[type.subhead, { color: c.secondary }]}>All {stops.length} stops delivered.</Text>
            </View>
          )}
        </View>
      </SafeAreaView>

      <Modal visible={listOpen} animationType="slide" presentationStyle="pageSheet" onRequestClose={() => setListOpen(false)}>
        <View style={[styles.sheet, { backgroundColor: c.bg }]}>
          <View style={styles.sheetHead}>
            <Text style={[type.title2, styles.flex, { color: c.label }]}>Stops</Text>
            <Pressable onPress={() => setListOpen(false)} hitSlop={12} accessibilityRole="button">
              <Text style={[type.headline, { color: c.blue }]}>Done</Text>
            </Pressable>
          </View>
          <FlatList
            data={stops}
            keyExtractor={(s) => s.id}
            contentContainerStyle={styles.sheetList}
            renderItem={({ item }) => (
              <Pressable
                onPress={() => {
                  if (item.isDelivered) return;
                  setFocusId(item.id);
                  setListOpen(false);
                }}
                style={pressed([styles.row, { backgroundColor: c.card }, item.id === focus?.id && { borderColor: c.accent, borderWidth: 2 }])}
                accessibilityRole="button"
                accessibilityHint={item.isDelivered ? undefined : 'Drive to this stop next'}
              >
                <Text style={[type.headline, styles.rowSeq, { color: tierColor(item, c) }]}>{item.sequenceNumber}</Text>
                <View style={styles.flex}>
                  <Text style={[type.body, { color: c.label }, item.isDelivered && styles.done]} numberOfLines={1}>{item.rawAddress}</Text>
                  <Text style={[type.footnote, { color: c.secondary }]}>
                    {isPickup(item)
                      ? item.windowStartMinutes == null
                        ? `Pickup by ${formatMinutes(item.commitTimeMinutes)}`
                        : `Pickup ${formatMinutes(item.windowStartMinutes)}–${formatMinutes(item.commitTimeMinutes)}`
                      : `${formatMinutes(item.commitTimeMinutes)} · ${item.packageCount} pkg`}
                    {intel[item.id] ? ' · 📝' : ''}
                  </Text>
                </View>
                <Pressable
                  hitSlop={10}
                  onPress={() => setDelivered(item, !item.isDelivered).catch((e) => Alert.alert('Could not save', String(e)))}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: item.isDelivered }}
                  accessibilityLabel={`${isPickup(item) ? 'Picked up' : 'Delivered'} ${item.rawAddress}`}
                >
                  <SymbolView name={item.isDelivered ? 'checkmark.circle.fill' : 'circle'} size={26} tintColor={item.isDelivered ? c.green : c.secondary} />
                </Pressable>
              </Pressable>
            )}
          />
        </View>
      </Modal>

      <StopIntelModal stop={noteFor} initialText={noteFor ? intel[noteFor.id]?.noteText ?? '' : ''} onSave={writeNote} onClose={() => setNoteFor(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10, padding: 32 },
  centerText: { textAlign: 'center' },
  primary: { marginTop: 12, paddingHorizontal: 24, paddingVertical: 14, borderRadius: 14 },
  top: { position: 'absolute', top: 0, left: 0, right: 0, paddingHorizontal: 12, gap: 8 },
  banner: { flexDirection: 'row', alignItems: 'center', gap: 14, padding: 16, borderRadius: 22, overflow: 'hidden', marginTop: 4 },
  chips: { flexDirection: 'row', gap: 8, alignSelf: 'flex-end' },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, minHeight: 36, borderRadius: 18, borderWidth: 1.5 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  bottom: { position: 'absolute', left: 0, right: 0, bottom: 0, paddingHorizontal: 10, gap: 8 },
  toast: { flexDirection: 'row', alignItems: 'center', gap: 12, alignSelf: 'center', paddingHorizontal: 18, paddingVertical: 12, borderRadius: 24, maxWidth: '90%' },
  card: { borderRadius: 26, padding: 16, gap: 12, marginBottom: 8, shadowColor: '#000', shadowOpacity: 0.15, shadowRadius: 20, shadowOffset: { width: 0, height: 4 } },
  paceRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 24 },
  stopBlock: { gap: 12 },
  stopHead: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  badge: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  badgeText: { color: '#fff', fontWeight: '800', fontSize: 18, fontVariant: ['tabular-nums'] },
  note: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: 14 },
  actions: { flexDirection: 'row', gap: 8 },
  secondaryBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, minHeight: 40, borderRadius: 12 },
  pin: { minWidth: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center', borderWidth: 2, borderColor: '#fff', paddingHorizontal: 4 },
  pinFocus: { minWidth: 36, height: 36, borderRadius: 18, borderWidth: 3 },
  pinText: { color: '#fff', fontWeight: '800', fontSize: 12 },
  pinTextFocus: { fontSize: 15 },
  sheet: { flex: 1 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', padding: 20, paddingBottom: 8 },
  sheetList: { padding: 12, gap: 8, paddingBottom: 40 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: 14, borderWidth: 0, borderColor: 'transparent' },
  rowSeq: { width: 32, fontVariant: ['tabular-nums'] },
  done: { textDecorationLine: 'line-through', opacity: 0.5 },
});
