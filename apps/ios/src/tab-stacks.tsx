import { Stack } from "expo-router";
import { useTabScreenOptions } from "./header.tsx";
import { t } from "./i18n/navigation.ts";
import { t as page } from "./i18n/pages.ts";

export function sharedScreens() {
  return [
    <Stack.Screen key="downloads" name="downloads" options={{ title: t("Downloads") }} />,
    <Stack.Screen key="settings" name="settings" options={{ title: t("Settings") }} />,
    <Stack.Screen key="provider" name="provider" options={{ title: "" }} />,
    <Stack.Screen key="licences" name="licences" options={{ title: page("Licences") }} />,
    <Stack.Screen key="licence" name="licence" options={{ title: "" }} />,
    <Stack.Screen key="guides" name="guides" options={{ title: page("Guides") }} />,
    <Stack.Screen key="guide-map" name="guide-map" options={{ title: page("Map channels") }} />,
  ];
}

/** Downloads and Settings close on tab changes while the details under them stay. */
export function TitlesStack({
  tab,
  title,
}: {
  tab: "films" | "series";
  title: "Movies" | "Series";
}) {
  return (
    <Stack screenOptions={useTabScreenOptions(tab)}>
      <Stack.Screen name="index" options={{ title: t(title), headerLargeTitle: true }} />
      <Stack.Screen name="collection/[id]" options={{ title: "" }} />
      <Stack.Screen
        name="title/[id]"
        // Unpadded: the details keep their content inside the side safe area themselves.
        options={{
          title: "",
          headerTransparent: true,
          contentStyle: { backgroundColor: "#000000" },
        }}
      />
      {sharedScreens()}
    </Stack>
  );
}
