import { useEffect, useRef, type ComponentRef } from "react";
import { AccessibilityInfo, Text, useWindowDimensions, View } from "react-native";
import type { EdgeInsets } from "react-native-safe-area-context";
import type { NavigationLayout } from "../navigation/destinations.ts";
import { useOpenShared } from "../navigation/open.ts";
import { t } from "../navigation/copy.ts";
import { IconButton } from "./icon-button.tsx";
import { colors, LARGE_TEXT_SCALE } from "./theme.ts";

/**
 * A screen's top app bar. A destination's root shows its title, with Search, Downloads and
 * Settings on phones (the rail carries them from 600dp); a pushed screen, or one with a detail
 * pane open, shows Back before its title instead. Paper A: 64dp with a 16dp margin on phones,
 * 56dp with 24dp margins beside the rail; Back's icon sits on the title's margin.
 */
export function TopAppBar({
  title,
  layout,
  insets,
  onBack,
  focusTitle = false,
}: {
  title: string;
  layout: NavigationLayout;
  /** The screen's insets, but the side the rail already covers. */
  insets: EdgeInsets;
  /** Given, the bar offers Back, which calls it, in place of Search, Downloads and Settings. */
  onBack?: (() => void) | undefined;
  /** Moves TalkBack to the title as it shows, when what it names has replaced the screen. */
  focusTitle?: boolean;
}) {
  const open = useOpenShared();
  const heading = useRef<ComponentRef<typeof Text>>(null);
  useEffect(() => {
    if (focusTitle && heading.current) {
      AccessibilityInfo.sendAccessibilityEvent(heading.current, "focus");
    }
  }, [focusTitle, title]);
  const bar = layout === "bar";
  const margin = bar ? 16 : 24;
  const large = useWindowDimensions().fontScale >= LARGE_TEXT_SCALE;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: insets.top + (bar ? 64 : 56),
        paddingTop: insets.top,
        // Back's 48dp target pads its 24dp icon by 12dp.
        paddingLeft: insets.left + (onBack ? margin - 12 : margin),
        paddingRight: insets.right + (!onBack && bar ? 4 : margin),
        backgroundColor: colors.background,
      }}
    >
      {onBack ? <IconButton icon="arrow-back" label={t("Back")} onPress={onBack} /> : null}
      <Text
        ref={heading}
        accessibilityRole="header"
        numberOfLines={large ? 2 : 1}
        style={{
          flex: 1,
          minWidth: 0,
          paddingLeft: onBack ? 12 : 0,
          paddingVertical: large ? 8 : 0,
          color: colors.text,
          fontSize: 22,
          lineHeight: 28,
          fontWeight: "700",
          letterSpacing: -0.22,
        }}
      >
        {title}
      </Text>
      {!onBack && bar ? (
        <>
          <IconButton icon="search" label={t("Search")} onPress={() => open("search")} />
          <IconButton icon="download" label={t("Downloads")} onPress={() => open("downloads")} />
          <IconButton icon="settings" label={t("Settings")} onPress={() => open("settings")} />
        </>
      ) : null}
    </View>
  );
}
