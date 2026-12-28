import type { GuideRefusal, GuidesHealth } from "../src/guide/guide-sources.ts";
import { setLanguage } from "@mrstreamer/core/i18n";
import { Window, type HTMLElement } from "happy-dom";
import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Settings > Guides while the added guides can't be read, with React DOM on a happy-dom window
// over a stand-in for their owner: what it says, and which way out it offers.

const scenario = vi.hoisted(() => ({
  calls: [] as string[],
  refusal: null as GuideRefusal | null,
  announced: [] as string[],
  /** What `retry` finds the list to be, when it changes. */
  found: null as GuidesHealth | null,
}));

const stores = await vi.hoisted(async () => {
  const { store } = await import("../src/platform/store.ts");

  return {
    health: store<GuidesHealth>("ready"),
    sources: store({ kind: "ready", sources: [] }),
  };
});

vi.mock("../src/guide/guide-sources.ts", async () => {
  const { useStore } = await import("../src/platform/store.ts");

  return {
    GUIDE_LIMIT: 8,
    MAPPING_MAX: 512,
    LINK_MAX: 8192,
    NAME_MAX: 200,
    guides: {
      health: stores.health.get,
      useHealth: () => useStore(stores.health),
      useLinks: () => [],
      useMappings: () => new Map(),
      add: async (link: string, name: string) => {
        scenario.calls.push(`add ${link.length} ${name.length}`);

        return scenario.refusal;
      },
      retry: async () => {
        scenario.calls.push("retry");

        if (scenario.found) stores.health.set(scenario.found);
      },
      startOver: async () => {
        scenario.calls.push("start over");

        if (!scenario.refusal) stores.health.set("ready");

        return scenario.refusal;
      },
    },
  };
});

vi.mock("../src/bootstrap/sources.ts", () => ({ sources: { state: stores.sources } }));

vi.mock("../src/guide/hooks.ts", () => ({ useGuideStart: () => {} }));

vi.mock("../src/guide/runtime.ts", () => ({ guide: {}, useGuideStatus: () => {} }));

vi.mock("../src/platform/locale.ts", () => ({ useLocale: () => {} }));

vi.mock("../src/navigation/open.ts", () => ({ destinationIn: () => "live" }));

vi.mock("../src/navigation/screen.tsx", () => ({
  Screen: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("../src/library/parts.tsx", () => ({ Icon: () => null }));

vi.mock("../src/ui/icon-button.tsx", () => ({ IconButton: () => null }));

vi.mock("../src/ui/sheet.tsx", () => ({ Sheet: () => null }));

vi.mock("../src/live/chrome.tsx", async () => {
  const { createElement: h } = await import("react");

  return {
    SheetRow: () => null,
    SheetTitle: () => null,
    TextButton: (p: { label: string; accessibilityLabel?: string; onPress: () => void }) =>
      h("button", { "aria-label": p.accessibilityLabel, onClick: p.onPress }, p.label),
    Dialog: ({
      visible,
      title,
      body,
      actions,
    }: {
      visible: boolean;
      title: string;
      body: string;
      actions: ReactNode;
    }) => (visible ? h("dialog", { open: true }, h("h1", null, title), body, actions) : null),
  };
});

vi.mock("../src/ui/focus.ts", () => ({
  useKeyboardFocus: () => ({ focused: false, handlers: {} }),
}));

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));

vi.mock("expo-router", () => ({ router: {}, useSegments: () => [] }));

vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));

vi.mock("react-native", async () => {
  const { createElement: h } = await import("react");

  interface Props {
    children?: ReactNode;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }

  const view = (tag: string) => (p: Props) =>
    h(
      tag,
      { "aria-label": p.accessibilityLabel, disabled: p.disabled, onClick: p.onPress },
      p.children,
    );

  return {
    View: view("div"),
    ScrollView: view("div"),
    Text: view("span"),
    Pressable: view("button"),
    TextInput: (p: {
      accessibilityLabel?: string;
      value: string;
      maxLength?: number;
      onChangeText: (value: string) => void;
    }) =>
      h("input", {
        "aria-label": p.accessibilityLabel,
        value: p.value,
        maxLength: p.maxLength,
        onInput: (event: { currentTarget: { value: string } }) =>
          p.onChangeText(event.currentTarget.value),
      }),
    AccessibilityInfo: {
      announceForAccessibility: (words: string) => void scenario.announced.push(words),
    },
    useWindowDimensions: () => ({ width: 412, height: 915, fontScale: 1 }),
  };
});

const { GuidesScreen } = await import("../src/guide/guides-screen.tsx");
const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const reactDom = "react-dom/client";

