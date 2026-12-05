import { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { RouteStop } from '../types/models';
import { type, useTheme } from '../ui/theme';

interface Props {
  stop: RouteStop | null;
  initialText: string;
  onSave: (stop: RouteStop, text: string) => void;
  onClose: () => void;
}

/** Edit/clear the persistent "Last-50-Feet" note for an address. Saving empty text deletes it. */
export function StopIntelModal({ stop, initialText, onSave, onClose }: Props) {
  const c = useTheme();
  const [text, setText] = useState(initialText);
  useEffect(() => setText(initialText), [initialText, stop?.id]);

  return (
    <Modal visible={!!stop} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[styles.sheet, { backgroundColor: c.bg }]}>
        <View style={styles.head}>
          <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button">
            <Text style={[type.body, { color: c.blue }]}>Cancel</Text>
          </Pressable>
          <Text style={[type.headline, { color: c.label }]}>Drop note</Text>
          <Pressable onPress={() => stop && onSave(stop, text)} hitSlop={12} accessibilityRole="button">
            <Text style={[type.headline, { color: text.trim() ? c.blue : c.red }]}>{text.trim() ? 'Save' : 'Delete'}</Text>
          </Pressable>
        </View>
        <Text style={[type.subhead, styles.addr, { color: c.secondary }]}>{stop?.rawAddress}</Text>
        <TextInput
          style={[type.body, styles.input, { backgroundColor: c.card, color: c.label }]}
          value={text}
          onChangeText={setText}
          placeholder="Buzzer #4021 • Rear dock off Pitfield • Reception 8–16h"
          placeholderTextColor={c.secondary}
          multiline
          autoFocus
          accessibilityLabel="Drop note text"
        />
        <Text style={[type.footnote, styles.hint, { color: c.secondary }]}>Shown every time this address is on your route.</Text>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1, padding: 16, gap: 10 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 44 },
  addr: { paddingHorizontal: 4 },
  input: { borderRadius: 12, padding: 14, minHeight: 120, textAlignVertical: 'top' },
  hint: { paddingHorizontal: 4 },
});
