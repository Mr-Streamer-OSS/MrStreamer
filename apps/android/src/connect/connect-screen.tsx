import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentRef,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  BackHandler,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AppError } from "@mrstreamer/contracts/errors";
import type { LoginInput } from "@mrstreamer/contracts/ipc";
import { useLocale } from "../platform/locale.ts";
import { colors } from "../ui/theme.ts";
import { t } from "./copy.ts";
import { describeFailure } from "./failure.ts";
import type { SourcesOwner } from "./sources.ts";

type IconName = ComponentProps<typeof MaterialIcons>["name"];

/**
 * Adds a source: an Xtream server with its username and password, or an M3U link in the server
 * field alone. Nothing is saved until the provider accepts it. `onDone`, when given, is where Back
 * and Cancel go; without it (no source saved yet) Back leaves the app as Android does. Settings
 * titles it with a saved source's name when it asks for that source's login again.
 */
export function ConnectScreen({
  owner,
  title = t("Add provider"),
  onDone,
  onConnected,
  footer,
}: {
  owner: SourcesOwner;
  title?: string | undefined;
  onDone?: () => void;
  onConnected: () => void;
  footer?: ReactNode;
}) {
  useLocale();
  const insets = useSafeAreaInsets();
  const [input, setInput] = useState<LoginInput>({ server: "", username: "", password: "" });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ error: AppError; http: LoginInput | null } | null>(null);
  const attempt = useRef<AbortController | null>(null);

  useEffect(() => () => attempt.current?.abort(), []);
  useEffect(() => {
    if (!onDone) return;

    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      onDone();

      return true;
    });

    return () => back.remove();
  }, [onDone]);

  async function connect(login: LoginInput) {
    attempt.current?.abort();
    const controller = new AbortController();
    attempt.current = controller;
    setBusy(true);
    setFailure(null);
    const result = await owner.connect(login, controller.signal);

    if (controller.signal.aborted || result.kind === "cancelled") return;
    setBusy(false);

    if (result.kind === "connected") onConnected();
    else {
      setFailure({ error: result.error, http: result.http });
      // TalkBack reads a live region's changes, not one that has just appeared.
      AccessibilityInfo.announceForAccessibility(describeFailure(result.error));
    }
  }

  // Fields and actions share one lane: a 24dp icon at 16dp, text at 56dp.
  /** Each field's input, for the keyboard's Next to move on to. */
  const inputs = useRef<Partial<Record<keyof LoginInput, ComponentRef<typeof TextInput> | null>>>(
    {},
  );

  const field = (
    key: keyof LoginInput,
    label: string,
    icon: IconName,
    autoComplete: "url" | "username" | "password",
    next?: keyof LoginInput,
  ) => (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 16,
        minHeight: 56,
        paddingLeft: 16,
        paddingRight: 16,
        borderBottomWidth: 1,
        borderColor: colors.hairline,
      }}
    >
      <MaterialIcons
        importantForAccessibility="no-hide-descendants"
        name={icon}
        size={24}
        color={colors.secondary}
      />
      <TextInput
        ref={(input) => void (inputs.current[key] = input)}
        accessibilityLabel={label}
        placeholder={label}
        placeholderTextColor={colors.secondary}
        value={input[key]}
        onChangeText={(text) => setInput((now) => ({ ...now, [key]: text }))}
        secureTextEntry={autoComplete === "password"}
        autoComplete={autoComplete}
        inputMode={autoComplete === "url" ? "url" : "text"}
        returnKeyType={next ? "next" : "go"}
        submitBehavior={next ? "submit" : "blurAndSubmit"}
        onSubmitEditing={() => (next ? inputs.current[next]?.focus() : void connect(input))}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        style={{ flex: 1, minHeight: 48, color: colors.text, fontSize: 16, padding: 0 }}
      />
    </View>
  );

  const action = (label: string, icon: IconName, onPress: () => void, primary = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={busy}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 16,
        minHeight: 48,
        paddingLeft: 16,
        paddingRight: 16,
      }}
    >
      <MaterialIcons
        importantForAccessibility="no-hide-descendants"
        name={icon}
        size={24}
        color={busy ? colors.secondary : colors.text}
      />
      <Text
        style={{
          flex: 1,
          color: busy ? colors.secondary : colors.text,
          fontSize: 16,
          lineHeight: 20,
          fontWeight: primary ? "700" : "500",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );

  const http = failure?.http;

  return (
    <View style={{ flex: 1 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          height: 64,
          paddingLeft: onDone ? 4 : 16,
          paddingRight: 4,
          gap: 4,
        }}
      >
        {onDone ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Cancel")}
            onPress={onDone}
            style={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
          >
            <MaterialIcons
              importantForAccessibility="no-hide-descendants"
              name="close"
              size={24}
              color={colors.text}
            />
          </Pressable>
        ) : null}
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
          {title}
        </Text>
      </View>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
      >
        {field("server", t("Server or M3U link"), "link", "url", "username")}
        {field("username", t("Username"), "person-outline", "username", "password")}
        {field("password", t("Password"), "lock-outline", "password")}
        {failure ? (
          <View
            accessible
            accessibilityLiveRegion="polite"
            style={{ flexDirection: "row", gap: 16, paddingHorizontal: 16, paddingVertical: 14 }}
          >
            <MaterialIcons
              importantForAccessibility="no-hide-descendants"
              name="error-outline"
              size={24}
              color={colors.text}
            />
            <Text
              style={{ flex: 1, color: colors.text, fontSize: 14, lineHeight: 20, paddingTop: 2 }}
            >
              {describeFailure(failure.error)}
            </Text>
          </View>
        ) : null}
        <View style={{ paddingTop: failure ? 0 : 8 }}>
          {action(busy ? t("Connecting") : t("Connect"), "login", () => void connect(input), true)}
          {http
            ? action(
                t("Connect without encryption (http)"),
                "no-encryption",
                () => void connect(http),
              )
            : null}
        </View>
        {footer}
      </ScrollView>
    </View>
  );
}
