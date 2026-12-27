import { Window } from "happy-dom";
import { act, createElement as h, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

const frame = vi.hoisted(() => ({ layout: "bar" as "bar" | "rail" }));

const flatLists = vi.hoisted(
  () =>
    [] as {
      stickyHeaderIndices?: readonly number[] | undefined;
      removeClippedSubviews?: boolean | undefined;
    }[],
);

vi.mock("react-native", () => {
  const view = ({
    children,
    onPress,
    onAccessibilityAction,
    onLongPress,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    onLongPress?: () => void;
    onAccessibilityAction?: (e: { nativeEvent: { actionName: string } }) => void;
  }) =>
    h(
      onPress ? "button" : "div",
      {
        onClick: onPress,
        onDoubleClick: onLongPress,
        onContextMenu: () => onAccessibilityAction?.({ nativeEvent: { actionName: "schedule" } }),
      },
      children,
    );

  return {
    View: view,
    Text: view,
    ScrollView: view,
    Pressable: view,
    TextInput: view,
    FlatList: ({
      data,
      renderItem,
      ListHeaderComponent,
      ListEmptyComponent,
      ListFooterComponent,
      stickyHeaderIndices,
      removeClippedSubviews,
    }: {
      data: unknown[];
      renderItem: (value: { item: unknown; index: number }) => ReactNode;
      ListHeaderComponent?: ReactNode;
      ListEmptyComponent?: ReactNode;
      ListFooterComponent?: ReactNode;
      stickyHeaderIndices?: readonly number[] | undefined;
      removeClippedSubviews?: boolean | undefined;
    }) => {
      flatLists.push({ stickyHeaderIndices, removeClippedSubviews });

      return h(
        "div",
        {},
        ListHeaderComponent,
        data.length
          ? data.map((item, i) => h("div", { key: i }, renderItem({ item, index: i })))
          : ListEmptyComponent,
        ListFooterComponent,
      );
    },
    BackHandler: { addEventListener: () => ({ remove() {} }) },
  };
});

vi.mock("@expo/vector-icons/MaterialIcons", () => ({ default: () => null }));

const params = vi.hoisted(() => ({ id: "custom", country: "" }));

vi.mock("expo-router", () => ({
  useSegments: () => ["(tabs)", "(live)"],
  useLocalSearchParams: () => params,
  useIsFocused: () => true,
  router: { back() {}, push: vi.fn() },
}));

vi.mock("../src/ui/focus.ts", () => ({
  useKeyboardFocus: () => ({ focused: false, handlers: {} }),
}));

vi.mock("../src/ui/icon-button.tsx", () => ({ IconButton: () => null }));

vi.mock("../src/ui/top-app-bar.tsx", () => ({ TopAppBar: () => null }));

vi.mock("../src/ui/sheet.tsx", () => ({
  Sheet: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
    visible ? h("section", {}, children) : null,
}));

vi.mock("../src/connect/connect-screen.tsx", () => ({ ConnectScreen: () => null }));

vi.mock("../src/navigation/screen.tsx", () => ({
  Screen: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("../src/live/chrome.tsx", () => {
  const view = ({ children }: { children?: ReactNode }) => children;

  return {
    RED: "red",
    RAISED_RULE: "gray",
    Body: view,
    Frame: ({ children, bar }: { children: ReactNode; bar: ReactNode }) =>
      h("div", {}, bar, children),
    Bar: ({ trailing }: { trailing: ReactNode }) => trailing,
    SheetTitle: view,
    FitSheet: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
      visible ? h("section", {}, children) : null,
    SheetRow: ({ label, onPress }: { label: string; onPress: () => void }) =>
      h("button", { onClick: onPress }, label),
    TextButton: ({ label, onPress }: { label: string; onPress: () => void }) =>
      h("button", { onClick: onPress }, label),
    Dialog: ({ title, actions }: { title: string; actions: ReactNode }) =>
      h("div", {}, title, actions),
    Snackbar: () => null,
    StatusLine: () => null,
    useFrame: () => ({ layout: frame.layout, framed: {} }),
    useLargeText: () => false,
    useGaps: () => ({}),
  };
});

vi.mock("../src/guide/grid.tsx", () => ({
  GuideGrid: ({ country }: { country: string }) => h("p", {}, `Guide grid for ${country}`),
}));

vi.mock("../src/player/instance.ts", () => ({ player: { play: vi.fn() } }));

vi.mock("../src/live/ui.tsx", async (importOriginal) => ({
  Empty: ({ title, body, action }: { title: string; body?: string; action?: ReactNode }) =>
    h("div", {}, title, body, action),
  NavRow: ({ label, onPress }: { label: string; onPress: () => void }) =>
    h("button", { onClick: onPress }, label),
  heldBack: (await importOriginal<typeof import("../src/live/ui.tsx")>()).heldBack,
  Channel: (await importOriginal<typeof import("../src/live/ui.tsx")>()).Channel,
  ListsSheet: (await importOriginal<typeof import("../src/live/ui.tsx")>()).ListsSheet,
  StillRows: () => null,
  Badge: () => null,
  Lines: () => null,
  NameDialog: () => null,
  Note: ({ children }: { children: ReactNode }) => h("p", {}, children),
  GapRows: () => null,
}));

vi.mock("../src/bootstrap/sources.ts", async () => {
  const { store } = await import("../src/platform/store.ts");

  return { sources: { state: store({ kind: "ready", sources: [] }) } };
});

vi.mock("../src/live/runtime.ts", async () => {
  const { listsOwner } = await import("../src/live/store.ts");

  return {
    lists: listsOwner({ readJson: () => null, writeJson() {} }, () => ({
      kind: "ready",
      sources: [],
    })),
  };
});

const window = new Window();

Object.assign(globalThis, { window, document: window.document });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const moduleName = "react-dom/client";

const { createRoot } = (await import(moduleName)) as {
  createRoot(container: ReturnType<typeof window.document.createElement>): {
    render(node: ReactNode): void;
  };
};

const { ListScreen } = await import("../src/live/list-screen.tsx");
const { LiveScreen } = await import("../src/live/screens.tsx");
const { sources } = await import("../src/bootstrap/sources.ts");
const { FAVOURITES } = await import("../src/live/store.ts");
const { lists } = await import("../src/live/runtime.ts");
const container = window.document.createElement("div");
const root = createRoot(container);

afterEach(async () => {
  await act(async () => root.render(null));
  frame.layout = "bar";
  flatLists.length = 0;
  params.country = "";
  sources.state.set({ kind: "ready", sources: [] });
});

it("offers Edit, Rename and Delete for an empty custom list", async () => {
  lists.state.set({ kind: "ready", lists: [{ id: "custom", name: "Empty", entries: [] }] });
  await act(async () => root.render(h(ListScreen)));

  const edit = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Edit",
  );

  expect(edit).toBeDefined();
  await act(async () => edit!.click());
  expect(container.textContent).toContain("Rename");
  expect(container.textContent).toContain("Delete list");
});

it("shows a failed read and retry on Live and For you without claiming no favourites", async () => {
  lists.state.set({ kind: "failed", lists: [] });
  await act(async () => root.render(h(LiveScreen)));
  expect(container.textContent).toContain("Couldn't read your lists.");
  expect(container.textContent).toContain("Try again");

  const tab = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "For you",
  );

  await act(async () => tab!.click());
  expect(container.textContent).toContain("Couldn't read your lists.");
  expect(container.textContent).not.toContain("No favourites yet.");
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Try again")!
      .click(),
  );
  expect(container.textContent).not.toContain("Couldn't read your lists.");
  expect(container.textContent).toContain("No favourites yet.");
});

it("keeps an unavailable favourite and its reason in For you with a country selected", async () => {
  params.country = "Belgium";
  sources.state.set({ kind: "ready", sources: [] });
  lists.state.set({
    kind: "ready",
    lists: [
      {
        id: FAVOURITES,
        name: "Favourites",
        entries: [{ sourceId: "removed", channelId: "news", title: "Saved News" }],
      },
    ],
  });
  await act(async () => root.render(h(LiveScreen)));
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "For you")!
      .click(),
  );
  expect(container.textContent).toContain("Saved News");
  expect(container.textContent).toContain("Its provider was removed.");
});

