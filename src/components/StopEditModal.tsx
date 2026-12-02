import { useEffect, useState } from 'react';
import { Alert, Modal, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { DEFAULT_COMMIT_MINUTES, RouteStop, formatMinutes } from '../types/models';
import { normalizeAddress, parseCommitTime } from '../services/forgeOcrParser';

interface Props {
  /** Stop being edited, or a fresh stop for "add manually". null hides the modal. */
  stop: RouteStop | null;
  isNew: boolean;
  onSave: (stop: RouteStop) => void;
  onDelete: (stop: RouteStop) => void;
  onClose: () => void;
}

/** Fix OCR typos, adjust commit time / package count, add or delete a stop. */
export function StopEditModal({ stop, isNew, onSave, onDelete, onClose }: Props) {
  const [address, setAddress] = useState('');
  const [commit, setCommit] = useState('');
  const [pkgs, setPkgs] = useState('1');
  const [oversized, setOversized] = useState(false);

  useEffect(() => {
    if (!stop) return;
    setAddress(stop.rawAddress);
    setCommit(formatMinutes(stop.commitTimeMinutes));
    setPkgs(String(stop.packageCount));
    setOversized(stop.isOversized);
  }, [stop]);

  const save = () => {
    if (!stop) return;
    const raw = address.trim().replace(/\s+/g, ' ');
    if (!/\d/.test(raw) || raw.length < 5) return Alert.alert('Address needed', 'Enter a civic number and street.');
    // Typed "1030"/"10" mean 10:30/10:00 here; the OCR parser can't read bare digits as time (they're civic numbers).
    const typed = commit.trim().replace(/^(\d{1,2})(\d{2})?$/, (_, h: string, m?: string) => `${h}:${m ?? '00'}`);
    // Blank = default 20:00; anything else must parse, or a 10:30 priority would silently become EOD.
    const commitTimeMinutes = typed ? parseCommitTime(typed, NaN) : DEFAULT_COMMIT_MINUTES;
    if (Number.isNaN(commitTimeMinutes)) return Alert.alert('Commit time?', 'Use 10:30, 17:00, 5 PM, 17h or EOD.');
    const count = Number.parseInt(pkgs, 10);
    const addressChanged = raw !== stop.rawAddress;
    onSave({
      ...stop,
      rawAddress: raw,
      normalizedAddress: normalizeAddress(raw),
      commitTimeMinutes,
      packageCount: Number.isFinite(count) && count > 0 ? count : 1,
      isOversized: oversized,
      // A corrected address must be re-geocoded on the next optimize.
      ...(addressChanged ? { latitude: null, longitude: null, geocodeFailed: false } : {}),
      // New address/commit invalidates the route order; the Route tab then asks to re-optimize.
      ...(addressChanged || commitTimeMinutes !== stop.commitTimeMinutes ? { sequenceNumber: 0 } : {}),
    });
  };

  return (
    <Modal visible={!!stop} animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <Text style={styles.title}>{isNew ? 'Add stop' : 'Edit stop'}</Text>
          <Text style={styles.label}>Address</Text>
          <TextInput style={styles.input} value={address} onChangeText={setAddress} placeholder="1234 Boul. St-Jean, Pointe-Claire" autoFocus={isNew} accessibilityLabel="Address" />
          <View style={styles.row}>
            <View style={styles.flex}>
              <Text style={styles.label}>Commit (10:30, 17:00, EOD)</Text>
              <TextInput style={styles.input} value={commit} onChangeText={setCommit} autoCapitalize="characters" accessibilityLabel="Commit time" />
            </View>
            <View style={styles.flex}>
              <Text style={styles.label}>Packages</Text>
              <TextInput style={styles.input} value={pkgs} onChangeText={setPkgs} keyboardType="number-pad" accessibilityLabel="Package count" />
            </View>
          </View>
          <View style={[styles.row, styles.center]}>
            <Text style={styles.flex}>Oversized / heavy (Rear-Floor)</Text>
            <Switch value={oversized} onValueChange={setOversized} accessibilityLabel="Oversized" />
          </View>
          <View style={styles.row}>
            {!isNew && stop && (
              <Pressable style={[styles.btn, styles.danger]} onPress={() => onDelete(stop)} accessibilityRole="button">
                <Text style={styles.btnText}>Delete</Text>
              </Pressable>
            )}
            <View style={styles.flex} />
            <Pressable style={[styles.btn, styles.secondary]} onPress={onClose} accessibilityRole="button">
              <Text style={styles.secondaryText}>Cancel</Text>
            </Pressable>
            <Pressable style={styles.btn} onPress={save} accessibilityRole="button">
              <Text style={styles.btnText}>Save</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: { backgroundColor: '#fff', padding: 20, borderTopLeftRadius: 16, borderTopRightRadius: 16, gap: 8 },
  title: { fontSize: 18, fontWeight: '700', marginBottom: 4 },
  label: { color: '#555', fontSize: 12 },
  input: { borderWidth: 1, borderColor: '#ccc', borderRadius: 8, padding: 10, fontSize: 16 },
  row: { flexDirection: 'row', gap: 12, marginTop: 4 },
  center: { alignItems: 'center' },
  flex: { flex: 1 },
  btn: { backgroundColor: '#4D148C', paddingVertical: 10, paddingHorizontal: 16, borderRadius: 8 },
  btnText: { color: '#fff', fontWeight: '600' },
  danger: { backgroundColor: '#C62828' },
  secondary: { backgroundColor: '#eee' },
  secondaryText: { color: '#333', fontWeight: '600' },
});
