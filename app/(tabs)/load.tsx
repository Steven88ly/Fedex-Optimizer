import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, SectionList, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import * as Haptics from 'expo-haptics';
import { DORVAL_STATION, formatMinutes, isPickup, pickupNeedsWindow, RouteSession, RouteStop } from '../../src/types/models';
import { consolidateStops, optimizeRoute } from '../../src/services/commitRouteOptimizer';
import { ALL_ZONES, assignShelves, filterChecklist, relayout } from '../../src/services/shelfAssigner';
import { geocodeBatch } from '../../src/services/montrealGeocoder';
import { fetchTravelTimes } from '../../src/services/roadMatrix';
import { closingsForDay, lookupBusinessHours } from '../../src/services/businessHours';
import {
  getActiveSession,
  getBusinessHours,
  getCachedCoords,
  listStops,
  putBusinessHours,
  putCachedCoords,
  replaceStops,
} from '../../src/db/repositories';
import { StopEditModal } from '../../src/components/StopEditModal';
import { pressed, tierColor, type, useTheme } from '../../src/ui/theme';

const cache = { get: getCachedCoords, put: putCachedCoords };
const hoursCache = { get: getBusinessHours, put: putBusinessHours };

export default function LoadScreen() {
  const c = useTheme();
  const [session, setSession] = useState<RouteSession | null>(null);
  const [stops, setStops] = useState<RouteStop[]>([]);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<RouteStop | null>(null);

  const reload = useCallback(async () => {
    const s = await getActiveSession();
    setSession(s);
    setStops(await listStops(s.id));
  }, []);

  useFocusEffect(
    useCallback(() => {
      reload().catch((e) => Alert.alert('Database error', String(e)));
    }, [reload]),
  );

  const optimize = async () => {
    if (!session || !stops.length) return;
    try {
      setBusy('Locating…');
      const merged = consolidateStops(stops);
      const missing = merged.filter((s) => s.latitude == null);
      const coords = await geocodeBatch(missing, cache, { onProgress: (d, t) => setBusy(`Locating ${d} of ${t}…`) });
      const located = merged.map((s) => {
        if (s.latitude != null) return { ...s, geocodeFailed: false };
        const co = coords.get(s.normalizedAddress);
        return co ? { ...s, ...co, geocodeFailed: false } : { ...s, geocodeFailed: true };
      });
      const placed = located.filter((s) => Number.isFinite(s.latitude) && Number.isFinite(s.longitude)) as (RouteStop & { latitude: number; longitude: number })[];
      setBusy('Getting road times…');
      const road = await fetchTravelTimes([DORVAL_STATION, ...placed]);
      setBusy('Checking business hours…');
      // Pickups carry their own window from the card: no hours lookup for them.
      const hours = await lookupBusinessHours(placed.filter((s) => !s.isDelivered && !isPickup(s)), hoursCache);
      const today = closingsForDay(hours.entries, new Date().getDay());
      setBusy('Optimizing…');
      await new Promise((r) => setTimeout(r, 0)); // let the busy text render before the synchronous search
      // Mid-shift re-optimize plans the remaining stops from now, not from the 09:00 departure.
      const t = new Date();
      const route = optimizeRoute(located, {
        ...(located.some((s) => s.isDelivered) ? { startMinutes: t.getHours() * 60 + t.getMinutes() } : {}),
        travel: road.times,
        closingMinutes: today.closing,
      });
      const final = assignShelves(route.stops);
      await replaceStops(session.id, final);
      setStops(final);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      const failed = final.filter((s) => s.geocodeFailed).length;
      const noWindow = final.filter((s) => !s.isDelivered && pickupNeedsWindow(s)).length;
      const waited = Math.round(Object.values(route.waitMinutes).reduce((a, b) => a + b, 0));
      const notes = [
        route.missedWindowStopIds.length > 0 && `${route.missedWindowStopIds.length} pickups can't be made in their window.`,
        noWindow > 0 && `${noWindow} pickups need a window.`,
        waited > 5 && `Plan waits ${waited} min in total.`,
        stops.length !== merged.length && `${stops.length - merged.length} duplicate addresses merged.`,
        road.offline && 'No connection: used straight-line distances.',
        hours.offline && 'Business hours not checked (no connection).',
        route.closedLateStopIds.length > 0 && `${route.closedLateStopIds.length} businesses reached after closing.`,
        today.closedToday.length > 0 && `${today.closedToday.length} businesses closed today.`,
        route.lateStopIds.length > 0 && `${route.lateStopIds.length} stops projected past commit.`,
        failed > 0 && `${failed} addresses not located (red) — tap to correct, then optimize again.`,
      ].filter(Boolean);
      if (notes.length) Alert.alert('Route optimized', notes.join('\n'));
    } catch (e) {
      Alert.alert('Optimize failed', String(e));
    } finally {
      setBusy(null);
    }
  };

  /** Oversized toggle re-runs shelf assignment for the whole route so bands stay even. */
  const toggleOversized = async (stop: RouteStop) => {
    if (!session) return;
    const next = relayout(stops.map((s) => (s.id === stop.id ? { ...s, isOversized: !s.isOversized } : s)));
    await replaceStops(session.id, next);
    setStops(next);
  };

  // sequenceNumber 0 = captured but not yet routed (any new scan invalidates the route).
  const optimized = stops.length > 0 && stops.every((s) => s.sequenceNumber > 0);
  // Routed: one section per van zone, front to back, so loading is a walk down the van.
  const sections = useMemo(() => {
    const visible = filterChecklist(stops, query);
    if (!optimized) return visible.length ? [{ title: 'Not routed yet', data: visible }] : [];
    // Pickups load nothing: their own section after the van zones, in route order.
    const deliveries = visible.filter((s) => !isPickup(s));
    return [
      ...ALL_ZONES.map((zone) => ({ title: zone, data: deliveries.filter((s) => s.shelfZone === zone) })),
      { title: 'Pickups', data: visible.filter(isPickup) },
    ].filter((s) => s.data.length);
  }, [stops, query, optimized]);
  const pkgs = stops.reduce((n, s) => n + (isPickup(s) ? 0 : s.packageCount), 0);
  const pickups = stops.filter(isPickup).length;
  const failed = stops.filter((s) => s.geocodeFailed).length;

  return (
    <View style={[styles.screen, { backgroundColor: c.bg }]}>
      <SectionList
        sections={sections}
        keyExtractor={(s) => s.id}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        stickySectionHeadersEnabled={false}
        contentContainerStyle={styles.list}
        ListHeaderComponent={
          <View style={styles.header}>
            <Text style={[type.largeTitle, { color: c.label }]}>Load</Text>
            <Text style={[type.subhead, { color: c.secondary }]}>
              {stops.length - pickups} stops · {pkgs} pkg · {stops.filter((s) => s.isOversized && !isPickup(s)).length} oversized
              {pickups ? ` · ${pickups} pickups` : ''}
              {failed ? ` · ${failed} not located` : ''}
            </Text>
            <Pressable
              style={pressed([styles.primary, { backgroundColor: optimized ? c.fill : c.accent }, (!stops.length || !!busy) && styles.disabled])}
              disabled={!stops.length || !!busy}
              onPress={optimize}
              accessibilityRole="button"
            >
              {busy ? (
                <>
                  <ActivityIndicator color={optimized ? c.label : c.onAccent} />
                  <Text style={[type.headline, { color: optimized ? c.label : c.onAccent }]}>{busy}</Text>
                </>
              ) : (
                <>
                  <SymbolView name="point.topleft.down.to.point.bottomright.curvepath" size={18} tintColor={optimized ? c.accent : c.onAccent} />
                  <Text style={[type.headline, { color: optimized ? c.accent : c.onAccent }]}>{optimized ? 'Re-optimize route' : 'Optimize route'}</Text>
                </>
              )}
            </Pressable>
            <View style={[styles.search, { backgroundColor: c.fill }]}>
              <SymbolView name="magnifyingglass" size={16} tintColor={c.secondary} />
              <TextInput
                style={[type.body, styles.flex, { color: c.label }]}
                value={query}
                onChangeText={setQuery}
                placeholder="Street, stop # or shelf"
                placeholderTextColor={c.secondary}
                clearButtonMode="while-editing"
                autoCorrect={false}
                returnKeyType="search"
                accessibilityLabel="Search load checklist"
              />
            </View>
          </View>
        }
        renderSectionHeader={({ section }) => (
          <View style={styles.sectionHead}>
            <Text style={[type.footnote, styles.flex, { color: c.secondary }]}>{section.title.toUpperCase()}</Text>
            <Text style={[type.footnote, { color: c.secondary }]}>
              {section.title === 'Pickups' ? section.data.length : section.data.reduce((n, s) => n + s.packageCount, 0) + ' pkg'}
            </Text>
          </View>
        )}
        renderItem={({ item, index, section }) => (
          <Pressable
            style={pressed([
              styles.row,
              { backgroundColor: item.geocodeFailed ? c.failedRow : c.card },
              index === 0 && styles.first,
              index === section.data.length - 1 && styles.last,
            ])}
            onPress={() => setEditing(item)}
            accessibilityRole="button"
            accessibilityHint="Edit stop"
          >
            <Text style={[type.headline, styles.seq, { color: tierColor(item, c) }]}>{optimized ? item.sequenceNumber : '•'}</Text>
            <View style={styles.flex}>
              <Text style={[type.body, { color: c.label }]} numberOfLines={1}>{item.rawAddress}</Text>
              <Text style={[type.footnote, { color: item.geocodeFailed || pickupNeedsWindow(item) ? c.red : c.secondary }]}>
                {isPickup(item)
                  ? item.windowStartMinutes == null
                    ? 'Pickup · set window'
                    : `Pickup ${formatMinutes(item.windowStartMinutes)}–${formatMinutes(item.commitTimeMinutes)}`
                  : `${formatMinutes(item.commitTimeMinutes)} · ${item.packageCount} pkg`}
                {item.geocodeFailed ? ' · not located, tap to fix' : ''}
              </Text>
            </View>
            {!isPickup(item) && (
              <Switch value={item.isOversized} onValueChange={() => toggleOversized(item)} accessibilityLabel={`Oversized ${item.rawAddress}`} />
            )}
          </Pressable>
        )}
        ItemSeparatorComponent={() => <View style={[styles.sep, { backgroundColor: c.separator }]} />}
        ListEmptyComponent={
          <Text style={[type.subhead, styles.empty, { color: c.secondary }]}>{stops.length ? 'No match.' : 'Scan or load stops on the Scan tab first.'}</Text>
        }
      />

      <StopEditModal
        stop={editing}
        isNew={false}
        onClose={() => setEditing(null)}
        onDelete={async (s) => {
          if (!session) return;
          const next = relayout(stops.filter((x) => x.id !== s.id));
          await replaceStops(session.id, next);
          setStops(next);
          setEditing(null);
        }}
        onSave={async (s) => {
          if (!session) return;
          await replaceStops(session.id, relayout(stops.map((x) => (x.id === s.id ? s : x))));
          setEditing(null);
          await reload();
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1 },
  list: { paddingHorizontal: 16, paddingBottom: 32 },
  header: { gap: 12, paddingTop: 8, marginBottom: 8 },
  primary: { flexDirection: 'row', gap: 10, minHeight: 52, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  disabled: { opacity: 0.4 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, minHeight: 40, borderRadius: 12 },
  sectionHead: { flexDirection: 'row', paddingHorizontal: 4, paddingTop: 20, paddingBottom: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 10, minHeight: 56 },
  first: { borderTopLeftRadius: 12, borderTopRightRadius: 12 },
  last: { borderBottomLeftRadius: 12, borderBottomRightRadius: 12 },
  sep: { height: StyleSheet.hairlineWidth, marginLeft: 60 },
  seq: { width: 32, fontVariant: ['tabular-nums'] },
  empty: { textAlign: 'center', marginTop: 32 },
});
