import { createRoot, document, type Root } from "./dom.ts";
import * as React from "react";
import type { LiveCatalogue, ProviderChannel } from "@mrstreamer/core/provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Catalogue } from "../src/account.ts";
import { buildLibrary } from "../src/library.ts";

// Home's On now shelf: deduplicates resolved joined channels before slicing to 12 slots so a
// channel whose lead stream changed never appears twice with a duplicate React key or pushes out
// another recent channel.

const scenario = vi.hoisted(() => ({
  catalogue: { kind: "loading" } as Catalogue,
}));

vi.mock("react-native", async () => (await import("./react-native.ts")).reactNative);

vi.mock("expo-router", () => ({
  useIsFocused: () => true,
  router: { push: () => undefined, navigate: () => undefined },
}));

vi.mock("expo-video", () => ({ VideoView: () => null }));

vi.mock("expo-file-system", () => import("./native-files.ts"));

vi.mock("../src/account.ts", () => ({
  useRoster: () => ({ kind: "ready", members: [] }),
  members: () => [],
  useCatalogue: () => scenario.catalogue,
  playChannel: () => undefined,
  retry: () => undefined,
  retryChannels: () => undefined,
}));

vi.mock("../src/titles.ts", () => ({
  useTitleLists: () => ({ kind: "loading" }),
  titleLists: () => ({ kind: "loading" }),
  titlesWorkedOut: () => true,
  useMetadataVersion: () => 0,
  useCollections: () => null,
  useHasTitles: () => false,
  named: <T>(title: T) => title,
}));

vi.mock("../src/resume.ts", () => ({
  openDetails: () => undefined,
  resume: () => undefined,
  useContinueWatching: () => [],
}));

vi.mock("../src/playback.ts", () => ({
  usePlayback: () => ({ phase: { kind: "idle" } }),
  channelStatus: () => null,
  openWatch: () => undefined,
  player: () => null,
  retry: () => undefined,
  setMuted: () => undefined,
}));

vi.mock("../src/viewing.ts", () => ({
  removeFromContinue: async () => undefined,
  useViewing: () => null,
  useViewingStatus: () => ({ kind: "ready" }),
  retryViewing: async () => true,
}));

vi.mock("../src/watchlist.ts", () => ({
  useWatchlist: () => [],
  useWatchlistStatus: () => ({ kind: "ready" }),
  retryWatchlist: () => true,
  watchlistRows: () => [],
}));

vi.mock("../src/favourites.ts", () => ({ useFavourites: () => null }));

vi.mock("../src/guide-ui.tsx", () => ({
  openSchedule: () => undefined,
  ProgrammeLines: () => null,
  programmePresentation: () => ({ line: null, next: null }),
  useGuideListings: () => ({ value: undefined, now: 0 }),
}));

vi.mock("../src/errors.ts", () => ({ failureOf: () => ({ headline: "", advice: "" }) }));

vi.mock("../src/header.tsx", () => ({ tabHref: (_tab: string, screen: string) => `/${screen}` }));

vi.mock("../src/glass.tsx", () => ({ Glass: () => null, IconButton: () => null }));

vi.mock("../src/loading.tsx", async () => {
  const { createElement, Fragment } = await import("react");

  const pass = ({ children }: { children?: React.ReactNode }) =>
    createElement(Fragment, null, children);

  return {
    Docked: pass,
    Placeholders: () => null,
    Placeholder: () => null,
    libraryStatus: () => null,
    useDockInset: () => 0,
  };
});

vi.mock("../src/ui.tsx", async () => {
  const { createElement } = await import("react");

  return {
    colors: { text: "#FFFFFF", dim: "#A1A1A6", line: "#2C2C2E" },
    ChannelLogo: () => null,
    Message: () => null,
    Notice: () => null,
    TextButton: ({ label, testID }: { label: string; testID?: string }) =>
      createElement("button", { "data-testid": testID }, label),
  };
});

vi.mock("../src/titles-ui.tsx", () => ({
  PlaceholderShelf: () => null,
  ShelfHead: () => null,
  Shelf: () => null,
}));

const storage = await import("../src/storage.ts");
const { default: Home } = await import("../src/app/(tabs)/(home)/index.tsx");

const stream = (id: string, name: string, number: number): ProviderChannel => ({
  id,
  name,
  number,
  logoUrl: null,
  categoryIds: ["news"],
  adult: false,
  guideId: null,
  catchupDays: null,
});