const { createRoot } = (await import(reactDom)) as {
  createRoot(container: HTMLElement): { render(node: ReactNode): void; unmount(): void };
};

let root: ReturnType<typeof createRoot>;
let container: HTMLElement;

beforeEach(() => {
  scenario.calls.length = 0;
  scenario.announced.length = 0;
  scenario.refusal = null;
  scenario.found = null;
});

afterEach(() => {
  act(() => root.unmount());
  setLanguage({ locale: "en-US", formats: "en-US" });
});

function show(health: GuidesHealth) {
  stores.health.set(health);
  container = window.document.createElement("div");
  window.document.body.append(container);
  root = createRoot(container);
  act(() => root.render(createElement(GuidesScreen)));
}

const buttons = (within: string) => [...container.querySelectorAll(`${within} button`)];
const page = () => buttons(":scope > div").map((button) => button.textContent);

const press = (label: string, within = ":scope > div") =>
  act(async () => {
    buttons(within)
      .find((button) => button.textContent === label)!
      .dispatchEvent(new window.Event("click", { bubbles: true }));
  });

const type = (label: string, value: string) =>
  act(async () => {
    const input = container.querySelector(`input[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });

it("offers only Retry for a list that can't be read now", async () => {
  show("unreadable");
  expect(container.textContent).toContain("Couldn't read your added guides");
  expect(page()).toEqual(["Retry"]);
  await press("Retry");
  expect(scenario.calls).toEqual(["retry"]);
  expect(scenario.announced).toEqual(["Couldn't read your added guides"]);
  act(() => stores.health.set("ready"));
  expect(container.textContent).toContain("Add guide");
});

it("starts a damaged list over only once confirmed, and stays when that isn't saved", async () => {
  show("damaged");
  expect(container.textContent).toContain("Couldn't read your added guides");
  expect(page()).toEqual(["Start over"]);
  await press("Start over");
  expect(container.querySelector("dialog")!.textContent).toBe(
    "Start over?This clears your added guides and channel mappings.CancelStart over",
  );
  expect(buttons("dialog").map((button) => button.getAttribute("aria-label"))).toEqual([
    "Cancel",
    "Start over",
  ]);
  await press("Cancel", "dialog");
  expect(container.querySelector("dialog")).toBeNull();
  expect(scenario.calls).toEqual([]);

  scenario.refusal = "saving";
  await press("Start over");
  await press("Start over", "dialog");
  // Under what it is about, not over it.
  expect(container.textContent).toBe(
    "Couldn't read your added guidesStart overCouldn't save. Nothing changed.",
  );
  expect(page()).toEqual(["Start over"]);

  scenario.refusal = null;
  await press("Start over");
  await press("Start over", "dialog");
  expect(scenario.calls).toEqual(["start over", "start over"]);
  expect(container.textContent).toContain("Add guide");
  expect(container.textContent).not.toContain("Couldn't");
});

it("says when Retry finds the list damaged, and drops an earlier failure", async () => {
  show("damaged");
  scenario.refusal = "saving";
  await press("Start over");
  await press("Start over", "dialog");
  act(() => stores.health.set("unreadable"));
  scenario.announced.length = 0;
  await press("Retry");
  expect(container.textContent).toBe("Couldn't read your added guidesRetry");
  scenario.found = "damaged";
  await press("Retry");
  expect(page()).toEqual(["Start over"]);
  expect(scenario.announced).toEqual([
    "Couldn't read your added guides",
    "Couldn't read your added guides. Start over",
  ]);
});

it("says it in Dutch", async () => {
  setLanguage({ locale: "nl-NL", formats: "nl-NL" });
  show("damaged");
  expect(container.textContent).toContain("Je toegevoegde gidsen konden niet worden gelezen");
  expect(page()).toEqual(["Opnieuw beginnen"]);
  await press("Opnieuw beginnen");
  expect(container.querySelector("dialog")!.textContent).toContain(
    "Dit wist je toegevoegde gidsen en zendertoewijzingen.",
  );
});

it("passes a too long name on whole, to be refused rather than cut", async () => {
  show("ready");
  await type("XMLTV link", "https://guide.test/epg");
  await type("Name, Optional", "n".repeat(201));
  expect(
    container.querySelector('input[aria-label="Name, Optional"]')!.getAttribute("maxlength"),
  ).toBeNull();
  scenario.refusal = "long-name";
  await press("Add");
  expect(scenario.calls).toEqual(["add 22 201"]);
  expect(container.textContent).toContain("A name is at most 200 characters");
});
