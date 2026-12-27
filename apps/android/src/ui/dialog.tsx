import type { ReactNode } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  Text,
  View,
  type ViewStyle,
} from "react-native";
import { useKeyboardFocus } from "./focus.ts";
import { colors } from "./theme.ts";

/** A Material text button: 48dp tall, 12dp padding, 14sp labels; `strong` for the dialog's own. */
export function TextButton({
  label,
  onPress,
  strong = false,
  color = colors.text,
  accessibilityLabel,
  minHeight = 48,
  padding = 12,
  fontSize = 14,
  lineHeight = 18,
  clipRipple = false,
}: {
  label: string;
  onPress: () => void;
  strong?: boolean;
  color?: string;
  accessibilityLabel?: string;
  minHeight?: number;
  padding?: number;
  fontSize?: number;
  lineHeight?: number;
  clipRipple?: boolean;
}) {
  const { focused, handlers } = useKeyboardFocus();

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      {...handlers}
      android_ripple={{ color: colors.ripple }}
      style={{
        minHeight,
        flexShrink: 0,
        justifyContent: "center",
        paddingHorizontal: padding,
        borderRadius: minHeight / 2,
        ...(clipRipple ? { overflow: "hidden" } : null),
        backgroundColor: focused ? colors.focus : undefined,
      }}
    >
      <Text style={{ color, fontSize, lineHeight, fontWeight: strong ? "700" : "500" }}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * Shared Material dialog shell over a 60% black scrim: fade modal, optional scrim dismiss, 28dp
 * surface card, header title and end-aligned actions.
 */
export function DialogShell({
  visible = true,
  title,
  titleSize = 22,
  maxWidth = 560,
  maxHeight,
  paddingHorizontal = 24,
  paddingVertical,
  paddingBottom = 8,
  gap,
  scroll = "none",
  avoidKeyboard = true,
  dismissOnScrim = true,
  closeLabel,
  onClose,
  actions,
  actionsStyle,
  children,
}: {
  visible?: boolean;
  title: string;
  titleSize?: 20 | 22;
  maxWidth?: number;
  maxHeight?: ViewStyle["maxHeight"];
  paddingHorizontal?: number;
  paddingVertical?: number;
  paddingBottom?: number;
  gap?: number;
  scroll?: "all" | "body" | "none";
  avoidKeyboard?: boolean;
  dismissOnScrim?: boolean;
  closeLabel?: string | undefined;
  onClose?: (() => void) | undefined;
  actions: ReactNode;
  actionsStyle?: ViewStyle;
  children?: ReactNode;
}) {
  const heading = (
    <Text
      accessibilityRole="header"
      style={
        titleSize === 20
          ? { color: colors.text, fontSize: 20, lineHeight: 24, fontWeight: "700" }
          : {
              color: colors.text,
              fontSize: 22,
              lineHeight: 28,
              fontWeight: "700",
              letterSpacing: -0.22,
            }
      }
    >
      {title}
    </Text>
  );

  const actionRow = (
    <View
      style={
        actionsStyle ?? {
          flexDirection: "row",
          flexWrap: "wrap",
          justifyContent: "flex-end",
          gap: 8,
          paddingTop: 16,
        }
      }
    >
      {actions}
    </View>
  );

  const inner = (
    <>
      {onClose && dismissOnScrim ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={closeLabel}
          focusable={false}
          onPress={onClose}
          style={{ position: "absolute", inset: 0, backgroundColor: colors.scrim }}
        />
      ) : (
        <View style={{ position: "absolute", inset: 0, backgroundColor: colors.scrim }} />
      )}
      <View
        accessibilityViewIsModal
        style={{
          width: "100%",
          maxWidth,
          ...(maxHeight !== undefined ? { maxHeight } : null),
          alignSelf: "center",
          ...(gap !== undefined ? { gap } : null),
          paddingTop: 24,
          paddingHorizontal: 24,
          paddingBottom,
          borderRadius: 28,
          backgroundColor: colors.surface,
        }}
      >
        {scroll === "all" ? (
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1 }}>
            {heading}
            {children}
            {actionRow}
          </ScrollView>
        ) : scroll === "body" ? (
          <>
            <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ gap: 16 }}>
              {heading}
              {children}
            </ScrollView>
            {actionRow}
          </>
        ) : (
          <>
            {heading}
            {children}
            {actionRow}
          </>
        )}
      </View>
    </>
  );

  const containerStyle: ViewStyle = {
    flex: 1,
    justifyContent: "center",
    paddingHorizontal,
    ...(paddingVertical !== undefined ? { paddingVertical } : null),
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose ?? (() => {})}
    >
      {avoidKeyboard ? (
        <KeyboardAvoidingView behavior="padding" style={containerStyle}>
          {inner}
        </KeyboardAvoidingView>
      ) : (
        <View style={containerStyle}>{inner}</View>
      )}
    </Modal>
  );
}
