import { useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { RouteStop, StopIntel, formatMinutes } from '../types/models';
import { commitBucket } from '../services/commitRouteOptimizer';

export const TIER_COLORS = { 1: '#D32F2F', 2: '#F57C00', 3: '#1565C0' } as const;

export function tierColor(stop: RouteStop): string {
  return TIER_COLORS[commitBucket(stop.commitTimeMinutes)];
}

function destination(stop: RouteStop): string {
  return stop.latitude != null && stop.longitude != null
    ? `${stop.latitude},${stop.longitude}`
    : encodeURIComponent(`${stop.rawAddress}, QC`);
}

export async function openNavigation(stop: RouteStop, app: 'apple' | 'google'): Promise<void> {
  const d = destination(stop);
  if (app === 'apple') return Linking.openURL(`maps://?daddr=${d}&dirflg=d`);
  // Google Maps app if installed, otherwise its universal web link.
  await Linking.openURL(`comgooglemaps://?daddr=${d}&directionsmode=driving`).catch(() =>
    Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${d}&travelmode=driving`),
  );
}

interface Props {
  stop: RouteStop;
  intel?: StopIntel;
  onToggleDelivered: (stop: RouteStop) => void;
  onSaveNote: (stop: RouteStop, text: string) => void;
  onEditNote: (stop: RouteStop) => void;
}

export function StopRowCard({ stop, intel, onToggleDelivered, onSaveNote, onEditNote }: Props) {
  const [note, setNote] = useState('');
  const color = tierColor(stop);

  return (
    <View style={[styles.card, stop.isDelivered && styles.delivered]}>
      <View style={styles.header}>
        <View style={[styles.badge, { backgroundColor: color }]}>
          <Text style={styles.badgeText}>{stop.sequenceNumber}</Text>
        </View>
        <View style={styles.flex}>
          <Text style={styles.addr}>{stop.rawAddress}</Text>
          <Text style={styles.meta}>
            Commit {formatMinutes(stop.commitTimeMinutes)} · {stop.packageCount} pkg · {stop.shelfZone}
            {stop.geocodeFailed ? ' · ⚠ not located' : ''}
          </Text>
        </View>
      </View>

      {intel && (
        <Pressable style={styles.intel} onPress={() => onEditNote(stop)} accessibilityRole="button" accessibilityLabel={`Drop note: ${intel.noteText}. Tap to edit`}>
          <Text style={styles.intelText}>📍 {intel.noteText}</Text>
        </Pressable>
      )}

      <View style={styles.actions}>
        <Pressable style={styles.action} onPress={() => openNavigation(stop, 'apple')} accessibilityRole="button">
          <Text style={styles.actionText}>Apple Maps</Text>
        </Pressable>
        <Pressable style={styles.action} onPress={() => openNavigation(stop, 'google')} accessibilityRole="button">
          <Text style={styles.actionText}>Google Maps</Text>
        </Pressable>
        <Pressable style={[styles.action, stop.isDelivered ? styles.undo : styles.done]} onPress={() => onToggleDelivered(stop)} accessibilityRole="button">
          <Text style={[styles.actionText, styles.white]}>{stop.isDelivered ? 'Undo' : 'Delivered'}</Text>
        </Pressable>
      </View>

      <TextInput
        style={styles.noteInput}
        value={note}
        onChangeText={setNote}
        placeholder={intel ? 'Replace note…' : 'Add gate code / dock / hours…'}
        returnKeyType="done"
        accessibilityLabel="Quick add drop note"
        onSubmitEditing={() => {
          if (!note.trim()) return;
          onSaveNote(stop, note);
          setNote('');
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: '#fff', borderRadius: 10, padding: 12, marginHorizontal: 10, marginVertical: 5, gap: 8, shadowOpacity: 0.08, shadowRadius: 4, shadowOffset: { width: 0, height: 1 } },
  delivered: { opacity: 0.5 },
  header: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  badge: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  badgeText: { color: '#fff', fontWeight: '800' },
  flex: { flex: 1 },
  addr: { fontSize: 16, fontWeight: '600' },
  meta: { color: '#555', fontSize: 12, marginTop: 2 },
  intel: { backgroundColor: '#FFEB3B', borderLeftWidth: 5, borderLeftColor: '#000', padding: 8, borderRadius: 4 },
  intelText: { color: '#000', fontWeight: '800', fontSize: 15 },
  actions: { flexDirection: 'row', gap: 8 },
  action: { flex: 1, backgroundColor: '#eee', paddingVertical: 8, borderRadius: 6, alignItems: 'center' },
  actionText: { fontWeight: '600', color: '#333' },
  done: { backgroundColor: '#2E7D32' },
  undo: { backgroundColor: '#757575' },
  white: { color: '#fff' },
  noteInput: { borderWidth: 1, borderColor: '#ddd', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 6, fontSize: 14 },
});
