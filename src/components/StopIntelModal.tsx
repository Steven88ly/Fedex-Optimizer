import { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { RouteStop } from '../types/models';

interface Props {
  stop: RouteStop | null;
  initialText: string;
  onSave: (stop: RouteStop, text: string) => void;
  onClose: () => void;
}

/** Edit/clear the persistent "Last-50-Feet" note for an address. Saving empty text deletes it. */
export function StopIntelModal({ stop, initialText, onSave, onClose }: Props) {
  const [text, setText] = useState(initialText);
  useEffect(() => setText(initialText), [initialText, stop?.id]);

  return (
    <Modal visible={!!stop} animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <Text style={styles.title}>Drop note</Text>
          <Text style={styles.addr}>{stop?.rawAddress}</Text>
          <TextInput
            style={styles.input}
            value={text}
            onChangeText={setText}
            placeholder="Buzzer #4021 • Rear dock off Pitfield • Reception 8–16h"
            multiline
            autoFocus
            accessibilityLabel="Drop note text"
          />
          <View style={styles.row}>
            <Pressable style={[styles.btn, styles.secondary]} onPress={onClose} accessibilityRole="button">
              <Text style={styles.secondaryText}>Cancel</Text>
            </Pressable>
            <Pressable style={styles.btn} onPress={() => stop && onSave(stop, text)} accessibilityRole="button">
              <Text style={styles.btnText}>{text.trim() ? 'Save' : 'Delete note'}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: { backgroundColor: '#fff', padding: 20, borderTopLeftRadius: 16, borderTopRightRadius: 16, gap: 12 },
  title: { fontSize: 18, fontWeight: '700' },
  addr: { color: '#555' },
  input: { borderWidth: 1, borderColor: '#ccc', borderRadius: 8, padding: 10, minHeight: 80, textAlignVertical: 'top' },
  row: { flexDirection: 'row', gap: 12, justifyContent: 'flex-end' },
  btn: { backgroundColor: '#4D148C', paddingVertical: 10, paddingHorizontal: 18, borderRadius: 8 },
  btnText: { color: '#fff', fontWeight: '600' },
  secondary: { backgroundColor: '#eee' },
  secondaryText: { color: '#333', fontWeight: '600' },
});
