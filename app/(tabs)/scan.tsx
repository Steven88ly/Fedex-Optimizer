import { useCallback, useState } from 'react';
import { Alert, FlatList, Keyboard, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { createStop, formatMinutes, RouteSession, RouteStop } from '../../src/types/models';
import { fillsCutCity, isSameStop, parseManifestText, parseRow } from '../../src/services/forgeOcrParser';
import { getActiveSession, listStops, replaceStops, startNewSession } from '../../src/db/repositories';
import { relayout } from '../../src/services/shelfAssigner';
import { buildSampleDorvalManifest } from '../../src/data/sampleDorvalManifest';
import { StopEditModal } from '../../src/components/StopEditModal';
import { SymbolView } from 'expo-symbols';
import { pressed, tierColor, type, useTheme } from '../../src/ui/theme';

// Dedup key for an already-stored stop (civic + unit come from re-parsing its raw address).
const keyOf = (s: RouteStop) => parseRow(s.rawAddress) ?? { normalizedAddress: s.normalizedAddress, civicNumber: '', unit: null };

export default function ScanScreen() {
  const c = useTheme();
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
    Keyboard.dismiss();
    const parsed = parseManifestText(pasted);
    if (!parsed.length) return Alert.alert('No stops found', 'Each line needs a civic number and a street (Rue, Boul, Ave, Ch, …).');
    const next = [...stops];
    const keys = next.map(keyOf); // parsed once: re-parsing per comparison froze big pastes
    let added = 0;
    for (const p of parsed) {
      const idx = keys.findIndex((k) => isSameStop(k, p));
      if (idx === -1) {
        next.push(createStop(session.id, p));
        keys.push(p);
        added++;
      } else {
        const e = next[idx]!;
        const commitTimeMinutes = Math.min(e.commitTimeMinutes, p.commitTimeMinutes);
        const cityFilled = fillsCutCity(keys[idx]!, p);
        if (cityFilled) keys[idx] = p;
        next[idx] = {
          ...e,
          // City was cut off the stored frame: take the full address (and re-geocode it, like an edit does).
          ...(cityFilled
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

  const header = (
    // Multiline paste box: Return adds a line, so a tap outside is the way to put the keyboard away.
    <Pressable onPress={Keyboard.dismiss} accessible={false} style={styles.header}>
      <View style={styles.titleRow}>
        <Text style={[type.largeTitle, styles.flex, { color: c.label }]}>Scan</Text>
        <Pressable onPress={newShift} hitSlop={12} accessibilityRole="button">
          <Text style={[type.body, { color: c.blue }]}>New shift</Text>
        </Pressable>
      </View>
      <Text style={[type.title2, styles.count, { color: c.label }]} accessibilityLiveRegion="polite">
        {stops.length} <Text style={{ color: c.secondary }}>{stops.length === 1 ? 'stop' : 'stops'} captured</Text>
      </Text>

      <View style={[styles.card, { backgroundColor: c.card }]}>
        <TextInput
          style={[type.body, styles.paste, { color: c.label }]}
          value={pasted}
          onChangeText={setPasted}
          placeholder={'Paste or scan the Forge list…\n1234 Boul. St-Jean, Pointe-Claire 10:30 2 PKG'}
          placeholderTextColor={c.secondary}
          multiline
          accessibilityLabel="Pasted Forge manifest text"
        />
        <Pressable
          style={pressed([styles.primary, { backgroundColor: c.accent }, !pasted.trim() && styles.disabled])}
          disabled={!pasted.trim()}
          onPress={ingestText}
          accessibilityRole="button"
        >
          <Text style={[type.headline, { color: c.onAccent }]}>Add stops</Text>
        </Pressable>
      </View>
      <Text style={[type.footnote, styles.hint, { color: c.secondary }]}>
        In the box, long-press → Scan Text and aim at the Forge screen, or paste Live Text from the Camera app.
      </Text>

      <View style={styles.pills}>
        <Pressable
          style={pressed([styles.pill, { backgroundColor: c.fill }])}
          onPress={() => session && setEditing({ stop: createStop(session.id, { rawAddress: '', normalizedAddress: '' }), isNew: true })}
          accessibilityRole="button"
        >
          <SymbolView name="plus" size={15} tintColor={c.blue} />
          <Text style={[type.subhead, { color: c.blue }]}>Add manually</Text>
        </Pressable>
        <Pressable style={pressed([styles.pill, { backgroundColor: c.fill }])} onPress={loadSample} accessibilityRole="button">
          <SymbolView name="shippingbox" size={15} tintColor={c.blue} />
          <Text style={[type.subhead, { color: c.blue }]}>Sample route (25)</Text>
        </Pressable>
      </View>
      {stops.length > 0 && <Text style={[type.footnote, styles.section, { color: c.secondary }]}>CAPTURED</Text>}
    </Pressable>
  );

  return (
    <View style={[styles.screen, { backgroundColor: c.bg }]}>
      <FlatList
        data={stops}
        keyExtractor={(s) => s.id}
        ListHeaderComponent={header}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.list}
        renderItem={({ item, index }) => (
          <Pressable
            style={pressed([
              styles.item,
              { backgroundColor: c.card },
              index === 0 && styles.first,
              index === stops.length - 1 && styles.last,
            ])}
            onPress={() => setEditing({ stop: item, isNew: false })}
            accessibilityRole="button"
            accessibilityHint="Edit stop"
          >
            <View style={[styles.dot, { backgroundColor: tierColor(item, c) }]} />
            <Text style={[type.body, styles.flex, { color: c.label }]} numberOfLines={1}>{item.rawAddress}</Text>
            <Text style={[type.subhead, styles.meta, { color: c.secondary }]}>
              {formatMinutes(item.commitTimeMinutes)} · {item.packageCount}
              {item.isOversized ? ' · Big' : ''}
            </Text>
          </Pressable>
        )}
        ItemSeparatorComponent={() => <View style={[styles.sep, { backgroundColor: c.separator }]} />}
        ListEmptyComponent={<Text style={[type.subhead, styles.empty, { color: c.secondary }]}>No stops yet. Paste the Forge list above, or try the sample route.</Text>}
      />

      <StopEditModal
        stop={editing?.stop ?? null}
        isNew={editing?.isNew ?? false}
        onClose={() => setEditing(null)}
        onDelete={async (s) => {
          if (!session) return;
          await replaceStops(session.id, relayout(stops.filter((x) => x.id !== s.id)));
          setEditing(null);
          await reload();
        }}
        onSave={async (s) => {
          if (!session) return;
          const next = editing?.isNew ? [...stops, s] : stops.map((x) => (x.id === s.id ? s : x));
          await replaceStops(session.id, relayout(next));
          setEditing(null);
          await reload();
          if (editing?.isNew) await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1 },
  list: { paddingHorizontal: 16, paddingBottom: 32 },
  header: { gap: 12, paddingTop: 8 },
  titleRow: { flexDirection: 'row', alignItems: 'center' },
  count: { fontVariant: ['tabular-nums'], marginTop: -6 },
  card: { borderRadius: 16, padding: 12, gap: 10 },
  paste: { minHeight: 96, maxHeight: 180, textAlignVertical: 'top', paddingHorizontal: 4 },
  primary: { minHeight: 48, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  disabled: { opacity: 0.35 },
  hint: { paddingHorizontal: 4, marginTop: -4 },
  pills: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, minHeight: 40, borderRadius: 20 },
  section: { marginTop: 12, marginBottom: -4, paddingHorizontal: 4 },
  item: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, minHeight: 50 },
  first: { borderTopLeftRadius: 12, borderTopRightRadius: 12, marginTop: 12 },
  last: { borderBottomLeftRadius: 12, borderBottomRightRadius: 12 },
  sep: { height: StyleSheet.hairlineWidth, marginLeft: 36 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  meta: { fontVariant: ['tabular-nums'] },
  empty: { textAlign: 'center', marginTop: 32, paddingHorizontal: 24 },
});
