import { Window, type HTMLElement } from "happy-dom";
import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fixture } from "./library-fixture.ts";
import { libraryModel } from "../src/library/model.ts";

// Which picture each place asks TMDB for, by the pixels it covers on the phone's screen.

const phone = vi.hoisted(() => ({ density: 3, width: 412 }));
const route = vi.hoisted(() => ({ params: {} as Record<string, string> }));

vi.mock("expo-router", () => ({
  useLocalSearchParams: () => route.params,
  useSegments: () => ["(tabs)", "movies"],
  useIsFocused: () => true,
  router: { setParams: () => {}, push: () => {}, navigate: () => {}, back: () => {} },
}));

vi.mock("../src/bootstrap/sources.ts", () => ({ sources: {} }));

vi.mock("../src/platform/storage.ts", () => ({
  readJson: () => ({}),
  readJsonResult: () => ({ kind: "read", value: {} }),
  writeJson: () => {},
}));

vi.mock("@expo/vector-icons/MaterialIcons", () => ({ default: () => null }));

vi.mock("react-native-safe-area-context", async () => {
  const { createContext } = await import("react");
  const insets = { top: 0, left: 0, right: 0, bottom: 0 };

  return {
    SafeAreaInsetsContext: createContext(insets),
    useSafeAreaInsets: () => insets,
    SafeAreaProvider: ({ children }: { children: ReactNode }) => children,
  };
});

vi.mock("react-native", async () => {
  const { createElement: h, Fragment } = await import("react");

  const view =
    (tag: string) =>
    ({ children }: { children?: ReactNode }) =>
      h(tag, null, children);

  return {
    View: view("div"),
    Text: view("span"),
    ScrollView: view("div"),
    Pressable: view("button"),
    TextInput: () => null,
    Modal: () => null,
    Image: ({ source }: { source: { uri: string } }) => h("img", { src: source.uri }),
    FlatList: <T>(p: {
      data: readonly T[];
      keyExtractor(item: T): string;
      renderItem(info: { item: T }): ReactNode;
    }) =>
      h(
        "div",
        null,
        p.data.map((item) => h(Fragment, { key: p.keyExtractor(item) }, p.renderItem({ item }))),
      ),
    PixelRatio: { get: () => phone.density },
    useWindowDimensions: () => ({ width: phone.width, height: 900 }),
    AccessibilityInfo: { sendAccessibilityEvent: () => {} },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
  };
});

const { Artwork } = await import("../src/library/parts.tsx");
const { BrowseScreen, DetailsScreen, SearchScreen } = await import("../src/library/screens.tsx");
const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const reactDom = "react-dom/client";

const { createRoot } = (await import(reactDom)) as {
  createRoot(container: HTMLElement): { render(node: ReactNode): void; unmount(): void };
};

let root: ReturnType<typeof createRoot> | undefined;

function show(node: ReactNode) {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(node));

  return () => [
    ...new Set(Array.from(container.querySelectorAll("img"), (each) => each.getAttribute("src"))),
  ];
}

beforeEach(() => {
  phone.density = 3;
  phone.width = 412;
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  window.document.body.innerHTML = "";
  route.params = {};
});

const tmdb = (size: string, name = "poster") => `https://image.tmdb.org/t/p/${size}/${name}.jpg`;

/** The poster link most providers give. */
const POSTER = tmdb("w600_and_h900_bestv2");

/** A library whose titles, backdrops and episodes have the pictures a provider links. */
async function illustrated() {
  const { source } = fixture();

  const model = libraryModel({
    language: () => "en",
    now: () => 1793700100000,
    sources: () => [
      {
        ...source,
        catalogue: async () => {
          const lists = await source.catalogue();
          const pictured = <T extends object>(row: T) => ({ ...row, posterUrl: POSTER });

          return {
            ...lists,
            movies: lists.movies.map(pictured),
            series: lists.series.map(pictured),
          };
        },
        details: async (kind: "movie" | "series", id: string) => {
          const details = await source.details(kind, id);

          return {
            ...details,
            backdropUrl: tmdb("w1280", "backdrop"),
            episodes: details.episodes.map((episode) => ({
              ...episode,
              stillUrl: tmdb("w780", "still"),
            })),
          };
        },
      },
    ],
  });

  await model.refresh();

  return model;
}

