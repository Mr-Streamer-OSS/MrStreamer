import { Window } from "happy-dom";
import { act, createElement as h, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Channels } from "../src/connect/sources.ts";

interface ScrollProps {
  keyboardShouldPersistTaps?: string | undefined;
  removeClippedSubviews?: boolean | undefined;
}

const scrolled = vi.hoisted(() => ({ lists: [] as ScrollProps[] }));

vi.mock("react-native", () => {
  const view = ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) =>
    h(onPress ? "button" : "div", { onClick: onPress, "aria-label": accessibilityLabel }, children);

  return {
    View: view,
    Text: view,
    ScrollView: ({ children }: { children?: ReactNode }) => h("section", {}, children),
    Pressable: view,
    TextInput: ({ value, onChangeText }: { value: string; onChangeText: (text: string) => void }) =>
      h("input", {
        value,
        onChange: (event: { target: { value: string } }) => onChangeText(event.target.value),
      }),
    // As React Native's at its first render: only the initial rows, keyed by the extractor.
    FlatList: <Item>({
      data,
      keyExtractor,
      renderItem,
      initialNumToRender = 10,
      ListEmptyComponent,
      ListFooterComponent,
      keyboardShouldPersistTaps,
      removeClippedSubviews,
    }: ScrollProps & {
      data: readonly Item[];
      keyExtractor: (item: Item, index: number) => string;
      renderItem: (value: { item: Item; index: number }) => ReactNode;
      initialNumToRender?: number;
      ListEmptyComponent?: ReactNode;
      ListFooterComponent?: ReactNode;
    }) => {
      scrolled.lists.push({ keyboardShouldPersistTaps, removeClippedSubviews });

      return h(
        "section",
        {},
        data.length
          ? data
              .slice(0, initialNumToRender)
              .map((item, index) =>
                h("div", { key: keyExtractor(item, index) }, renderItem({ item, index })),
              )
          : ListEmptyComponent,
        ListFooterComponent,
      );
    },
    useWindowDimensions: () => ({ width: 412, height: 900, fontScale: 1, scale: 2 }),
    BackHandler: { addEventListener: () => ({ remove() {} }) },
  };
});

vi.mock("react-native-safe-area-context", async () => {
  const { createContext } = await import("react");
  const insets = { top: 0, bottom: 0, left: 0, right: 0 };

  return { SafeAreaInsetsContext: createContext(insets), useSafeAreaInsets: () => insets };
});

vi.mock("@expo/vector-icons/MaterialIcons", () => ({ default: () => null }));

vi.mock("expo-router", () => ({
  useSegments: () => ["(tabs)", "(live)"],
  useLocalSearchParams: () => ({}),
  useIsFocused: () => true,
  router: { back: vi.fn(), push: vi.fn(), dismissTo: vi.fn() },
}));

vi.mock("../src/ui/focus.ts", () => ({
  useKeyboardFocus: () => ({ focused: false, handlers: {} }),
}));

vi.mock("../src/ui/sheet.tsx", () => ({ Sheet: () => null }));

vi.mock("../src/connect/connect-screen.tsx", () => ({ ConnectScreen: () => null }));

vi.mock("../src/player/instance.ts", () => ({ player: { play: vi.fn() } }));

vi.mock("../src/reminders/state.ts", () => ({ reminders: {} }));

vi.mock("../src/bootstrap/sources.ts", async () => {
  const { store } = await import("../src/platform/store.ts");

  return { sources: { state: store({ kind: "ready", sources: [] }) } };
});

vi.mock("../src/live/runtime.ts", () => ({ lists: {} }));

const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const moduleName = "react-dom/client";

const { createRoot } = (await import(moduleName)) as {
  createRoot(container: ReturnType<typeof window.document.createElement>): {
    render(node: ReactNode): void;
  };
};

const { FindScreen } = await import("../src/live/screens.tsx");
const { sources } = await import("../src/bootstrap/sources.ts");
const { router } = await import("expo-router");
const container = window.document.createElement("div");

window.document.body.append(container);

const root = createRoot(container);

/** One provider whose channels are each in one of `categories`. */
const provide = (categories: readonly string[], channels?: Channels) =>
  sources.state.set({
    kind: "ready",
    sources: [
      {
        id: "kade",
        label: "Kade TV",
        kind: "m3u",
        channels: channels ?? {
          kind: "ready",
          rows: categories.map((category, index) => ({
            key: `kade:${index}`,
            sourceId: "kade",
            title: `Channel ${index}`,
            number: null,
            category,
          })),
        },
      },
    ],
  });

const numbered = (length: number) =>
  Array.from({ length }, (_, index) => `Genre ${String(index).padStart(4, "0")}`);

const open = () => act(async () => root.render(h(FindScreen)));

