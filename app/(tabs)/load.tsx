import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, FlatList, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { formatMinutes, RouteSession, RouteStop } from '../../src/types/models';
import { consolidateStops, optimizeRoute } from '../../src/services/commitRouteOptimizer';
import { assignShelves, filterChecklist } from '../../src/services/shelfAssigner';
import { geocodeBatch } from '../../src/services/montrealGeocoder';
import { getActiveSession, getCachedCoords, listStops, putCachedCoords, replaceStops } from '../../src/db/repositories';
import { StopEditModal } from '../../src/components/StopEditModal';
import { tierColor } from '../../src/components/StopRowCard';

const cache = { get: getCachedCoords, put: putCachedCoords };

export default function LoadScreen() {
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
      setBusy('Geocoding…');
      const merged = consolidateStops(stops);
      const missing = merged.filter((s) => s.latitude == null);
      const coords = await geocodeBatch(missing, cache, { onProgress: (d, t) => setBusy(`Geocoding ${d}/${t}…`) });
      const located = merged.map((s) => {
        if (s.latitude != null) return { ...s, geocodeFailed: false };
        const c = coords.get(s.normalizedAddress);
        return c ? { ...s, ...c, geocodeFailed: false } : { ...s, geocodeFailed: true };
      });
      setBusy('Optimizing…');
      // Mid-shift re-optimize plans the remaining stops from now, not from the 09:00 departure.
      const t = new Date();
      const route = optimizeRoute(located, located.some((s) => s.isDelivered) ? { startMinutes: t.getHours() * 60 + t.getMinutes() } : {});
      const final = assignShelves(route.stops);
      await replaceStops(session.id, final);
      setStops(final);
      const failed = final.filter((s) => s.geocodeFailed).length;
      const notes = [
        stops.length !== merged.length && `${stops.length - merged.length} duplicate addresses merged.`,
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
    const next = assignShelves(stops.map((s) => (s.id === stop.id ? { ...s, isOversized: !s.isOversized } : s)));
    await replaceStops(session.id, next);
    setStops(next);
  };

  const visible = useMemo(() => filterChecklist(stops, query), [stops, query]);
  // sequenceNumber 0 = captured but not yet routed (any new scan invalidates the route).
  const optimized = stops.length > 0 && stops.every((s) => s.sequenceNumber > 0);

  return (
    <View style={styles.screen}>
      <Pressable style={[styles.optimize, (!stops.length || !!busy) && styles.disabled]} disabled={!stops.length || !!busy} onPress={optimize} accessibilityRole="button">
        {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.optimizeText}>Optimize Route ({stops.length} stops)</Text>}
      </Pressable>
      {busy && <Text style={styles.busy}>{busy}</Text>}

      <TextInput
        style={styles.search}
        value={query}
        onChangeText={setQuery}
        placeholder="Search street, stop # or shelf…"
        clearButtonMode="while-editing"
        autoCorrect={false}
        accessibilityLabel="Search load checklist"
      />

      <FlatList
        data={visible}
        keyExtractor={(s) => s.id}
        renderItem={({ item }) => (
          <Pressable style={[styles.row, item.geocodeFailed && styles.failed]} onPress={() => setEditing(item)} accessibilityRole="button" accessibilityHint="Edit stop">
            <Text style={[styles.seq, { color: tierColor(item) }]}>{optimized ? `#${item.sequenceNumber}` : '•'}</Text>
            <View style={styles.flex}>
              <Text style={styles.addr} numberOfLines={1}>{item.rawAddress}</Text>
              <Text style={styles.meta}>
                {optimized ? item.shelfZone : '—'} · {formatMinutes(item.commitTimeMinutes)} · {item.packageCount} pkg
                {item.geocodeFailed ? ' · NOT LOCATED' : ''}
              </Text>
            </View>
            <Text style={styles.small}>Big</Text>
            <Switch value={item.isOversized} onValueChange={() => toggleOversized(item)} accessibilityLabel={`Oversized ${item.rawAddress}`} />
          </Pressable>
        )}
        ListEmptyComponent={<Text style={styles.empty}>{stops.length ? 'No match.' : 'Scan or load stops on the Scan tab first.'}</Text>}
      />

      <StopEditModal
        stop={editing}
        isNew={false}
        onClose={() => setEditing(null)}
        onDelete={async (s) => {
          if (!session) return;
          const rest = stops.filter((x) => x.id !== s.id);
          const next = optimized ? assignShelves(rest.map((x, i) => ({ ...x, sequenceNumber: i + 1 }))) : rest;
          await replaceStops(session.id, next);
          setStops(next);
          setEditing(null);
        }}
        onSave={async (s) => {
          if (!session) return;
          const next = stops.map((x) => (x.id === s.id ? s : x));
          // An oversized flip must move the stop to/from Rear-Floor and rebalance the bands, like the row Switch.
          await replaceStops(session.id, next.every((x) => x.sequenceNumber > 0) ? assignShelves(next) : next);
          setEditing(null);
          await reload();
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f4f4f6', padding: 12, gap: 8 },
  optimize: { backgroundColor: '#FF6600', padding: 16, borderRadius: 10, alignItems: 'center' },
  optimizeText: { color: '#fff', fontWeight: '800', fontSize: 17 },
  disabled: { opacity: 0.5 },
  busy: { textAlign: 'center', color: '#555' },
  search: { backgroundColor: '#fff', borderRadius: 8, borderWidth: 1, borderColor: '#ddd', padding: 10, fontSize: 16 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#fff', padding: 10, borderRadius: 8, marginTop: 6 },
  failed: { backgroundColor: '#FFCDD2', borderWidth: 1, borderColor: '#C62828' },
  seq: { fontWeight: '800', fontSize: 16, width: 40 },
  flex: { flex: 1 },
  addr: { fontSize: 15, fontWeight: '600' },
  meta: { color: '#555', fontSize: 12, marginTop: 2 },
  small: { fontSize: 11, color: '#777' },
  empty: { textAlign: 'center', color: '#888', marginTop: 24 },
});
