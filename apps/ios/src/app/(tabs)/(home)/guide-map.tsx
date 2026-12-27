import { useLocalSearchParams, useNavigation } from "expo-router";
import { useLayoutEffect } from "react";
import { GuideMapEditor, GuideMapScreen } from "../../../guides-screen.tsx";
import { useLocale } from "../../../i18n/catalogue.ts";
import { t } from "../../../i18n/pages.ts";

/**
 * Map channels from Settings' Guides: every channel and its guide id, or one channel's mapping
 * when `channel` names its key. Pushed on the stack Settings is on.
 */
export default function GuideMap() {
  const params = useLocalSearchParams<{ channel?: string | string[] }>();
  const channel = Array.isArray(params.channel) ? params.channel[0] : params.channel;
  const navigation = useNavigation();
  const locale = useLocale();
  useLayoutEffect(() => {
    // A channel's mapping carries its own large title.
    navigation.setOptions({ title: channel ? "" : t("Map channels") });
  }, [navigation, channel, locale]);

  return channel ? <GuideMapEditor key={channel} channelKey={channel} /> : <GuideMapScreen />;
}