async function type(text: string) {
  const input = container.querySelector("input")!;

  await act(async () => {
    // React listens to the DOM's own setter, past the one it puts on a controlled field.
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
      input,
      text,
    );
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

const rows = () =>
  [...container.querySelectorAll("button")].filter((button) =>
    /, (?:country|category), /.test(button.getAttribute("aria-label") ?? ""),
  );

const names = () => rows().map((row) => row.getAttribute("aria-label"));

beforeEach(() => {
  scrolled.lists.length = 0;
  vi.mocked(router.push).mockReset();
  vi.mocked(router.dismissTo).mockReset();
});

afterEach(async () => {
  if (container.querySelector("input")) await type("");
  await act(async () => root.render(null));
  vi.restoreAllMocks();
});

it.each([500, 1000])("opens on the first rows only of %i categories", async (length) => {
  const all = numbered(length);
  provide(all);
  await open();

  expect(names()[0]).toBe("Genre 0000, category, 1 channel");
  expect(rows().length).toBeGreaterThan(0);
  expect(rows().length).toBeLessThanOrEqual(20);

  // Text that matches everything shows no more of them.
  await type("genre");
  expect(rows().length).toBeLessThanOrEqual(20);

  // A row past the first ones is still found.
  await type(all.at(-1)!);
  expect(names()).toEqual([`${all.at(-1)}, category, 1 channel`]);
});

it("opens a result at the first tap with the keyboard up, and never clips its rows", async () => {
  provide(numbered(30));
  await open();
  await type("genre 0001");

  expect(scrolled.lists.length).toBeGreaterThan(0);

  for (const list of scrolled.lists)
    expect(list).toEqual({ keyboardShouldPersistTaps: "handled", removeClippedSubviews: false });
});

it("keeps a country and a category of the same name apart", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  provide(["Belgium", "Sports"]);
  await open();

  expect(names()).toEqual([
    "Belgium, country, 1 channel",
    "Belgium, category, 1 channel",
    "Sports, category, 1 channel",
  ]);

  await type("belg");
  expect(names()).toEqual(["Belgium, country, 1 channel", "Belgium, category, 1 channel"]);
  // React reports two rows under one key here.
  expect(errors).not.toHaveBeenCalled();

  await act(async () => rows()[0]!.click());
  expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith({
    pathname: "/(tabs)/(live)",
    params: { country: "Belgium" },
  });
  expect(router.push).not.toHaveBeenCalled();

  await act(async () => rows()[1]!.click());
  expect(router.push).toHaveBeenCalledExactlyOnceWith({
    pathname: "/(tabs)/(live)/category",
    params: { name: "Belgium" },
  });
  expect(router.dismissTo).toHaveBeenCalledOnce();
});

it("filters as the text changes and shows everything again once it is cleared", async () => {
  provide(["Belgium | News", "France | News", "Sports"]);
  await open();
  const all = names();
  expect(all).toHaveLength(5);

  const field = container.querySelector("input");
  await type("news");
  expect(names()).toEqual([
    "Belgium | News, category, 1 channel",
    "France | News, category, 1 channel",
  ]);

  await type("fra");
  expect(names()).toEqual(["France, country, 1 channel", "France | News, category, 1 channel"]);

  const clear = [...container.querySelectorAll("button")].find(
    (button) => button.getAttribute("aria-label") === "Clear",
  );

  await act(async () => clear!.click());
  expect(names()).toEqual(all);
  // The field sits outside the list, so it stays the same one, with its focus.
  expect(container.querySelector("input")).toBe(field);
});

const failure = { kind: "unexpected", detail: "" } as const;

it.each([
  ["ready", { kind: "ready", rows: [] }, "No country or category is called “zzz”.", undefined],
  [
    "loading",
    { kind: "loading" },
    "No country or category is called “zzz” yet.",
    "Loading channels from Kade TV.",
  ],
  [
    "failed",
    { kind: "failed", error: failure },
    "No country or category is called “zzz” in the channels that loaded.",
    "Couldn't load channels from Kade TV.",
  ],
] as const)(
  "says nothing is found only for typed text, with a %s provider's gap under it",
  async (_, channels, nothing, gap) => {
    provide([], channels);
    await open();
    const list = () => container.querySelector("section")!.textContent;

    expect(rows()).toHaveLength(0);
    expect(list()).toBe(gap ?? "");

    await type("zzz");
    expect(list()).toBe(`${nothing}${gap ?? ""}`);
  },
);

it("keeps a provider's gap under the results that did load", async () => {
  provide([], {
    kind: "loading",
    channels: [{ key: "kade:1", sourceId: "kade", title: "One", number: null, category: "Sports" }],
  });
  await open();

  expect(names()).toEqual(["Sports, category, 1 channel"]);
  expect(container.textContent).toContain("Loading channels from Kade TV.");
});
