import { Window } from "happy-dom";
import { act, createElement as h, useImperativeHandle, useState, type ReactNode } from "react";
import { vi } from "vitest";

const ui = vi.hoisted(() => ({
  scroll: (_offset: number) => {},
  scrollToOffset: vi.fn(),
  /** Mounts the list's rows from `first` up to `end` alone, as a native list does those near. */
  mountRows: (_first: number, _end: number) => {},
  /** Tells the list that its rows from `first` up to `end` are those in view. */
  viewRows: (_first: number, _end: number) => {},
  focused: true,
  /** What the guide says; `setAwake` tells React too. */
  awake: true,
  setAwake: (_awake: boolean) => {},
  /** The guide's listing revision, which React hears nothing of. */
  revision: 0,
  accessibilityFocus: vi.fn(),
  /** The label of each button as it is drawn, a row's own and its programmes' among them. */
  drawn: [] as string[],
  params: {
    query: "news",
    country: "",
    source: "source",
    channel: "0",
    day: "" as string | undefined,
  },
  push: vi.fn(),
  play: vi.fn(),
  openShared: vi.fn(),
  back: vi.fn(),
  input: (_s: string) => {},
  backHandler: (): boolean => false,
  dimensions: { width: 400, fontScale: 1 },
  status: { availability: "available", stale: false, error: null as string | null },
  links: [] as { id: string }[],
  retryChannels: vi.fn(),
  schedule: vi.fn(),
  scheduleView: {
    programmes: [] as { start: number; stop: number; title: string; detail: string }[],
    loading: false,
    failed: false,
    busy: false,
    more: null as (() => void) | null,
    retry: vi.fn(),
    status: null as { availability: string; stale: boolean; error: string | null } | null,
  },
  search: vi.fn(),
  swipe: (_dx: number, _dy: number) => {},
}));

vi.mock("../src/player/instance.ts", () => ({ player: { play: ui.play } }));

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "test" } } }));

vi.mock("expo-file-system", async () => (await import("./phone-files.ts")).module);

vi.mock("@expo/vector-icons/MaterialIcons", () => ({ default: () => null }));

vi.mock("expo-router", () => ({
  useIsFocused: () => ui.focused,
  useSegments: () => ["(tabs)", "(live)"],
  useLocalSearchParams: () => ui.params,
  router: {
    push: ui.push,
    back: ui.back,
    setParams: (p: Partial<typeof ui.params>) => Object.assign(ui.params, p),
  },
}));

vi.mock("../src/navigation/open.ts", () => ({
  destinationIn: () => "(live)",
  useOpenShared: () => ui.openShared,
}));

vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));

vi.mock("../src/navigation/screen.tsx", () => ({
  Screen: ({ children, detail }: { children: ReactNode; detail?: { content: ReactNode } }) =>
    h("main", {}, children, detail?.content),
}));

vi.mock("../src/guide/ui.tsx", () => ({
  text: {},
  guideColors: {},
  Press: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityState,
    style,
    disabled,
  }: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel: string;
    accessibilityState?: { selected?: boolean };
    disabled?: boolean;
    style?: unknown;
  }) => {
    ui.drawn.push(accessibilityLabel);

    return h(
      "button",
      {
        disabled,
        onClick: onPress,
        "aria-label": accessibilityLabel,
        "aria-selected": accessibilityState?.selected,
        "data-style": JSON.stringify(style),
      },
      children,
    );
  },
  Button: ({ label, onPress }: { label: string; onPress: () => void }) =>
    h("button", { onClick: onPress }, label),
  Still: ({ text }: { text: string }) => h("p", {}, text),
  Icon: () => null,
  Progress: () => null,
  OutOfDate: ({ label }: { label: string }) => h("p", {}, label),
}));

vi.mock("../src/live/chrome.tsx", () => ({
  useFrame: () => ({ layout: "bar", framed: {} }),
  Frame: ({ bar, children }: { bar: ReactNode; children: ReactNode }) =>
    h("main", {}, bar, children),
  Body: ({ children }: { children: ReactNode }) => h("div", {}, children),
  Bar: ({
    title,
    trailing,
    leading,
  }: {
    title: ReactNode;
    trailing?: ReactNode;
    leading: { onPress: () => void };
  }) => h("header", {}, h("button", { onClick: leading.onPress }, "Back"), title, trailing),
  TextButton: ({
    label,
    accessibilityLabel,
    onPress,
  }: {
    label: string;
    accessibilityLabel?: string;
    onPress: () => void;
  }) => h("button", { onClick: onPress, "aria-label": accessibilityLabel }, label),
}));

