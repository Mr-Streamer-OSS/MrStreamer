import { setLanguage, resolveLanguage } from "@mrstreamer/core/i18n";
import { ownedKey } from "@mrstreamer/contracts/subscription";
import { Window, type HTMLElement } from "happy-dom";
import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixture } from "./library-fixture.ts";
import { libraryModel } from "../src/library/model.ts";

// End-to-end Android version memory tests: real `platform/storage.ts`, real `library/versions.ts`,
// and real `DetailsScreen` from `library/screens.tsx` over a virtual document directory.

const disk = vi.hoisted(() => ({
  files: new Map<string, string>(),
  dirs: new Set<string>(),
  refuseRead: new Set<string>(),
  refuseList: false,
  refuseWrite: false,
}));

const route = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  segments: ["(tabs)", "movies", "library", "details"] as string[],
}));

vi.mock("expo-file-system", () => ({
  Paths: { document: "test-doc" },
  Directory: class {
    list() {
      if (disk.refuseList) throw new Error("EACCES");

      return [...disk.files.keys(), ...disk.dirs].map((name) => ({ name }));
    }
  },
  File: class {
    readonly name: string;
    constructor(_folder: string, name: string) {
      this.name = name;
    }
    get exists() {
      return disk.files.has(this.name);
    }
    textSync() {
      if (disk.refuseRead.has(this.name)) throw new Error("EACCES");
      const text = disk.files.get(this.name);

      if (text === undefined) throw new Error("ENOENT");

      return text;
    }
    create() {
      if (disk.refuseWrite) throw new Error("EROFS");
      disk.files.set(this.name, "");
    }
    writeSync(text: string) {
      if (disk.refuseWrite) throw new Error("EROFS");
      disk.files.set(this.name, text);
    }
    moveSync(target: { name: string }) {
      if (disk.refuseWrite) throw new Error("EROFS");
      disk.files.set(target.name, this.textSync());
      disk.files.delete(this.name);
    }
  },
}));

vi.mock("expo-router", () => ({
  useLocalSearchParams: () => route.params,
  useSegments: () => route.segments,
  useIsFocused: () => true,
  router: {
    setParams: (next: Record<string, string>) => Object.assign(route.params, next),
    push: vi.fn(),
    navigate: vi.fn(),
    back: vi.fn(),
  },
}));

vi.mock("../src/bootstrap/sources.ts", () => ({ sources: {} }));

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

  interface Props {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { selected?: boolean; checked?: boolean };
    onPress?(): void;
    onChangeText?(value: string): void;
    value?: string;
    visible?: boolean;
  }

  const view = (tag: string) => (p: Props) =>
    h(
      tag,
      {
        "aria-label": p.accessibilityLabel,
        role: p.accessibilityRole,
        "aria-selected": p.accessibilityState?.selected,
        "aria-checked": p.accessibilityState?.checked,
        onClick: p.onPress,
      },
      p.children,
    );

  return {
    View: view("div"),
    Text: view("span"),
    ScrollView: view("div"),
    Pressable: view("button"),
    TextInput: (p: Props) =>
      h("input", {
        "aria-label": p.accessibilityLabel,
        value: p.value,
        onInput: (e: { target: { value: string } }) => p.onChangeText?.(e.target.value),
      }),
    Modal: (p: Props) => (p.visible ? h("dialog", { open: true }, p.children) : null),
    Image: () => null,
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
    useWindowDimensions: () => ({ width: 412, height: 900 }),
    AccessibilityInfo: { sendAccessibilityEvent: () => {} },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
  };
});

const { DetailsScreen } = await import("../src/library/screens.tsx");
const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const reactDom = "react-dom/client";

const { createRoot } = (await import(reactDom)) as {
  createRoot(container: HTMLElement): {
    render(node: import("react").ReactNode): void;
    unmount(): void;
  };
};

let root: ReturnType<typeof createRoot> | undefined;

function show(node: ReactNode) {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(node));

  return container;
}

function press(container: ReturnType<typeof show>, label: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (b) => b.getAttribute("aria-label") === label,
  );

  if (!button) throw new Error(`Missing ${label}`);
  act(() => button.click());
}

function openVersionSheet(container: ReturnType<typeof show>) {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    b.getAttribute("aria-label")?.startsWith("Version:"),
  );

  if (!button) throw new Error("Missing Version button");
  act(() => button.click());
}

