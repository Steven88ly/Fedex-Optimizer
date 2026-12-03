import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, FlatList, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import MapView, { Marker } from 'react-native-maps';
import { DORVAL_STATION, RouteSession, RouteStop, StopIntel } from '../../src/types/models';
import { paceMetrics } from '../../src/services/paceMetrics';
import { findIntelForStops, getActiveSession, listStops, saveIntel, saveStop } from '../../src/db/repositories';
import { StopRowCard, tierColor } from '../../src/components/StopRowCard';
import { StopIntelModal } from '../../src/components/StopIntelModal';

export default function RouteScreen() {
  const [session, setSession] = useState<RouteSession | null>(null);
  const [stops, setStops] = useState<RouteStop[]>([]);
  const [intel, setIntel] = useState<Record<string, StopIntel>>({});
  const [noteFor, setNoteFor] = useState<RouteStop | null>(null);
  const [now, setNow] = useState(Date.now());

  const reload = useCallback(async () => {
    const s = await getActiveSession();
    const list = await listStops(s.id);
    setSession(s);
    setStops(list);
    setIntel(await findIntelForStops(list));
  }, []);

  useFocusEffect(
    useCallback(() => {
      reload().catch((e) => Alert.alert('Database error', String(e)));
    }, [reload]),
  );

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const toggleDelivered = async (stop: RouteStop) => {
    const updated = { ...stop, isDelivered: !stop.isDelivered, deliveredAt: stop.isDelivered ? null : new Date().toISOString() };
    await saveStop(updated);
    setStops((prev) => prev.map((s) => (s.id === stop.id ? updated : s)));
    setNow(Date.now());
  };

  const writeNote = async (stop: RouteStop, text: string) => {
    await saveIntel(stop, text, intel[stop.id]);
    setNoteFor(null);
    setIntel(await findIntelForStops(stops));
  };

  const pace = useMemo(() => paceMetrics(stops.map((s) => s.deliveredAt), stops.length, now), [stops, now]);
  const routed = stops.length > 0 && stops.every((s) => s.sequenceNumber > 0);
  const delivered = stops.filter((s) => s.isDelivered).length;
  const located = (routed ? stops : []).filter((s): s is RouteStop & { latitude: number; longitude: number } => s.latitude != null && s.longitude != null);
  const finish = pace.estimatedFinish ? new Date(pace.estimatedFinish).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';

  return (
    <View style={styles.screen}>
      <MapView
        style={styles.map}
        initialRegion={{ ...DORVAL_STATION, latitudeDelta: 0.15, longitudeDelta: 0.2 }}
        showsUserLocation
        accessibilityLabel="Route map"
      >
        <Marker coordinate={DORVAL_STATION} title="Dorval Station (YUL)" pinColor="#4D148C" />
        {located.map((s) => (
          <Marker key={s.id} coordinate={{ latitude: s.latitude, longitude: s.longitude }} title={`#${s.sequenceNumber} ${s.rawAddress}`} tracksViewChanges={false}>
            <View style={[styles.pin, { backgroundColor: tierColor(s) }, s.isDelivered && styles.pinDone]}>
              <Text style={styles.pinText}>{s.sequenceNumber}</Text>
            </View>
          </Marker>
        ))}
      </MapView>

      <View style={styles.pace}>
        <Text style={styles.paceText}>{delivered}/{stops.length} done</Text>
        <Text style={styles.paceText}>{pace.stopsPerHour != null ? `${pace.stopsPerHour.toFixed(1)} SPH` : '— SPH'}</Text>
        <Text style={styles.paceText}>Finish ≈ {finish}</Text>
      </View>

      <FlatList
        data={routed ? stops : []}
        keyExtractor={(s) => s.id}
        renderItem={({ item }) => (
          <StopRowCard stop={item} intel={intel[item.id]} onToggleDelivered={toggleDelivered} onSaveNote={writeNote} onEditNote={setNoteFor} />
        )}
        ListEmptyComponent={<Text style={styles.empty}>{!session ? 'Loading…' : stops.length ? 'Route is out of date — tap Optimize Route on the Load tab.' : 'No route yet — scan stops, then optimize on the Load tab.'}</Text>}
      />

      <StopIntelModal stop={noteFor} initialText={noteFor ? intel[noteFor.id]?.noteText ?? '' : ''} onSave={writeNote} onClose={() => setNoteFor(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f4f4f6' },
  map: { height: '40%' },
  pin: { minWidth: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center', borderWidth: 2, borderColor: '#fff', paddingHorizontal: 4 },
  pinDone: { opacity: 0.35 },
  pinText: { color: '#fff', fontWeight: '800', fontSize: 12 },
  pace: { flexDirection: 'row', justifyContent: 'space-around', backgroundColor: '#4D148C', paddingVertical: 8 },
  paceText: { color: '#fff', fontWeight: '700' },
  empty: { textAlign: 'center', color: '#888', marginTop: 24 },
});