vi.mock("react-native", () => ({
  View: ({ children, style }: { children: ReactNode; style?: unknown }) =>
    h("div", { "data-style": JSON.stringify(style) }, children),
  AccessibilityInfo: { sendAccessibilityEvent: ui.accessibilityFocus },
  Pressable: ({
    children,
    accessibilityLabel,
    onPress,
  }: {
    children: ReactNode;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) => h("button", { "aria-label": accessibilityLabel, onClick: onPress }, children),
  TextInput: ({ value, onChangeText }: { value: string; onChangeText: (s: string) => void }) => {
    ui.input = onChangeText;

    return h("input", {
      value,
      onChange: (e: { target: { value: string } }) => onChangeText(e.target.value),
    });
  },
  BackHandler: {
    addEventListener: (_name: string, handler: () => boolean) => {
      ui.backHandler = handler;

      return {
        remove() {
          ui.backHandler = () => false;
        },
      };
    },
  },
  Text: ({
    children,
    ref,
    style,
    numberOfLines,
    maxFontSizeMultiplier,
    accessibilityRole,
  }: {
    children: ReactNode;
    ref?: React.Ref<HTMLSpanElement>;
    style?: unknown;
    numberOfLines?: number;
    maxFontSizeMultiplier?: number;
    accessibilityRole?: string;
  }) =>
    h(
      "span",
      {
        ref,
        role: accessibilityRole,
        "data-lines": numberOfLines,
        "data-max-font-scale": maxFontSizeMultiplier,
        "data-style": style ? JSON.stringify(style) : undefined,
      },
      children,
    ),
  ScrollView: ({ children, style }: { children: ReactNode; style?: unknown }) =>
    h("div", { "data-style": JSON.stringify(style) }, children),
  useWindowDimensions: () => ui.dimensions,
  PanResponder: {
    create: (handlers: {
      onMoveShouldSetPanResponder: (event: null, gesture: { dx: number; dy: number }) => boolean;
      onPanResponderRelease: (event: null, gesture: { dx: number; dy: number }) => void;
    }) => {
      ui.swipe = (dx, dy) => {
        if (handlers.onMoveShouldSetPanResponder(null, { dx, dy }))
          handlers.onPanResponderRelease(null, { dx, dy });
      };

      return { panHandlers: {} };
    },
  },
  FlatList: ({
    data,
    renderItem,
    ListEmptyComponent,
    ListHeaderComponent,
    ListFooterComponent,
    onViewableItemsChanged,
    ref,
    onScroll,
    keyExtractor,
  }: {
    ref?: React.Ref<{ scrollToOffset: typeof ui.scrollToOffset }>;
    onScroll?: (e: { nativeEvent: { contentOffset: { y: number } } }) => void;
    data: { readonly key: string }[];
    keyExtractor?: (item: { readonly key: string }) => string;
    renderItem: (p: { item: unknown; index: number }) => ReactNode;
    ListEmptyComponent?: ReactNode;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
    onViewableItemsChanged?: (p: { viewableItems: { item: unknown }[] }) => void;
  }) => {
    useImperativeHandle(ref, () => ({ scrollToOffset: ui.scrollToOffset }));
    ui.scroll = (y) => onScroll?.({ nativeEvent: { contentOffset: { y } } });
    const [[first, end], setMounted] = useState([0, Infinity]);
    ui.mountRows = (from, to) => setMounted([from, to]);
    ui.viewRows = (from, to) =>
      onViewableItemsChanged?.({ viewableItems: data.slice(from, to).map((item) => ({ item })) });

    // Native viewability can report more than the contract permits. The screen must bound it.
    return h(
      "section",
      {},
      ListHeaderComponent,
      h(
        "button",
        {
          onClick: () =>
            onViewableItemsChanged?.({
              viewableItems: data.slice(0, 30).map((item) => ({ item })),
            }),
        },
        "Show visible",
      ),
      data.length
        ? data.slice(first, end).map((item, n) => {
            const key = keyExtractor?.(item) ?? String(first + n);

            return h("div", { key, "data-row": key }, renderItem({ item, index: first + n }));
          })
        : ListEmptyComponent,
      ListFooterComponent,
    );
  },
}));

vi.mock("../src/bootstrap/sources.ts", async () => {
  const { store } = await import("../src/platform/store.ts");

  return { sources: { state: store({ kind: "ready", sources: [] }) } };
});

vi.mock("../src/guide/guide-sources.ts", () => ({ guides: { useLinks: () => ui.links } }));

vi.mock("../src/guide/hooks.ts", async () => {
  const { store, useStore } = await import("../src/platform/store.ts");
  const awake = store(true);
  ui.setAwake = (value) => {
    ui.awake = value;
    awake.set(value);
  };

  return {
    useGuideStart() {},
    useAwake: () => useStore(awake),
    useListingRevision: () => 0,
    useProgramme: () => ({ pending: false, value: null, failed: false }),
    useSchedule: () => ui.scheduleView,
  };
});

vi.mock("../src/guide/runtime.ts", async () => {
  const { store } = await import("../src/platform/store.ts");

  return {
    catalogueFailures: store(new Set<string>()),
    retryGuideChannels: ui.retryChannels,
    useGuideStatus() {},
    guide: {
      channels: () =>
        new Map([
          [
            "source",
            Array.from({ length: 40 }, (_, i) => ({
              key: `source:${i}`,
              id: String(i),
              title: `Channel ${i}`,
            })),
          ],
        ]),
      channel: (key: string) => ({ key, title: `Channel ${key.split(":").at(-1)}` }),
      awake: { get: () => ui.awake },
      listingRevision: { get: () => ui.revision },
      withdrawals: { subscribe: () => () => {} },
      withdrawn: () => 0,
      renew() {},
      programmeStatus: () => ui.status,
      status: () => ui.status,
      schedule: ui.schedule,
      search: ui.search,
    },
  };
});

const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const REACT_DOM = "react-dom/client";

const { createRoot } = (await import(REACT_DOM)) as {
  createRoot(container: ReturnType<typeof window.document.createElement>): {
    render(node: ReactNode): void;
    unmount(): void;
  };
};

export async function mount(node: ReactNode, resetWindow = true) {
  const container = window.document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(node));
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Show visible")
      ?.click(),
  );

  const now = [...container.querySelectorAll("button")].find((b) => b.textContent === "Now");

  if (now && resetWindow) await act(async () => now.click());

  return {
    container,
    render: async (next: ReactNode) => act(async () => root.render(next)),
    close: async () => act(async () => root.unmount()),
    click: async (label: string) =>
      act(async () => {
        const button = [...container.querySelectorAll("button")].find(
          (b) => b.textContent === label || b.getAttribute("aria-label") === label,
        );

        if (!button) throw new Error(`Missing ${label}`);
        button.click();
      }),
  };
}

export { ui };