it.each([
  [
    "en-US",
    [
      "2 saved from Kade TV: channels still loading",
      "1 saved from Estuary: channels didn't load",
      "1 saved from Kade TV: channels didn't load",
    ],
  ],
  [
    "nl-NL",
    [
      "2 bewaard van Kade TV: zenders worden nog geladen",
      "1 bewaard van Estuary: zenders zijn niet geladen",
      "1 bewaard van Kade TV: zenders zijn niet geladen",
    ],
  ],
] as const)(
  "counts the favourites it can't show yet by provider and reason in %s",
  async (locale, notes) => {
    const { setLanguage } = await import("@mrstreamer/core/i18n");
    const failed = { kind: "failed", error: { kind: "unexpected", detail: "" } } as const;
    sources.state.set({
      kind: "ready",
      sources: [
        { id: "kade", label: "Kade TV", kind: "m3u", channels: { kind: "loading" } },
        { id: "estuary", label: "Estuary", kind: "m3u", channels: failed },
        { id: "kade-2", label: "Kade TV", kind: "m3u", channels: failed },
        { id: "listed", label: "Listed", kind: "m3u", channels: { kind: "ready", rows: [] } },
      ],
    });
    lists.state.set({
      kind: "ready",
      lists: [
        {
          id: FAVOURITES,
          name: "Favourites",
          // One provider no longer lists its channel and one was removed: both keep their rows.
          entries: ["kade", "estuary", "listed", "kade", "removed", "kade-2"].map(
            (sourceId, index) => ({ sourceId, channelId: `${index}`, title: `Saved ${index}` }),
          ),
        },
      ],
    });
    setLanguage({ locale, formats: locale });

    try {
      await act(async () => root.render(h(ListScreen, { favourites: true })));
      expect([...container.querySelectorAll("p")].map((note) => note.textContent)).toEqual(notes);
    } finally {
      setLanguage({ locale: "en-US", formats: "en-US" });
    }
  },
);

