import { useCallback, useState } from 'react';
import { Alert, FlatList, Keyboard, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { createStop, formatMinutes, pickupNeedsWindow, RouteSession, RouteStop, StopKind } from '../../src/types/models';
import { parseManifestText } from '../../src/services/forgeOcrParser';
import { mergeScanned } from '../../src/services/captureMerge';
import { getActiveSession, listStops, replaceStops, startNewSession } from '../../src/db/repositories';
import { relayout } from '../../src/services/shelfAssigner';
import { buildSampleDorvalManifest } from '../../src/data/sampleDorvalManifest';
import { StopEditModal } from '../../src/components/StopEditModal';
import { SymbolView } from 'expo-symbols';
import { pressed, tierColor, type, useTheme } from '../../src/ui/theme';

// Dedup key for an already-stored stop (civic + unit come from re-parsing its raw address).

export default function ScanScreen() {
  const c = useTheme();
  const [session, setSession] = useState<RouteSession | null>(null);
  const [stops, setStops] = useState<RouteStop[]>([]);
  const [pasted, setPasted] = useState('');
  // Forge lists pickups in their own tab with identical cards: the driver says which tab this paste is from.
  const [kind, setKind] = useState<StopKind>('delivery');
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
    const { stops: next, added } = mergeScanned(stops, parsed, kind, session.id);
    await replaceStops(session.id, next);
    setStops(next);
    setPasted('');
    if (added) await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    else Alert.alert(kind === 'delivery' ? 'No new stops' : 'No new pickups', `All ${parsed.length} parsed stops were already captured.`);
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

      <View style={[styles.segments, { backgroundColor: c.fill }]} accessibilityRole="tablist">
        {(['delivery', 'pickup'] as const).map((k) => (
          <Pressable
            key={k}
            style={[styles.segment, kind === k && { backgroundColor: c.card }]}
            onPress={() => setKind(k)}
            accessibilityRole="tab"
            accessibilityState={{ selected: kind === k }}
          >
            <Text style={[type.subhead, { color: c.label, fontWeight: kind === k ? '600' : '400' }]}>{k === 'delivery' ? 'Deliveries' : 'Pickups'}</Text>
          </Pressable>
        ))}
      </View>

      <View style={[styles.card, { backgroundColor: c.card }]}>
        <TextInput
          style={[type.body, styles.paste, { color: c.label }]}
          value={pasted}
          onChangeText={setPasted}
          placeholder={
            kind === 'delivery'
              ? 'Paste or scan the Forge list…\n1234 Boul. St-Jean, Pointe-Claire 10:30 2 PKG'
              : 'Paste or scan the Forge pickups tab…\n13:00 - 16:00\n55 Ave Avro, Pointe-Claire'
          }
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
          <Text style={[type.headline, { color: c.onAccent }]}>{kind === 'delivery' ? 'Add stops' : 'Add pickups'}</Text>
        </Pressable>
      </View>
      <Text style={[type.footnote, styles.hint, { color: c.secondary }]}>
        In the box, long-press → Scan Text and aim at the Forge screen, or paste Live Text from the Camera app.
      </Text>

      <View style={styles.pills}>
        <Pressable
          style={pressed([styles.pill, { backgroundColor: c.fill }])}
          onPress={() => session && setEditing({ stop: createStop(session.id, { rawAddress: '', normalizedAddress: '', kind }), isNew: true })}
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
            {item.kind === 'pickup' ? (
              pickupNeedsWindow(item) ? (
                <Text style={[type.subhead, styles.meta, { color: c.red }]}>PU · set window</Text>
              ) : (
                <Text style={[type.subhead, styles.meta, { color: c.secondary }]}>
                  PU {formatMinutes(item.windowStartMinutes!)}–{formatMinutes(item.commitTimeMinutes)}
                </Text>
              )
            ) : (
              <Text style={[type.subhead, styles.meta, { color: c.secondary }]}>
                {formatMinutes(item.commitTimeMinutes)} · {item.packageCount}
                {item.isOversized ? ' · Big' : ''}
              </Text>
            )}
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
  segments: { flexDirection: 'row', borderRadius: 9, padding: 2 },
  segment: { flex: 1, minHeight: 36, borderRadius: 7, alignItems: 'center', justifyContent: 'center' },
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
