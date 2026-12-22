import { useEffect, useState } from 'react';
import { Alert, Modal, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { DEFAULT_COMMIT_MINUTES, RouteStop, formatMinutes } from '../types/models';
import { normalizeAddress, parseCommitTime } from '../services/forgeOcrParser';
import { type, useTheme } from '../ui/theme';

interface Props {
  /** Stop being edited, or a fresh stop for "add manually". null hides the modal. */
  stop: RouteStop | null;
  isNew: boolean;
  onSave: (stop: RouteStop) => void;
  onDelete: (stop: RouteStop) => void;
  onClose: () => void;
}

/** A typed time: "1030"/"10" mean 10:30/10:00 here (the OCR parser can't read bare digits as time: they're civic
 * numbers). null = blank, NaN = unreadable. */
function typedMinutes(text: string): number | null {
  const typed = text.trim().replace(/^(\d{1,2})(\d{2})?$/, (_, h: string, m?: string) => `${h}:${m ?? '00'}`);
  return typed ? parseCommitTime(typed, NaN) : null;
}

/** Fix OCR typos, adjust commit time / package count, set a pickup's window, add or delete a stop. */
export function StopEditModal({ stop, isNew, onSave, onDelete, onClose }: Props) {
  const c = useTheme();
  const [address, setAddress] = useState('');
  const [commit, setCommit] = useState('');
  const [pkgs, setPkgs] = useState('1');
  const [oversized, setOversized] = useState(false);
  const [pickup, setPickup] = useState(false);
  const [from, setFrom] = useState('');

  useEffect(() => {
    if (!stop) return;
    setAddress(stop.rawAddress);
    setCommit(formatMinutes(stop.commitTimeMinutes));
    setPkgs(String(stop.packageCount));
    setOversized(stop.isOversized);
    setPickup(stop.kind === 'pickup');
    setFrom(stop.windowStartMinutes == null ? '' : formatMinutes(stop.windowStartMinutes));
  }, [stop]);

  const save = () => {
    if (!stop) return;
    const raw = address.trim().replace(/\s+/g, ' ');
    if (!/\d/.test(raw) || raw.length < 5) return Alert.alert('Address needed', 'Enter a civic number and street.');
    const to = typedMinutes(commit);
    // Delivery: blank = default 20:00; anything else must parse, or a 10:30 priority would silently become EOD.
    // Pickup: the window close is required; a blank From leaves the window incomplete (shown red, "set window").
    if (pickup && to === null) return Alert.alert('Window close?', 'Enter when the pickup window closes, e.g. 16:00.');
    const commitTimeMinutes = to ?? DEFAULT_COMMIT_MINUTES;
    if (Number.isNaN(commitTimeMinutes)) return Alert.alert(pickup ? 'Window close?' : 'Commit time?', 'Use 10:30, 17:00, 5 PM, 17h or EOD.');
    const open = pickup ? typedMinutes(from) : null;
    if (open !== null && Number.isNaN(open)) return Alert.alert('Window open?', 'Use 13:00, 1 PM or 13h, or leave it blank.');
    if (open !== null && open >= commitTimeMinutes) return Alert.alert('Window?', 'The window must open before it closes.');
    const kind = pickup ? 'pickup' : 'delivery';
    const count = Number.parseInt(pkgs, 10);
    const addressChanged = raw !== stop.rawAddress;
    onSave({
      ...stop,
      rawAddress: raw,
      normalizedAddress: normalizeAddress(raw),
      commitTimeMinutes,
      packageCount: Number.isFinite(count) && count > 0 ? count : 1,
      isOversized: !pickup && oversized,
      kind,
      windowStartMinutes: open,
      // A corrected address must be re-geocoded on the next optimize.
      ...(addressChanged ? { latitude: null, longitude: null, geocodeFailed: false } : {}),
      // New address, commit, kind or window invalidates the route order; the Drive tab then asks to re-optimize.
      ...(addressChanged || commitTimeMinutes !== stop.commitTimeMinutes || kind !== stop.kind || open !== stop.windowStartMinutes
        ? { sequenceNumber: 0 }
        : {}),
    });
  };

  const field = [type.body, styles.input, { color: c.label }];
  return (
    <Modal visible={!!stop} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[styles.sheet, { backgroundColor: c.bg }]}>
        <View style={styles.head}>
          <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button">
            <Text style={[type.body, { color: c.blue }]}>Cancel</Text>
          </Pressable>
          <Text style={[type.headline, { color: c.label }]}>{isNew ? (pickup ? 'Add pickup' : 'Add stop') : pickup ? 'Edit pickup' : 'Edit stop'}</Text>
          <Pressable onPress={save} hitSlop={12} accessibilityRole="button">
            <Text style={[type.headline, { color: c.blue }]}>Save</Text>
          </Pressable>
        </View>

        <View style={[styles.group, { backgroundColor: c.card }]}>
          <TextInput style={field} value={address} onChangeText={setAddress} placeholder="1234 Boul. St-Jean, Pointe-Claire" placeholderTextColor={c.secondary} autoFocus={isNew} accessibilityLabel="Address" />
        </View>

        <View style={[styles.group, { backgroundColor: c.card }]}>
          <View style={styles.row}>
            <Text style={[type.body, styles.flex, { color: c.label }]}>Pickup</Text>
            <Switch value={pickup} onValueChange={setPickup} accessibilityLabel="Pickup" />
          </View>
          <View style={[styles.sep, { backgroundColor: c.separator }]} />
          {pickup && (
            <>
              <View style={styles.row}>
                <Text style={[type.body, styles.label, { color: c.label }]}>From</Text>
                <TextInput style={[field, styles.flex]} value={from} onChangeText={setFrom} placeholder="13:00" placeholderTextColor={c.red} autoCapitalize="characters" textAlign="right" accessibilityLabel="Pickup window opens" />
              </View>
              <View style={[styles.sep, { backgroundColor: c.separator }]} />
            </>
          )}
          <View style={styles.row}>
            <Text style={[type.body, styles.label, { color: c.label }]}>{pickup ? 'To' : 'Commit'}</Text>
            <TextInput style={[field, styles.flex]} value={commit} onChangeText={setCommit} placeholder={pickup ? '16:00' : '10:30, 17:00, EOD'} placeholderTextColor={c.secondary} autoCapitalize="characters" textAlign="right" accessibilityLabel={pickup ? 'Pickup window closes' : 'Commit time'} />
          </View>
          <View style={[styles.sep, { backgroundColor: c.separator }]} />
          <View style={styles.row}>
            <Text style={[type.body, styles.label, { color: c.label }]}>Packages</Text>
            <TextInput style={[field, styles.flex]} value={pkgs} onChangeText={setPkgs} keyboardType="number-pad" textAlign="right" accessibilityLabel="Package count" />
          </View>
          {!pickup && (
            <>
              <View style={[styles.sep, { backgroundColor: c.separator }]} />
              <View style={styles.row}>
                <Text style={[type.body, styles.flex, { color: c.label }]}>Oversized · Rear-Floor</Text>
                <Switch value={oversized} onValueChange={setOversized} accessibilityLabel="Oversized" />
              </View>
            </>
          )}
        </View>

        {!isNew && stop && (
          <Pressable
            onPress={() => Alert.alert('Delete this stop?', stop.rawAddress, [{ text: 'Cancel', style: 'cancel' }, { text: 'Delete', style: 'destructive', onPress: () => onDelete(stop) }])}
            style={[styles.group, styles.deleteBtn, { backgroundColor: c.card }]}
            accessibilityRole="button"
          >
            <Text style={[type.body, { color: c.red }]}>Delete stop</Text>
          </Pressable>
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1, padding: 16, gap: 20 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 44 },
  group: { borderRadius: 12, paddingHorizontal: 16, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 48, gap: 12 },
  label: { width: 96 },
  flex: { flex: 1 },
  input: { minHeight: 48, paddingVertical: 12 },
  sep: { height: StyleSheet.hairlineWidth },
  deleteBtn: { minHeight: 48, justifyContent: 'center', alignItems: 'center' },
});