it("opens Settings from the Providers shortcut", async () => {
  const { router } = await import("expo-router");
  await act(async () => root.render(h(LiveScreen)));

  const providers = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Providers",
  );

  expect(providers).toBeDefined();
  await act(async () => providers!.click());
  expect(router.push).toHaveBeenCalledWith("/settings");
});

it("opens the Guide tab with the selected country", async () => {
  params.country = "Belgium";
  await act(async () => root.render(h(LiveScreen)));
  const tab = [...container.querySelectorAll("button")].find((b) => b.textContent === "Guide");
  expect(tab).toBeDefined();
  await act(async () => tab!.click());
  expect(container.textContent).toContain("Guide grid for Belgium");
});

it("opens the channel Schedule through its Live accessibility action", async () => {
  sources.state.set({
    kind: "ready",
    sources: [
      {
        id: "source",
        label: "Provider",
        kind: "m3u",
        channels: {
          kind: "ready",
          rows: [
            { key: "source:news", sourceId: "source", title: "News", number: null, category: null },
          ],
        },
      },
    ],
  });
  const { Channel } = await import("../src/live/ui.tsx");
  const { router } = await import("expo-router");
  await act(async () =>
    root.render(
      h(Channel, { entry: { sourceId: "source", channelId: "news", title: "News" }, onLists() {} }),
    ),
  );
  const row = container.querySelector("button");
  expect(row).toBeTruthy();
  await act(async () => {
    row!.dispatchEvent(new window.Event("contextmenu", { bubbles: true }));
  });
  expect(router.push).toHaveBeenLastCalledWith("/guide/schedule?source=source&channel=news");
});

it.each([
  ["en-US", "Guide", "Schedule"],
  ["nl-NL", "Gids", "Zendschema"],
] as const)(
  "opens and closes the Live hold sheet Schedule in %s",
  async (locale, guide, schedule) => {
    const { setLanguage } = await import("@mrstreamer/core/i18n");
    const { router } = await import("expo-router");
    setLanguage({ locale, formats: locale });
    sources.state.set({
      kind: "ready",
      sources: [
        {
          id: "source",
          label: "Provider",
          kind: "m3u",
          channels: {
            kind: "ready",
            rows: [
              {
                key: "source:news",
                sourceId: "source",
                title: "News",
                number: null,
                category: null,
              },
            ],
          },
        },
      ],
    });
    lists.state.set({ kind: "ready", lists: [] });

    try {
      await act(async () => root.render(h(LiveScreen)));
      expect([...container.querySelectorAll("button")].some((b) => b.textContent === guide)).toBe(
        true,
      );

      const row = [...container.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("News"),
      );

      expect(row).toBeDefined();
      await act(async () => row!.dispatchEvent(new window.Event("dblclick", { bubbles: true })));

      const action = [...container.querySelectorAll("button")].find(
        (b) => b.textContent === schedule,
      );

      expect(action).toBeDefined();
      await act(async () => action!.click());
      expect(container.querySelector("section")).toBeNull();
      expect(router.push).toHaveBeenLastCalledWith("/guide/schedule?source=source&channel=news");
    } finally {
      setLanguage({ locale: "en-US", formats: "en-US" });
    }
  },
);

it("keeps Android subview clipping off on Live lists across portrait and landscape rotations", async () => {
  sources.state.set({
    kind: "ready",
    sources: [
      {
        id: "source",
        label: "Provider",
        kind: "m3u",
        channels: {
          kind: "ready",
          rows: [
            {
              key: "source:news",
              sourceId: "source",
              title: "News",
              number: 1,
              category: "General",
            },
          ],
        },
      },
    ],
  });
  lists.state.set({ kind: "ready", lists: [] });

  const renderAt = async (layout: "bar" | "rail") => {
    frame.layout = layout;
    flatLists.length = 0;
    await act(async () => root.render(h(LiveScreen)));
    const rendered = flatLists.at(-1);
    expect(rendered).toBeDefined();

    return rendered!;
  };

  const portrait = await renderAt("bar");
  expect(portrait.stickyHeaderIndices).toEqual([1]);
  expect(portrait.removeClippedSubviews).toBe(false);

  const landscape = await renderAt("rail");
  expect(landscape.stickyHeaderIndices).toBeUndefined();
  expect(landscape.removeClippedSubviews).toBe(false);
  expect(container.textContent).toContain("News");

  const returned = await renderAt("bar");
  expect(returned.stickyHeaderIndices).toEqual([1]);
  expect(returned.removeClippedSubviews).toBe(false);
  expect(container.textContent).toContain("News");
});
