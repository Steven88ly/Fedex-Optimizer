import { useCallback, useState } from 'react';
import { Alert, FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { createStop, formatMinutes, RouteSession, RouteStop } from '../../src/types/models';
import { fillsCutCity, isSameStop, parseManifestText, parseRow } from '../../src/services/forgeOcrParser';
import { getActiveSession, listStops, replaceStops, startNewSession } from '../../src/db/repositories';
import { assignShelves } from '../../src/services/shelfAssigner';
import { buildSampleDorvalManifest } from '../../src/data/sampleDorvalManifest';
import { StopEditModal } from '../../src/components/StopEditModal';
import { tierColor } from '../../src/components/StopRowCard';

// Dedup key for an already-stored stop (civic + unit come from re-parsing its raw address).
const keyOf = (s: RouteStop) => parseRow(s.rawAddress) ?? { normalizedAddress: s.normalizedAddress, civicNumber: '', unit: null };

export default function ScanScreen() {
  const [session, setSession] = useState<RouteSession | null>(null);
  const [stops, setStops] = useState<RouteStop[]>([]);
  const [pasted, setPasted] = useState('');
  const [editing, setEditing] = useState<{ stop: RouteStop; isNew: boolean } | null>(null);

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

  /** Merge parsed rows; haptic + badge bump only when net-new stops lock in. */
  const ingestText = async () => {
    if (!session) return;
    const parsed = parseManifestText(pasted);
    if (!parsed.length) return Alert.alert('No stops found', 'Each line needs a civic number and a street (Rue, Boul, Ave, Ch, …).');
    const next = [...stops];
    let added = 0;
    for (const p of parsed) {
      const idx = next.findIndex((e) => isSameStop(keyOf(e), p));
      if (idx === -1) {
        next.push(createStop(session.id, p));
        added++;
      } else {
        const e = next[idx]!;
        const commitTimeMinutes = Math.min(e.commitTimeMinutes, p.commitTimeMinutes);
        next[idx] = {
          ...e,
          // City was cut off the stored frame: take the full address (and re-geocode it, like an edit does).
          ...(fillsCutCity(keyOf(e), p)
            ? { rawAddress: p.rawAddress, normalizedAddress: p.normalizedAddress, latitude: null, longitude: null, geocodeFailed: false, sequenceNumber: 0 }
            : {}),
          commitTimeMinutes,
          packageCount: Math.max(e.packageCount, p.packageCount),
          // A rescan that tightens the deadline (missed time → 10:30) invalidates the routed order.
          ...(commitTimeMinutes !== e.commitTimeMinutes ? { sequenceNumber: 0 } : {}),
        };
      }
    }
    await replaceStops(session.id, next);
    setStops(next);
    setPasted('');
    if (added) await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    else Alert.alert('No new stops', `All ${parsed.length} parsed stops were already captured.`);
  };

  const loadSample = () =>
    Alert.alert('Load sample manifest?', 'Replaces the current stop list with 25 Dorval-area stops.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Load',
        onPress: async () => {
          if (!session) return;
          const sample = buildSampleDorvalManifest(session.id);
          await replaceStops(session.id, sample);
          setStops(sample);
          await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        },
      },
    ]);

  const newShift = () =>
    Alert.alert('Start new shift?', 'Clears the current stop list. Drop notes are kept.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'New shift', style: 'destructive', onPress: async () => { await startNewSession(); await reload(); } },
    ]);

  return (
    <View style={styles.screen}>
      <View style={styles.badgeRow}>
        <Text style={styles.badge} accessibilityLiveRegion="polite">{stops.length} Stops Captured</Text>
        <Pressable onPress={newShift} accessibilityRole="button"><Text style={styles.link}>New shift</Text></Pressable>
      </View>

      <Pressable style={styles.sampleBtn} onPress={loadSample} accessibilityRole="button">
        <Text style={styles.sampleText}>Load Sample Dorval Manifest (25 Stops)</Text>
      </Pressable>

      <Text style={styles.hint}>
        Live frame OCR needs a dev build. In Expo Go: long-press the box below → Scan Text and aim at the Forge screen, or copy from the Camera app's Live Text and paste.
      </Text>
      <TextInput
        style={styles.paste}
        value={pasted}
        onChangeText={setPasted}
        placeholder={'1234 Boul. St-Jean, Pointe-Claire 10:30 2 PKG\n455 Boul. Fénelon EOD'}
        multiline
        accessibilityLabel="Pasted Forge manifest text"
      />
      <View style={styles.row}>
        <Pressable style={[styles.btn, !pasted.trim() && styles.disabled]} disabled={!pasted.trim()} onPress={ingestText} accessibilityRole="button">
          <Text style={styles.btnText}>Parse stops</Text>
        </Pressable>
        <Pressable
          style={[styles.btn, styles.secondary]}
          onPress={() => session && setEditing({ stop: createStop(session.id, { rawAddress: '', normalizedAddress: '' }), isNew: true })}
          accessibilityRole="button"
        >
          <Text style={styles.secondaryText}>+ Add manually</Text>
        </Pressable>
      </View>

      <FlatList
        data={stops}
        keyExtractor={(s) => s.id}
        renderItem={({ item }) => (
          <Pressable style={styles.item} onPress={() => setEditing({ stop: item, isNew: false })} accessibilityRole="button" accessibilityHint="Edit stop">
            <View style={[styles.dot, { backgroundColor: tierColor(item) }]} />
            <Text style={styles.itemAddr} numberOfLines={1}>{item.rawAddress}</Text>
            <Text style={styles.itemMeta}>{formatMinutes(item.commitTimeMinutes)} · {item.packageCount}📦{item.isOversized ? ' ⬛' : ''}</Text>
          </Pressable>
        )}
        ListEmptyComponent={<Text style={styles.empty}>No stops yet.</Text>}
      />

      <StopEditModal
        stop={editing?.stop ?? null}
        isNew={editing?.isNew ?? false}
        onClose={() => setEditing(null)}
        onDelete={async (s) => {
          if (!session) return;
          // Same as the Load tab: a routed list is renumbered and its shelf bands rebalanced.
          const rest = stops.filter((x) => x.id !== s.id);
          const routed = rest.length > 0 && rest.every((x) => x.sequenceNumber > 0);
          await replaceStops(session.id, routed ? assignShelves(rest.map((x, i) => ({ ...x, sequenceNumber: i + 1 }))) : rest);
          setEditing(null);
          await reload();
        }}
        onSave={async (s) => {
          if (!session) return;
          const next = editing?.isNew ? [...stops, s] : stops.map((x) => (x.id === s.id ? s : x));
          // An oversized flip must move the stop to/from Rear-Floor and rebalance the bands (Load tab does the same).
          await replaceStops(session.id, next.every((x) => x.sequenceNumber > 0) ? assignShelves(next) : next);
          setEditing(null);
          await reload();
          if (editing?.isNew) await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f4f4f6', padding: 12, gap: 8 },
  badgeRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  badge: { backgroundColor: '#FF6600', color: '#fff', fontWeight: '800', fontSize: 16, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 16, overflow: 'hidden' },
  link: { color: '#4D148C', fontWeight: '600' },
  sampleBtn: { backgroundColor: '#4D148C', padding: 14, borderRadius: 10, alignItems: 'center' },
  sampleText: { color: '#fff', fontWeight: '800', fontSize: 16 },
  hint: { color: '#666', fontSize: 12 },
  paste: { backgroundColor: '#fff', borderRadius: 8, borderWidth: 1, borderColor: '#ddd', padding: 10, minHeight: 80, maxHeight: 140, textAlignVertical: 'top' },
  row: { flexDirection: 'row', gap: 8 },
  btn: { flex: 1, backgroundColor: '#4D148C', padding: 10, borderRadius: 8, alignItems: 'center' },
  btnText: { color: '#fff', fontWeight: '600' },
  disabled: { opacity: 0.4 },
  secondary: { backgroundColor: '#e3e3e8' },
  secondaryText: { color: '#333', fontWeight: '600' },
  item: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#fff', padding: 10, borderRadius: 8, marginTop: 6 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  itemAddr: { flex: 1, fontSize: 15 },
  itemMeta: { color: '#555', fontSize: 13 },
  empty: { textAlign: 'center', color: '#888', marginTop: 24 },
});
