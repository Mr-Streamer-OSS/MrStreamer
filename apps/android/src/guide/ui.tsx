import { useState, type ReactNode } from "react";
import {
  Pressable,
  Text,
  TextInput,
  View,
  type PressableProps,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from "react-native";
import { Icon } from "../library/parts.tsx";
import { useKeyboardFocus } from "../ui/focus.ts";
import type { IconName } from "../ui/icon-button.tsx";
import { colors, useLargeText } from "../ui/theme.ts";

// The guide screens' pieces, as Paper A's guide page draws them: rows and fields on one lane (a
// 24dp icon at 16dp, text at 56dp), A's 12dp buttons and still text for loading and empty states.
// Nothing here animates in a loop.

export { Icon };

export const guideColors = {
  ...colors,
  /** A field's trailing hint. */
  hint: "#8A8A8A",
  /** The programme on now. */
  current: "#1F1F1F",
  track: "#262626",
  outline: "#3A3A3A",
  description: colors.dim,
} as const;

export const text = {
  title: { color: colors.text, fontSize: 16, lineHeight: 20, fontWeight: "500" },
  heading: { color: colors.text, fontSize: 16, lineHeight: 20, fontWeight: "700" },
  secondary: { color: colors.secondary, fontSize: 14, lineHeight: 18 },
  note: { color: colors.secondary, fontSize: 14, lineHeight: 20 },
  large: {
    color: colors.text,
    fontSize: 28,
    lineHeight: 34,
    fontWeight: "700",
    letterSpacing: -0.42,
  },
} as const;

/** A pressable row or control that marks keyboard and D-pad focus, with Android's ripple. */
export function Press({
  style,
  children,
  ...props
}: Omit<PressableProps, "style" | "children"> & {
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const { focused, handlers } = useKeyboardFocus();

  return (
    <Pressable
      accessibilityRole="button"
      android_ripple={{ color: colors.ripple }}
      {...props}
      {...handlers}
      style={[style, focused && { backgroundColor: colors.focus }]}
    >
      {children}
    </Pressable>
  );
}

/** Still text where a list or programme shows: loading, empty and unavailable states. */
export function Still({ text: words, inset = 16 }: { text: string; inset?: number }) {
  return (
    <View
      accessible
      accessibilityLiveRegion="polite"
      style={{
        paddingTop: 24,
        paddingHorizontal: inset,
        borderTopWidth: 1,
        borderColor: colors.hairline,
      }}
    >
      <Text style={text.heading}>{words}</Text>
    </View>
  );
}

/** "Guide may be out of date", under a Schedule's day and on a programme. */
export function OutOfDate({ label, style }: { label: string; style?: StyleProp<ViewStyle> }) {
  return (
    <View
      accessible
      style={[{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 40 }, style]}
    >
      <Icon name="history" color={colors.secondary} size={20} />
      <Text style={[text.secondary, { flexShrink: 1 }]}>{label}</Text>
    </View>
  );
}

/** A programme's progress: a 4dp white bar on its track, named for TalkBack. */
export function Progress({ value, label }: { value: number; label: string }) {
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(value * 100) }}
      style={{
        height: 4,
        borderRadius: 2,
        backgroundColor: guideColors.track,
        flexDirection: "row",
      }}
    >
      <View style={{ width: `${value * 100}%`, borderRadius: 2, backgroundColor: colors.text }} />
    </View>
  );
}

/** A's 12dp buttons: white filled for the primary action, outlined for the rest. */
export function Button({
  label,
  onPress,
  filled = false,
  icon,
  disabled = false,
  grow = false,
}: {
  label: string;
  onPress: () => void;
  filled?: boolean;
  icon?: IconName;
  disabled?: boolean;
  grow?: boolean;
}) {
  return (
    <Press
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        minHeight: 48,
        paddingVertical: 8,
        paddingLeft: icon ? 16 : 20,
        paddingRight: 20,
        borderRadius: 12,
        overflow: "hidden",
        opacity: disabled ? 0.5 : 1,
        ...(grow && { flexGrow: 1, flexBasis: 0 }),
        ...(filled
          ? { backgroundColor: colors.text }
          : { borderWidth: 1, borderColor: guideColors.outline }),
      }}
    >
      {icon ? (
        <Icon name={icon} size={20} color={filled ? colors.background : colors.text} />
      ) : null}
      <Text
        style={{
          color: filled ? colors.background : colors.text,
          fontSize: 15,
          lineHeight: 18,
          fontWeight: filled ? "700" : "500",
          textAlign: "center",
          flexShrink: 1,
        }}
      >
        {label}
      </Text>
    </Press>
  );
}

/** A text field on the Connect lane: its icon, the input, and an optional trailing hint. */
export function Field({
  icon,
  label,
  hint,
  ...input
}: { icon: IconName; label: string; hint?: string } & TextInputProps) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 16,
        minHeight: 56,
        paddingHorizontal: 16,
        borderBottomWidth: 1,
        borderColor: colors.hairline,
      }}
    >
      <Icon name={icon} color={colors.secondary} />
      <TextInput
        accessibilityLabel={hint ? `${label}, ${hint}` : label}
        placeholder={label}
        placeholderTextColor={colors.secondary}
        selectionColor={colors.text}
        cursorColor={colors.text}
        autoCapitalize="none"
        autoCorrect={false}
        style={{ flex: 1, minHeight: 48, color: colors.text, fontSize: 16, padding: 0 }}
        {...input}
      />
      {hint ? (
        <Text style={{ color: guideColors.hint, fontSize: 14, lineHeight: 18 }}>{hint}</Text>
      ) : null}
    </View>
  );
}

/** A labelled value on a 104dp label lane: a channel's own ids, and the Guide id field. */
export function Labelled({
  label,
  children,
  focused = false,
  top = false,
  inset,
}: {
  label: string;
  children: ReactNode;
  focused?: boolean;
  top?: boolean;
  inset: number;
}) {
  const stacked = useLargeText();

  return (
    <View
      style={{
        flexDirection: stacked ? "column" : "row",
        alignItems: stacked ? "stretch" : "center",
        gap: stacked ? 4 : 16,
        minHeight: 56,
        paddingVertical: stacked ? 12 : 8,
        paddingHorizontal: inset,
        borderBottomWidth: 1,
        borderBottomColor: focused ? colors.text : colors.hairline,
        ...(top && { borderTopWidth: 1, borderTopColor: colors.hairline }),
      }}
    >
      <Text style={[text.secondary, stacked ? undefined : { width: 104 }]}>{label}</Text>
      <View style={{ ...(stacked ? null : { flex: 1 }), minWidth: 0 }}>{children}</View>
    </View>
  );
}

/** Whether a text field has focus, for its underline to show it. */
export function useFieldFocus() {
  const [focused, setFocused] = useState(false);

  return { focused, onFocus: () => setFocused(true), onBlur: () => setFocused(false) };
}
