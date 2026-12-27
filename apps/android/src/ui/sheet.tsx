import type { ReactNode } from "react";
import { t } from "../navigation/copy.ts";
import { Modal, Pressable, ScrollView, View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { colors } from "./theme.ts";

/**
 * A modal bottom sheet over the screen that opened it. Back and a tap on the scrim close it before
 * anything under it (React Native's Modal also takes Escape as Back), and TalkBack stays inside
<<<<<<< HEAD
 * it while it shows. Its content fills it under the drag handle, up to 560dp wide (or `maxWidth`),
 * and must pad the system's navigation bar itself from `useSafeAreaInsets` unless `padded` is set.
 * Paper A: a #141414 surface with 28dp top corners over a 60% black scrim, a 32x4dp handle in a
 * 36dp band. A form takes 88% of the window; a `fit` sheet (a picker, a row's actions) is as tall
 * as its content, up to that.
=======
 * it while it shows. Its content fills it under the drag handle, up to 560dp wide, and must pad
 * the system's navigation bar itself from `useSafeAreaInsets`, which here gives the sheet's own
 * window's insets. A form takes 88% of the window; a `fit` sheet (a picker, a row's actions) is
 * as tall as its content, up to that.
>>>>>>> origin/main
 */
export function Sheet({
  visible,
  label,
  closeLabel,
  onClose,
  fit = false,
  padded = false,
  maxWidth = 560,
  children,
}: {
  visible: boolean;
  /** What TalkBack calls the scrim that closes it. */
  label: string;
  /** Overrides the scrim's TalkBack close label when a caller uses its own wording. */
  closeLabel?: string;
  onClose: () => void;
  fit?: boolean;
  /**
   * Bottom safe-area spacing for a `fit` sheet: `true` pads scroll content by 24dp plus the bottom
   * inset; `"compact"` pads the sheet body by 8dp plus the bottom inset.
   */
  padded?: boolean | "compact";
  maxWidth?: number;
  children: ReactNode;
}) {
  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      {/* Its own window's insets, not those of the screen it opened over, which may have left
          the navigation bar's to the destinations' bar. */}
      <SafeAreaProvider style={{ flex: 1, justifyContent: "flex-end" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={closeLabel ?? t("Close {label}", { label })}
          onPress={onClose}
          // TalkBack offers it; the keyboard skips it for the sheet's own controls.
          focusable={false}
          style={{ position: "absolute", inset: 0, backgroundColor: colors.scrim }}
        />
        <SheetBody fit={fit} padded={padded} maxWidth={maxWidth}>
          {children}
        </SheetBody>
      </SafeAreaProvider>
    </Modal>
  );
}

function SheetBody({
  fit,
  padded,
  maxWidth,
  children,
}: {
  fit: boolean;
  padded: boolean | "compact";
  maxWidth: number;
  children: ReactNode;
}) {
  const insets = useSafeAreaInsets();

  return (
    <View
      accessibilityViewIsModal
      style={{
        ...(fit ? { maxHeight: "88%" } : { height: "88%" }),
        width: "100%",
        maxWidth,
        alignSelf: "center",
        ...(padded === "compact"
          ? { paddingBottom: insets.bottom + 8 }
          : padded
            ? null
            : { paddingBottom: 8 }),
        borderTopLeftRadius: 28,
        borderTopRightRadius: 28,
        backgroundColor: colors.surface,
        overflow: "hidden",
      }}
    >
      <View
        importantForAccessibility="no-hide-descendants"
        style={{ height: 36, alignItems: "center", justifyContent: "center" }}
      >
        <View style={{ width: 32, height: 4, borderRadius: 2, backgroundColor: colors.handle }} />
      </View>
      {fit ? (
        <ScrollView
          style={padded ? undefined : { flexShrink: 1 }}
          contentContainerStyle={
            padded === true ? { paddingBottom: 24 + insets.bottom } : undefined
          }
        >
          {children}
        </ScrollView>
      ) : (
        children
      )}
    </View>
  );
}
