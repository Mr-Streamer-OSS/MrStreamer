import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { Pressable, ScrollView, Text, useWindowDimensions, View } from "react-native";
import type { EdgeInsets } from "react-native-safe-area-context";
import type { Destination, DestinationRoute, SharedScreen } from "../navigation/destinations.ts";
import { useKeyboardFocus } from "./focus.ts";
import { t } from "../navigation/copy.ts";
import { IconButton } from "./icon-button.tsx";
import { colors } from "./theme.ts";

/** Largest destination label scale that keeps every 12sp tab label inside its fixed slot width. */
function labelMaxScale(innerWidth: number, destinations: readonly Destination[]): number {
  const longest = Math.max(...destinations.map((destination) => destination.label.length), 1);

  return Math.max(1, Math.min(1.75, Math.floor((innerWidth / (longest * 8)) * 20) / 20));
}

interface Props {
  destinations: readonly Destination[];
  selected: DestinationRoute;
  onSelect: (route: DestinationRoute) => void;
  insets: EdgeInsets;
}

/**
 * Phones: the destinations along the bottom, over the system's navigation bar. Paper A: 80dp tall
 * with its top hairline, the selected destination marked only by white and bold.
 */
export function NavigationBar({ destinations, selected, onSelect, insets }: Props) {
  const { width } = useWindowDimensions();
  const slotWidth = (width - insets.left - insets.right) / Math.max(destinations.length, 1);
  const maxScale = labelMaxScale(slotWidth - 8, destinations);

  return (
    <View
      accessibilityRole="tablist"
      style={{
        flexDirection: "row",
        paddingBottom: insets.bottom,
        paddingLeft: insets.left,
        paddingRight: insets.right,
        borderTopWidth: 1,
        borderColor: colors.hairline,
        backgroundColor: colors.background,
      }}
    >
      {destinations.map((destination) => (
        <Item
          key={destination.route}
          destination={destination}
          selected={destination.route === selected}
          onPress={() => onSelect(destination.route)}
          placement="bar"
          maxScale={maxScale}
        />
      ))}
    </View>
  );
}

/**
 * From 600dp wide: the destinations down the side, with Search above them and Downloads and
 * Settings at the foot. Paper A: 88dp wide (104dp at large text) with its right hairline, 4dp
 * between slots, the selected destination marked by a 3dp white bar on its leading edge.
 */
export function NavigationRail({
  destinations,
  selected,
  onSelect,
  onOpen,
  downloadsSelected = false,
  insets,
}: Props & { onOpen: (screen: SharedScreen) => void; downloadsSelected?: boolean }) {
  const downloadsFocus = useKeyboardFocus();
  const { fontScale } = useWindowDimensions();
  const railWidth = fontScale >= 1.5 ? 104 : 88;
  const maxScale = labelMaxScale(railWidth - 14, destinations);

  // Scrolls when the window is shorter than the rail, as a phone in landscape is (about 484dp of
  // rail against 360dp), and more so at large text, so Downloads and Settings stay reachable.
  return (
    <ScrollView
      style={{
        flexGrow: 0,
        width: railWidth + insets.left,
        borderRightWidth: 1,
        borderColor: colors.hairline,
        backgroundColor: colors.background,
      }}
      contentContainerStyle={{
        flexGrow: 1,
        paddingTop: insets.top + 8,
        paddingBottom: insets.bottom + 8,
        paddingLeft: insets.left,
        alignItems: "center",
        gap: 4,
      }}
    >
      <IconButton
        icon="search"
        label={t("Search")}
        onPress={() => onOpen("search")}
        width={56}
        height={72}
      />
      <View accessibilityRole="tablist" style={{ alignSelf: "stretch", gap: 4 }}>
        {destinations.map((destination) => (
          <Item
            key={destination.route}
            destination={destination}
            selected={destination.route === selected}
            onPress={() => onSelect(destination.route)}
            placement="rail"
            maxScale={maxScale}
          />
        ))}
      </View>
      <View style={{ flex: 1 }} />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("Downloads")}
        accessibilityState={{ selected: downloadsSelected }}
        onPress={() => onOpen("downloads")}
        {...downloadsFocus.handlers}
        android_ripple={{ color: colors.ripple, borderless: true, radius: 28 }}
        style={{
          width: 56,
          height: 56,
          borderRadius: 28,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: downloadsFocus.focused ? colors.focus : undefined,
        }}
      >
        {/* White while Downloads is open over the destination, as Paper A's tablet frame. */}
        <MaterialIcons
          importantForAccessibility="no-hide-descendants"
          name="download"
          size={24}
          color={downloadsSelected ? colors.text : colors.secondary}
        />
      </Pressable>
      <IconButton
        icon="settings"
        label={t("Settings")}
        onPress={() => onOpen("settings")}
        color={colors.secondary}
        width={56}
        height={56}
      />
    </ScrollView>
  );
}

/**
 * One destination: its 24dp icon 4dp over its 12dp label, 79dp tall in the bar (80 with the
 * hairline) and 64dp in the rail, growing with the text size.
 */
function Item({
  destination,
  selected,
  onPress,
  placement,
  maxScale,
}: {
  destination: Destination;
  selected: boolean;
  onPress: () => void;
  placement: "bar" | "rail";
  maxScale: number;
}) {
  const { focused, handlers } = useKeyboardFocus();

  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={{ selected }}
      accessibilityLabel={destination.label}
      onPress={onPress}
      {...handlers}
      android_ripple={{ color: colors.ripple }}
      style={[
        {
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
          paddingVertical: 8,
          backgroundColor: focused ? colors.focus : undefined,
        },
        placement === "bar"
          ? { flex: 1, minHeight: 79, paddingHorizontal: 4 }
          : {
              minHeight: 64,
              paddingHorizontal: 4,
              // The bar's width is balanced on the trailing side so the icon stays centred.
              ...(selected
                ? { borderLeftWidth: 3, borderColor: colors.text, paddingLeft: 1, paddingRight: 4 }
                : null),
            },
      ]}
    >
      <MaterialIcons
        importantForAccessibility="no-hide-descendants"
        name={selected ? destination.selectedIcon : destination.icon}
        size={24}
        color={selected ? colors.text : colors.inactive}
      />
      <Text
        importantForAccessibility="no"
        numberOfLines={1}
        maxFontSizeMultiplier={maxScale}
        style={{
          color: selected ? colors.text : colors.secondary,
          fontSize: 12,
          lineHeight: 16,
          fontWeight: selected ? "700" : "500",
        }}
      >
        {destination.label}
      </Text>
    </Pressable>
  );
}