async function multiVersionModel() {
  const { source } = fixture();

  const second = {
    ...source,
    id: "second-source",
    label: "Living room",
    catalogue: async () => {
      const catalogue = await source.catalogue();

      return {
        ...catalogue,
        movies: catalogue.movies.map((m) => ({
          ...m,
          id: `hd-${m.id}`,
          name: m.name.replace("4K", "HD"),
        })),
      };
    },
  };

  const model = libraryModel({ sources: () => [source, second], language: () => "en" });
  await model.refresh();
  const title = model.made("movie").list("all")[0]!;
  const firstVersion = title.versions.find((v) => v.subscriptionId === source.id)!;
  const secondVersion = title.versions.find((v) => v.subscriptionId === second.id)!;

  return { model, title, firstKey: ownedKey(firstVersion), secondKey: ownedKey(secondVersion) };
}

beforeEach(() => {
  disk.files.clear();
  disk.dirs.clear();
  disk.refuseRead.clear();
  disk.refuseList = false;
  disk.refuseWrite = false;
  route.params = {};
  setLanguage(resolveLanguage("en-US", []));
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  window.document.body.innerHTML = "";
});

describe("Android library version persistence (B004)", () => {
  it.each([
    {
      label: "unreadable library-versions.json",
      seed: () => {
        disk.files.set("library-versions.json", JSON.stringify({ "other:movie": "source:other" }));
        disk.refuseRead.add("library-versions.json");
      },
      recover: () => {
        disk.refuseRead.delete("library-versions.json");
      },
    },
    {
      label: "invalid JSON in library-versions.json",
      seed: () => {
        disk.files.set("library-versions.json", "{ broken");
      },
      recover: () => {
        disk.files.set("library-versions.json", JSON.stringify({ "other:movie": "source:other" }));
      },
    },
    {
      label: "unexpected JSON array in library-versions.json",
      seed: () => {
        disk.files.set("library-versions.json", "[]");
      },
      recover: () => {
        disk.files.set("library-versions.json", JSON.stringify({ "other:movie": "source:other" }));
      },
    },
    {
      label: "literal JSON null in library-versions.json",
      seed: () => {
        disk.files.set("library-versions.json", "null");
      },
      recover: () => {
        disk.files.set("library-versions.json", JSON.stringify({ "other:movie": "source:other" }));
      },
    },
    {
      label: "orphaned library-versions.json.next without committed file",
      seed: () => {
        disk.files.set(
          "library-versions.json.next",
          JSON.stringify({ "other:movie": "source:other" }),
        );
      },
      recover: () => {
        disk.files.set("library-versions.json", JSON.stringify({ "other:movie": "source:other" }));
        disk.files.delete("library-versions.json.next");
      },
    },
  ])(
    "preserves disk bytes, surfaces the failure on Details, and saves on retry after $label",
    async ({ seed, recover }) => {
      const { model, title, secondKey } = await multiVersionModel();
      seed();
      const before = new Map(disk.files);

      route.params = { kind: "movie", title: title.key };
      const shown = show(createElement(DetailsScreen, { model }));
      await act(async () => {});

      expect(shown.textContent).toContain("Couldn't read saved versions.");
      expect(disk.files).toEqual(before);

      // Picking a version while the file is broken must not overwrite disk.
      openVersionSheet(shown);

      const secondOption = Array.from(
        shown.querySelectorAll<HTMLElement>('dialog button[role="radio"]'),
      ).find((b) => b.getAttribute("aria-label")?.includes("Living room"))!;

      act(() => secondOption.click());
      await act(async () => {});
      expect(route.params.version).toBe(secondKey);
      expect(disk.files).toEqual(before);
      expect(shown.textContent).toContain("Couldn't save version.");

      // Once the file becomes readable again, Try again merges and saves cleanly.
      recover();
      press(shown, "Try again");
      await act(async () => {});
      expect(shown.textContent).not.toContain("Couldn't save version.");
      expect(shown.textContent).not.toContain("Couldn't read saved versions.");
      expect(JSON.parse(disk.files.get("library-versions.json")!)).toEqual({
        "other:movie": "source:other",
        [title.key]: secondKey,
      });
    },
  );

  it("retries reading saved versions once the file becomes readable again and translates copy", async () => {
    const { model } = await multiVersionModel();
    const title = model.made("movie").list("all")[1]!;
    const secondVersion = title.versions.find((v) => v.subscriptionId === "second-source")!;
    const secondKey = ownedKey(secondVersion);
    const initial = JSON.stringify({ "other:movie": "source:other", [title.key]: secondKey });
    disk.files.set("library-versions.json", initial);
    disk.refuseRead.add("library-versions.json");

    route.params = { kind: "movie", title: title.key };
    const shown = show(createElement(DetailsScreen, { model }));
    await act(async () => {});

    expect(shown.textContent).toContain("Couldn't read saved versions.");
    expect(shown.querySelector('button[aria-label="Version: Automatic"]')).not.toBeNull();

    act(() => setLanguage(resolveLanguage("nl-NL", [])));
    expect(shown.textContent).toContain("Opgeslagen versies konden niet worden gelezen.");
    act(() => setLanguage(resolveLanguage("en-US", [])));

    disk.refuseRead.delete("library-versions.json");
    press(shown, "Try again");
    await act(async () => {});
    expect(shown.textContent).not.toContain("Couldn't read saved versions.");
    expect(shown.querySelector('button[aria-label="Version: Automatic"]')).toBeNull();
    expect(disk.files.get("library-versions.json")).toBe(initial);
  });

  it("retries saving after a disk write refusal and preserves other saved choices", async () => {
    const { model, title, secondKey } = await multiVersionModel();
    const initial = JSON.stringify({ "other:movie": "source:other" });
    disk.files.set("library-versions.json", initial);
    disk.refuseWrite = true;

    route.params = { kind: "movie", title: title.key };
    const shown = show(createElement(DetailsScreen, { model }));
    await act(async () => {});
    expect(shown.textContent).not.toContain("Couldn't read saved versions.");

    openVersionSheet(shown);

    const secondOption = Array.from(
      shown.querySelectorAll<HTMLElement>('dialog button[role="radio"]'),
    ).find((b) => b.getAttribute("aria-label")?.includes("Living room"))!;

    act(() => secondOption.click());
    await act(async () => {});
    expect(shown.textContent).toContain("Couldn't save version.");
    expect(disk.files.get("library-versions.json")).toBe(initial);

    disk.refuseWrite = false;
    press(shown, "Try again");
    await act(async () => {});
    expect(shown.textContent).not.toContain("Couldn't save version.");
    expect(JSON.parse(disk.files.get("library-versions.json")!)).toEqual({
      "other:movie": "source:other",
      [title.key]: secondKey,
    });
  });

  it("writes the existing flat JSON map format on a fresh install with no error notice", async () => {
    const { model, title, secondKey } = await multiVersionModel();
    route.params = { kind: "movie", title: title.key };
    const shown = show(createElement(DetailsScreen, { model }));
    await act(async () => {});

    expect(shown.textContent).not.toContain("Couldn't read saved versions.");
    expect(shown.textContent).not.toContain("Couldn't save version.");

    openVersionSheet(shown);

    const secondOption = Array.from(
      shown.querySelectorAll<HTMLElement>('dialog button[role="radio"]'),
    ).find((b) => b.getAttribute("aria-label")?.includes("Living room"))!;

    act(() => secondOption.click());
    await act(async () => {});
    expect(shown.textContent).not.toContain("Couldn't save version.");
    expect(JSON.parse(disk.files.get("library-versions.json")!)).toEqual({
      [title.key]: secondKey,
    });
  });

  it("never overwrites an existing unreadable library-versions.json with only the new pick", async () => {
    const { model, title, secondKey } = await multiVersionModel();
    const saved = JSON.stringify({ "other:movie": "source:other" });
    disk.files.set("library-versions.json", saved);
    disk.refuseRead.add("library-versions.json");

    route.params = { kind: "movie", title: title.key };
    const shown = show(createElement(DetailsScreen, { model }));
    await act(async () => {});

    openVersionSheet(shown);

    const secondOption = Array.from(
      shown.querySelectorAll<HTMLElement>('dialog button[role="radio"]'),
    ).find((b) => b.getAttribute("aria-label")?.includes("Living room"))!;

    act(() => secondOption.click());
    await act(async () => {});

    // Disk file must NOT have been replaced with `{ [title.key]: secondKey }`.
    expect(disk.files.get("library-versions.json")).toBe(saved);
    expect(shown.textContent).toContain("Couldn't save version.");

    disk.refuseRead.delete("library-versions.json");
    press(shown, "Try again");
    await act(async () => {});
    expect(JSON.parse(disk.files.get("library-versions.json")!)).toEqual({
      "other:movie": "source:other",
      [title.key]: secondKey,
    });
  });
});
