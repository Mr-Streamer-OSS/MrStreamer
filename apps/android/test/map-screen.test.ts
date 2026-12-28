import { setLanguage } from "@mrstreamer/core/i18n";
import type { Locale } from "@mrstreamer/contracts/language";
import type { Listing } from "@mrstreamer/contracts/guide";
import { Window } from "happy-dom";
import { act, createElement as h, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A channel's mapping: what its Guide id preview says when the guide answers, then can't be read.

const service = vi.hoisted(() => ({ preview: vi.fn(), awake: true }));

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "test" } } }));

vi.mock("expo-file-system", () => ({ File: class {}, Paths: {} }));

vi.mock("@expo/vector-icons/MaterialIcons", () => ({ default: () => null }));

vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));

vi.mock("expo-router", () => ({
  router: { back: vi.fn() },
  useSegments: () => ["(tabs)", "(live)"],
  useLocalSearchParams: () => ({ source: "xtream:a", channel: "1" }),
}));

vi.mock("react-native", () => {
  const box = ({ children }: { children?: ReactNode }) => h("div", {}, children);

  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    ScrollView: box,
    SectionList: () => null,
    Text: box,
    TextInput: () => null,
    View: box,
    useWindowDimensions: () => ({ width: 400, fontScale: 1 }),
  };
});

vi.mock("../src/bootstrap/sources.ts", () => ({ sources: {} }));

vi.mock("../src/navigation/open.ts", () => ({ destinationIn: () => "(live)" }));

vi.mock("../src/navigation/screen.tsx", () => ({
  Screen: ({ children }: { children: ReactNode }) => h("main", {}, children),
}));

vi.mock("../src/platform/locale.ts", () => ({ useLocale: () => {} }));

vi.mock("../src/guide/ui.tsx", () => ({
  text: {},
  guideColors: {},
  Button: ({ label, onPress }: { label: string; onPress: () => void }) =>
    h("button", { onClick: onPress }, label),
  Icon: () => null,
  Labelled: ({ children }: { children: ReactNode }) => h("div", {}, children),
  Press: () => null,
  useFieldFocus: () => ({ focused: false, onFocus() {}, onBlur() {} }),
}));

vi.mock("../src/guide/guide-sources.ts", () => ({ guides: { useLinks: () => [] } }));

vi.mock("../src/guide/hooks.ts", () => ({
  useAwake: () => service.awake,
  useGuideStart() {},
  useListingRevision: () => 0,
  useMapInput: () => input,
}));

vi.mock("../src/guide/runtime.ts", () => ({
  guide: {
    awake: { get: () => service.awake },
    guideIdsOf: () => ["news.tv"],
    preview: service.preview,
  },
}));

const input = {
  channels: new Map([["xtream:a", [{ id: "1", key: "xtream:a:1", title: "News" }]]]),
  mappings: new Map([["xtream:a:1", "news.uk"]]),
  providers: new Map([["xtream:a", "Estuary"]]),
  categories: new Map(),
};

import { ChannelMapScreen } from "../src/guide/map-screen.tsx";

const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const REACT_DOM = "react-dom/client";

const { createRoot } = (await import(REACT_DOM)) as {
  createRoot(container: ReturnType<typeof window.document.createElement>): {
    render(node: ReactNode): void;
    unmount(): void;
  };
};

const start = new Date(2026, 10, 3, 12).getTime();

const answer = (title: string): { guide: string; listing: Listing } => ({
  guide: "xtream:a",
  listing: { now: { start, stop: start + 3600_000, title, description: null }, next: null },
});

let container: ReturnType<typeof window.document.createElement>;
let root: ReturnType<typeof createRoot>;

const draw = () => act(async () => root.render(h(ChannelMapScreen)));

const press = (label: string) =>
  act(async () => {
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label);

    if (!button) throw new Error(`Missing ${label}: ${container.textContent}`);
    button.click();
  });

beforeEach(() => {
  service.awake = true;
  service.preview.mockReset();
  container = window.document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  setLanguage({ locale: "en-US", formats: "en-US" });
});

it.each<[Locale, string, string]>([
  ["en-US", "The guide couldn't be read", "Try again"],
  ["nl-NL", "De gids kon niet worden gelezen", "Opnieuw proberen"],
])(
  "offers another try in %s when a guide id's preview can't be read",
  async (locale, failed, again) => {
    setLanguage({ locale, formats: locale });
    service.preview.mockRejectedValue(new Error("disk"));
    await draw();
    expect(container.textContent).toContain(failed);
    expect(container.textContent).not.toContain("No guide has programmes for this id now");

    service.preview.mockResolvedValue(answer("Six o'clock"));
    await press(again);
    expect(service.preview).toHaveBeenLastCalledWith("xtream:a:1", "news.uk", expect.anything());
    expect(container.textContent).toContain("Six o'clock");
    expect(container.textContent).not.toContain(failed);
  },
);

it("keeps the last answer when reading it again fails, and reads only in the foreground", async () => {
  service.preview.mockResolvedValue(answer("Six o'clock"));
  await draw();
  expect(container.textContent).toContain("Six o'clock");
  service.awake = false;
  await draw();
  expect(service.preview).toHaveBeenCalledTimes(1);
  service.preview.mockRejectedValue(new Error("disk"));
  service.awake = true;
  await draw();
  expect(service.preview).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("Six o'clock");
  expect(container.textContent).toContain("The guide couldn't be read");
  expect([...container.querySelectorAll("button")].map((b) => b.textContent)).toContain(
    "Try again",
  );
});

it.each(["answers", "fails"] as const)(
  "says nothing of a preview that %s in the background before a render follows it",
  async (settle) => {
    const held = Promise.withResolvers<null>();
    service.preview.mockReturnValue(held.promise);
    await draw();
    const before = container.textContent;
    await act(async () => {
      service.awake = false;

      if (settle === "answers") held.resolve(null);
      else held.reject(new Error("disk"));
    });
    expect(container.textContent).toBe(before);
  },
);