function libraryOf(channels: readonly ProviderChannel[]) {
  const catalogue: LiveCatalogue = {
    categories: [{ id: "news", name: "NL | News" }],
    channels,
  };

  return buildLibrary([{ subscriptionId: "a", label: "Home", catalogue }]);
}

let container: ReturnType<typeof document.createElement>;
let root: Root | null = null;

function draw() {
  if (!root) {
    container = document.createElement("div");
    root = createRoot(container);
  }

  React.act(() => root!.render(React.createElement(Home)));
}

const onNowIds = () =>
  [...container.querySelectorAll('[data-testid^="home-channel-"]')].map((node) =>
    node.getAttribute("data-testid")!.slice("home-channel-".length),
  );

beforeEach(() => {
  scenario.catalogue = { kind: "loading" };
  storage.writeState(() => ({ subscription: null, recent: [], recentChannels: [], region: null }));
});

afterEach(() => {
  const mounted = root;

  if (mounted) React.act(() => mounted.unmount());
  root = null;
  storage.writeState(() => ({ subscription: null, recent: [], recentChannels: [], region: null }));
});

describe("Home's On now recent channels", () => {
  it("deduplicates joined channels before slicing to 12 slots and keeps the 12th channel", () => {
    // Channel 1 has two qualities ("1-hd" and "1-fhd") joined into one channel.
    const channels: ProviderChannel[] = [
      stream("1-fhd", "NL | Channel 1 FHD", 1),
      stream("1-hd", "NL | Channel 1 HD", 2),
      ...Array.from({ length: 11 }, (_, at) =>
        stream(String(at + 2), `NL | Channel ${at + 2} HD`, at + 3),
      ),
    ];

    const library = libraryOf(channels);
    const joined = library.byKey.get("a:1-fhd")!;
    expect(library.byKey.get("a:1-hd")).toBe(joined);

    // State holds both stream IDs of the joined channel plus 11 other channels (13 keys total).
    storage.writeState((state) => ({
      ...state,
      recentChannels: [
        "a:1-fhd",
        "a:2",
        "a:3",
        "a:1-hd",
        "a:4",
        "a:5",
        "a:6",
        "a:7",
        "a:8",
        "a:9",
        "a:10",
        "a:11",
        "a:12",
      ],
    }));

    const errors: unknown[][] = [];

    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args);
    });

    try {
      scenario.catalogue = { kind: "ready", library, failing: [] };
      draw();

      expect(onNowIds()).toEqual([
        joined.key,
        "a:2",
        "a:3",
        "a:4",
        "a:5",
        "a:6",
        "a:7",
        "a:8",
        "a:9",
        "a:10",
        "a:11",
        "a:12",
      ]);
      expect(errors.flat().join(" ")).not.toContain("same key");
    } finally {
      spy.mockRestore();
    }
  });

  it("drops old variant keys when re-remembering a joined channel whose lead quality changed", () => {
    const channels: ProviderChannel[] = [
      stream("1-fhd", "NL | Channel 1 FHD", 1),
      stream("1-hd", "NL | Channel 1 HD", 2),
      ...Array.from({ length: 11 }, (_, at) =>
        stream(String(at + 2), `NL | Channel ${at + 2} HD`, at + 3),
      ),
    ];

    const library = libraryOf(channels);
    const joined = library.byKey.get("a:1-fhd")!;

    // 12 distinct channels watched: Channel 1 was previously remembered under "a:1-hd".
    storage.writeState((state) => ({
      ...state,
      recentChannels: [
        "a:2",
        "a:3",
        "a:1-hd",
        "a:4",
        "a:5",
        "a:6",
        "a:7",
        "a:8",
        "a:9",
        "a:10",
        "a:11",
        "a:12",
      ],
    }));

    // Playing the joined channel again under its new lead key ("a:1-fhd") with its variant aliases
    // replaces "a:1-hd" instead of duplicating it and pushing out "a:12".
    storage.rememberChannel(
      joined.key,
      joined.variants.map((variant) => `${joined.subscriptionId}:${variant.id}`),
    );

    expect(storage.readState().recentChannels).toEqual([
      joined.key,
      "a:2",
      "a:3",
      "a:4",
      "a:5",
      "a:6",
      "a:7",
      "a:8",
      "a:9",
      "a:10",
      "a:11",
      "a:12",
    ]);
  });
});
