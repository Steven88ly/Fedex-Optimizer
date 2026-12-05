import { StyleSheet, Text, View } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import Animated, { interpolate, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { SymbolView } from 'expo-symbols';
import { type } from '../ui/theme';

const KNOB = 56;
const PAD = 4;

interface Props {
  label: string;
  color: string;
  trackColor: string;
  textColor: string;
  onConfirm: () => void;
}

/**
 * Slide-to-commit for "Delivered": a bump in the van can't fire it the way a tap could.
 * Knob tracks the finger 1:1; a flick counts (projected position), otherwise it springs home.
 */
export function SlideToConfirm({ label, color, trackColor, textColor, onConfirm }: Props) {
  // Travel distance lives on the UI thread: a value captured at first render (width 0) would let any nudge commit.
  const max = useSharedValue(Infinity);
  const x = useSharedValue(0);

  const pan = usePanGesture({
    activeOffsetX: [-8, 8],
    failOffsetY: [-20, 20],
    onUpdate: (e) => {
      'worklet';
      const t = e.translationX;
      const m = max.get();
      // Rubber-band past the end instead of a hard stop.
      x.set(t < 0 ? 0 : t > m ? m + ((t - m) * 0.2) / (1 + (t - m) / 200) : t);
    },
    onDeactivate: (e) => {
      'worklet';
      const projected = x.get() + e.velocityX * 0.15;
      if (projected >= max.get() * 0.85) {
        x.set(withSpring(max.get(), { duration: 250, dampingRatio: 1, velocity: e.velocityX }));
        scheduleOnRN(onConfirm);
      } else {
        x.set(withSpring(0, { duration: 400, dampingRatio: 0.8, velocity: e.velocityX }));
      }
    },
  });

  const knob = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }] }));
  const fill = useAnimatedStyle(() => ({ width: x.get() + KNOB + PAD }));
  const text = useAnimatedStyle(() => ({ opacity: interpolate(x.get(), [0, Math.max(1, max.get()) * 0.6], [1, 0], 'clamp') }));

  return (
    <View
      style={[styles.track, { backgroundColor: trackColor }]}
      onLayout={(e) => max.set(Math.max(1, e.nativeEvent.layout.width - KNOB - PAD * 2))}
      accessible
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint="Slide right, or double-tap, to confirm"
      accessibilityActions={[{ name: 'activate' }]}
      onAccessibilityAction={onConfirm}
    >
      {/* Absolute, childless: animating width here re-lays out nothing else. */}
      <Animated.View style={[styles.fill, { backgroundColor: color }, fill]} />
      <Animated.Text style={[type.headline, styles.label, { color: textColor }, text]} numberOfLines={1}>
        {label}
      </Animated.Text>
      <GestureDetector gesture={pan}>
        <Animated.View style={[styles.knob, { backgroundColor: color }, knob]} hitSlop={12}>
          <SymbolView name="chevron.right.2" tintColor="#fff" size={22} weight="bold" fallback={<Text style={styles.fallback}>»</Text>} />
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  track: { height: KNOB + PAD * 2, borderRadius: (KNOB + PAD * 2) / 2, justifyContent: 'center', overflow: 'hidden' },
  fill: { position: 'absolute', left: 0, top: 0, bottom: 0, borderRadius: (KNOB + PAD * 2) / 2, opacity: 0.25 },
  label: { position: 'absolute', left: KNOB + PAD * 3, right: 16, textAlign: 'center' },
  knob: { width: KNOB, height: KNOB, borderRadius: KNOB / 2, marginLeft: PAD, alignItems: 'center', justifyContent: 'center' },
  fallback: { color: '#fff', fontSize: 24, fontWeight: '800' },
});