/** The picture asked for in a frame of this size. */
function asked(url: string, width: number, height: number, landscape = false) {
  const shown = show(createElement(Artwork, { url, width, height, radius: 8, landscape }));
  const [src] = shown();
  act(() => root?.unmount());

  return src;
}

it.each([
  { width: 412, density: 2.625, size: "w342" },
  { width: 412, density: 3, size: "w342" },
  // Two wider posters to a row.
  { width: 360, density: 3, size: "w500" },
  // Beside the rail.
  { width: 800, density: 2, size: "w342" },
])(
  "asks for grid posters at $size on a $width dp screen at $density",
  async ({ size, ...screen }) => {
    Object.assign(phone, screen);
    const model = await illustrated();
    route.params = { tab: "all" };
    const shown = show(createElement(BrowseScreen, { kind: "movie", model }));
    expect(shown()).toEqual([tmdb(size)]);
  },
);

it("asks for the smallest posters in Search's rows", async () => {
  const model = await illustrated();
  route.params = { query: "Movie" };
  const shown = show(createElement(SearchScreen, { model }));
  await vi.waitFor(async () => {
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    expect(shown()).toEqual([tmdb("w154")]);
  });
});

it.each([2, 3])(
  "sizes episode stills and leaves the backdrop over them whole at %s",
  async (on) => {
    phone.density = on;
    const model = await illustrated();
    route.params = { kind: "series", title: model.made("series").list("all")[0]!.key };
    const shown = show(createElement(DetailsScreen, { model }));
    await act(async () => {});
    expect(shown()).toEqual([tmdb("w1280", "backdrop"), tmdb("w342", "still")]);
  },
);

it("asks for more pixels on a denser screen", () => {
  const sizes = [1, 2, 3, 4].map((density) => {
    phone.density = density;

    return asked(tmdb("original"), 64, 36);
  });

  expect(sizes).toEqual([tmdb("w154"), tmdb("w154"), tmdb("w342"), tmdb("w342")]);
});

it("never asks for a larger picture than the one linked", () => {
  phone.density = 3.75;
  expect(asked(POSTER, 171, 256)).toBe(POSTER);
  expect(asked(tmdb("w185"), 171, 256)).toBe(tmdb("w185"));
});

it("sizes a poster whose link names no width by its frame's width", () => {
  expect(asked(tmdb("original"), 120, 180)).toBe(tmdb("w342"));
});

it.each([
  { linked: "w780", density: 2, size: "w780" },
  { linked: "w780", density: 3, size: "w780" },
  { linked: "w1280", density: 2.625, size: "w780" },
  { linked: "w1280", density: 3, size: "w1280" },
  { linked: "original", density: 3, size: "w1280" },
])(
  "asks for $size of a $linked backdrop to fill a poster's height at $density",
  ({ linked, density, size }) => {
    phone.density = density;
    expect(asked(tmdb(linked, "backdrop"), 120, 180, true)).toBe(tmdb(size, "backdrop"));
  },
);

it.each([
  "https://provider.invalid/t/p/w600/poster.jpg",
  "http://provider.invalid:8080/images/poster.jpg",
  "https://provider.invalid/image?of=https://image.tmdb.org/t/p/w780/poster.jpg",
  "file:///data/user/0/app/files/downloads/t/p/w780/poster.jpg",
])("leaves a picture from elsewhere as linked: %s", (url) => {
  expect(asked(url, 40, 60)).toBe(url);
});

it("reads the linked width from TMDB's path, not from what follows it", () => {
  const query = "?from=/t/p/w92/poster.jpg";
  expect(asked(tmdb("original") + query, 40, 60)).toBe(tmdb("w154") + query);
});

it.each([
  [0, 60],
  [-40, 60],
  [NaN, 60],
  [Infinity, 60],
  [40, 0],
  [40, NaN],
])("leaves a picture as linked in a frame without a size: %s by %s", (width, height) => {
  expect(asked(tmdb("original"), width, height)).toBe(tmdb("original"));
  expect(asked(tmdb("original"), width, height, true)).toBe(tmdb("original"));
});
