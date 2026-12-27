import { router } from "expo-router";
import { useState } from "react";
import { Image, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { retryRestore, useRoster } from "../account.ts";
import { DownloadsLink } from "../downloads-screen.tsx";
import { useDownloads, useDownloadsStorageStatus } from "../downloads.ts";
import { t } from "../i18n/onboarding.ts";
import { openLink } from "../open-link.ts";
import { ProviderForm } from "../provider-form.tsx";
import { colors, TextButton } from "../ui.tsx";

/**
 * Welcome, then the ordinary cancellable provider form.
 * Welcome lays out inside the safe area, so its stretched content fits the screen exactly and
 * only scrolls when it truly overflows (large text, downloads). The form keeps native automatic
 * and keyboard insets. Its text is in the interface language, which can't change while it shows:
 * Settings needs a provider.
 */
export default function Connect() {
  const { fontScale } = useWindowDimensions();
  const roster = useRoster();
  const downloads = useDownloads();
  const downloadsStorage = useDownloadsStorageStatus();
  const [form, setForm] = useState(false);
  const failed = roster.kind === "failed" ? roster : null;
  const showForm = !failed && form;

  return (
    <SafeAreaView style={styles.screen} edges={showForm ? [] : ["top", "bottom"]}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        contentInsetAdjustmentBehavior={showForm ? "automatic" : "never"}
        alwaysBounceVertical={showForm}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        {failed ? (
          <>
            <View style={[styles.brand, fontScale > 1.2 && styles.brandTop]}>
              <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                <Image source={require("../../assets/mark.png") as number} style={styles.mark} />
              </View>
              <Text style={styles.brandName}>Mr. Streamer</Text>
            </View>
            <View
              style={styles.welcome}
              accessible
              accessibilityLiveRegion="polite"
              testID="connect-recovery-error"
            >
              <Text style={styles.title} accessibilityRole="header">
                {failed.reason === "newer"
                  ? t("Your providers were saved by a newer version of Mr. Streamer.")
                  : t("Couldn't read your saved providers.")}
              </Text>
              <Text style={styles.lead}>
                {failed.reason === "newer"
                  ? t("Update Mr. Streamer to open them. Nothing was changed.")
                  : t("Nothing was changed. Try again.")}
              </Text>
            </View>
            <View style={styles.space} />
            <TextButton
              label={t("Try again")}
              primary
              disabled={failed.retrying}
              onPress={() => void retryRestore()}
              testID="connect-recovery-retry"
            />
          </>
        ) : showForm ? (
          <>
            <TextButton label={t("Back")} onPress={() => setForm(false)} />
            <View style={styles.heading}>
              <Text style={styles.title} accessibilityRole="header">
                {t("Add your provider")}
              </Text>
              <Text style={styles.lead}>
                {t("Use the login or playlist link from your IPTV provider.")}
              </Text>
            </View>
            <ProviderForm
              mode={{ kind: "connect" }}
              footnote={(kind) => (
                <Text style={styles.footnote}>
                  {kind === "m3u"
                    ? t("Your playlist link goes only to your provider.")
                    : t("Your login goes only to your provider.")}
                </Text>
              )}
            />
            <View style={styles.space} />
          </>
        ) : (
          <>
            <View style={[styles.brand, fontScale > 1.2 && styles.brandTop]}>
              <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                <Image source={require("../../assets/mark.png") as number} style={styles.mark} />
              </View>
              <Text style={styles.brandName}>Mr. Streamer</Text>
            </View>
            <View style={styles.welcome}>
              <Text style={styles.welcomeTitle} accessibilityRole="header">
                {t("Your TV.\nYour provider.")}
              </Text>
              <Text style={styles.lead}>
                {t("Live TV, movies and series.\nFrom your own provider.")}
              </Text>
            </View>
            <View style={styles.space} />
            <TextButton label={t("Add provider")} primary onPress={() => setForm(true)} />
          </>
        )}
        <TextButton
          label={t("Privacy policy")}
          onPress={() => openLink("https://mrstreamer.app/privacy")}
        />
        {downloads.items.length > 0 || downloadsStorage.kind === "failed" ? (
          <View style={styles.downloads}>
            <DownloadsLink onPress={() => router.push("/offline")} />
          </View>
        ) : null}
        {__DEV__ ? (
          <TextButton label="Runtime proof" onPress={() => router.push("/proof")} />
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#000000" },
  scroll: { flex: 1 },
  content: { flexGrow: 1, padding: 24, gap: 18 },
  heading: { gap: 10 },
  title: { color: colors.text, fontSize: 30, fontWeight: "700", letterSpacing: -1.05 },
  lead: { color: colors.dim, fontSize: 17, lineHeight: 25 },
  brand: { flexDirection: "row", alignItems: "center", gap: 10 },
  brandTop: { alignItems: "flex-start" },
  mark: { width: 36, height: 36 },
  brandName: { flex: 1, minWidth: 0, color: colors.text, fontSize: 17, fontWeight: "600" },
  welcome: { paddingTop: 78, gap: 18 },
  welcomeTitle: {
    color: colors.text,
    fontSize: 34,
    fontWeight: "700",
    lineHeight: 40,
    letterSpacing: -1.19,
  },
  space: { flex: 1, minHeight: 24 },
  footnote: { color: colors.dim, fontSize: 14, lineHeight: 20 },
  // The link's own row insets by 16; Connect's content already does by 24.
  downloads: { marginHorizontal: -16, marginTop: 8 },
});
