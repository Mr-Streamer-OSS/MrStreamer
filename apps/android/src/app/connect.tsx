import { ExploreEntry } from "../preview/controls.tsx";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Pressable, ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import { describeRegistryFailure, t as connectT } from "../connect/copy.ts";
import { t } from "../downloads/copy.ts";
import { Icon, Press } from "../library/parts.tsx";
import { useLocale } from "../live/catalogue.ts";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { sources } from "../bootstrap/sources.ts";
import { ConnectScreen } from "../connect/connect-screen.tsx";
import { useStore } from "../platform/store.ts";
import { useKeyboardFocus } from "../ui/focus.ts";
import { colors } from "../ui/theme.ts";

/** The first source, or a retryable recovery view when the saved provider list couldn't be read. */
export default function Connect() {
  useLocale();
  const state = useStore(sources.state);
  const insets = useSafeAreaInsets();
  const retryFocus = useKeyboardFocus();
  const [hasDownloads, setHasDownloads] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    void import("../downloads/runtime.ts")
      .then(({ downloads }) => {
        if (disposed) return;
        const owner = downloads();

        const update = () => {
          const { rows, error } = owner.state.get();
          setHasDownloads(rows.length > 0 || error !== null);
        };

        const unsubscribe = owner.state.subscribe(update);
        const stop = owner.start();
        cleanup = () => {
          unsubscribe();
          stop();
        };

        update();
      })
      .catch(() => {});

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, []);

  async function retryRestore() {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);

    try {
      await sources.restore();
    } finally {
      retryingRef.current = false;

      if (mounted.current) setRetrying(false);
    }

    if (!mounted.current) return;
    const next = sources.state.get();

    if (next.kind === "failed")
      AccessibilityInfo.announceForAccessibility(describeRegistryFailure(next.reason));
  }

  const downloadsRow = hasDownloads ? (
    // As Connect's own action rows: a 24dp icon 16dp before its 16sp label.
    <Press
      label={t("Downloads")}
      onPress={() => router.push("/offline")}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 16,
        minHeight: 48,
        marginTop: 8,
        paddingHorizontal: 16,
      }}
    >
      <Icon name="download" />
      <Text
        style={{
          flex: 1,
          color: colors.text,
          fontSize: 16,
          lineHeight: 20,
          fontWeight: "500",
        }}
      >
        {t("Downloads")}
      </Text>
    </Press>
  ) : null;

  return (
    // Edge to edge: Connect pads its own scrolling content above the navigation bar.
    <SafeAreaView
      edges={["top", "left", "right"]}
      style={{ flex: 1, backgroundColor: colors.background }}
    >
      {state.kind === "failed" ? (
        <View style={{ flex: 1 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              minHeight: 64,
              paddingHorizontal: 16,
            }}
          >
            <Text
              accessibilityRole="header"
              style={{
                flex: 1,
                color: colors.text,
                fontSize: 22,
                lineHeight: 28,
                fontWeight: "700",
                letterSpacing: -0.22,
              }}
            >
              {connectT("Providers unavailable")}
            </Text>
          </View>
          <ScrollView contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}>
            <View
              accessible
              accessibilityLiveRegion="polite"
              style={{
                flexDirection: "row",
                gap: 16,
                paddingHorizontal: 16,
                paddingVertical: 14,
              }}
            >
              <Icon name="error-outline" />
              <Text
                style={{
                  flex: 1,
                  color: colors.text,
                  fontSize: 14,
                  lineHeight: 20,
                  paddingTop: 2,
                }}
              >
                {describeRegistryFailure(state.reason)}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={retrying ? connectT("Retrying") : connectT("Retry")}
              accessibilityState={{ disabled: retrying }}
              disabled={retrying}
              onPress={() => void retryRestore()}
              {...retryFocus.handlers}
              android_ripple={{ color: colors.ripple }}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 16,
                minHeight: 48,
                paddingHorizontal: 16,
                ...(retryFocus.focused ? { backgroundColor: colors.focus } : null),
              }}
            >
              <Icon name="refresh" color={retrying ? colors.secondary : colors.text} />
              <Text
                style={{
                  flex: 1,
                  color: retrying ? colors.secondary : colors.text,
                  fontSize: 16,
                  lineHeight: 20,
                  fontWeight: "700",
                }}
              >
                {retrying ? connectT("Retrying") : connectT("Retry")}
              </Text>
            </Pressable>
            {downloadsRow}
          </ScrollView>
        </View>
      ) : (
        <ConnectScreen
          owner={sources}
          onConnected={() => {}}
          footer={
            <>
              <ExploreEntry />
              {downloadsRow}
            </>
          }
        />
      )}
    </SafeAreaView>
  );
}
