import { createRoot, document, Event } from "./dom.ts";
import { formatDate, setLanguage } from "@mrstreamer/core/i18n";
import type { Locale } from "@mrstreamer/contracts/language";
import type { HTMLInputElement } from "happy-dom";
import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GuideLink, GuideRefusal, GuidesHealth } from "../src/guide-sources.ts";
import type { GuideStatus } from "../src/guide.ts";

// Settings > Guides and Map channels, with React DOM on a happy-dom window over stand-ins for the
// guide owners: what each guide's row says, the add form's refusals, Remove's confirmation, and a
// channel's mapping with its preview. No saved link is ever on screen.

const scenario = vi.hoisted(() => ({
  sheet: null as { options: readonly string[]; pick: (index: number) => void } | null,
  alert: null as {
    title: string;
    body: string;
    buttons: readonly { text: string; onPress?: () => void }[];
  } | null,
  calls: [] as string[],
  announced: [] as string[],
  /** What `retry` finds the list to be, when it changes. */
  found: null as GuidesHealth | null,
  refusal: null as GuideRefusal | null,
  statuses: new Map<string, Partial<GuideStatus>>(),
  ownIds: [] as string[],
  previews: new Map<string, unknown>(),
  previewFailure: null as Error | null,
  channel: undefined as string | string[] | undefined,
  secrets: [] as { id: string; kind: "xtream" | "m3u"; label: string }[],
  retryable: true,
}));

const stores = await vi.hoisted(async () => {
  const { store } = await import("../src/store.ts");

  return {
    health: store<GuidesHealth>("ready"),
    links: store<readonly GuideLink[]>([]),
    mappings: store<ReadonlyMap<string, string>>(new Map()),
    failed: store(false),
    snapshot: store(0),
  };
});

vi.mock("expo-file-system", () => import("./native-files.ts"));

vi.mock("expo-symbols", () => ({ SymbolView: () => null }));

vi.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ channel: scenario.channel }),
  useNavigation: () => ({ setOptions: () => undefined }),
  router: {
    push: (to: import("expo-router").Href) => scenario.calls.push(`push ${JSON.stringify(to)}`),
    back: () => scenario.calls.push("back"),
  },
}));

vi.mock("react-native", async () => ({
  ...(await import("./react-native.ts")).reactNative,
  AccessibilityInfo: {
    announceForAccessibility: (words: string) => void scenario.announced.push(words),
  },
  ActionSheetIOS: {
    showActionSheetWithOptions: (
      { options }: { options: readonly string[] },
      pick: (index: number) => void,
    ) => {
      scenario.sheet = { options, pick };
    },
  },
  Alert: {
    alert: (title: string, body: string, buttons: { text: string; onPress?: () => void }[]) => {
      scenario.alert = { title, body, buttons };
    },
  },
}));

vi.mock("../src/header.tsx", () => ({
  useTabs: () => null,
  tabHref: (tab: string, screen: string) => (tab === "(home)" ? `/${screen}` : `/${tab}/${screen}`),
}));

vi.mock("../src/account.ts", async () => {
  const { useStore } = await import("../src/store.ts");

  const members = () => [
    ...scenario.secrets.map(({ id, kind, label }) => ({
      entry: { id, kind },
      label,
      needsSecret: true,
      live: { kind: "idle" },
    })),
    ...(scenario.retryable
      ? [
          {
            entry: { id: "home", kind: "xtream" },
            label: "Home",
            needsSecret: false,
            live: { kind: "failed" },
          },
        ]
      : []),
  ];

  return {
    useRoster: () => ({ kind: "ready", members: members() }),
    retryChannels: () => {
      scenario.calls.push("retry channels");
      stores.failed.set(false);
    },
    useCatalogue: () =>
      useStore(stores.failed)
        ? { kind: "failed", member: members()[0] }
        : {
            kind: "ready",
            failing: [],
            library: {
              channels: [{ key: "home:7", title: "BBC Two HD" }],
              byKey: new Map([
                ["home:7", { key: "home:7", title: "BBC Two HD" }],
                ["home:1", { key: "home:1", title: "BBC One HD" }],
              ]),
              placeOf: new Map([["home:7", "United Kingdom · Entertainment"]]),
              labels: new Map([["home", "Living room"]]),
              regions: [],
            },
          },
  };
});

vi.mock("../src/guide-sources.ts", async () => {
  const { useStore } = await import("../src/store.ts");
  const { health, links, mappings } = stores;
  const log = (call: string) => scenario.calls.push(call);

  return {
    GUIDE_LIMIT: 8,
    MAPPING_MAX: 512,
    LINK_MAX: 8192,
    NAME_MAX: 200,
    guides: {
      health: health.get,
      useHealth: () => useStore(health),
      async retry() {
        log("retry");

        if (scenario.found) health.set(scenario.found);
      },
      async startOver() {
        log("start over");

        if (scenario.refusal) return scenario.refusal;
        health.set("ready");

        return null;
      },
      useLinks: () => useStore(links),
      useMappings: () => useStore(mappings),
      async add(link: string, name: string) {
        log(`add ${name}`);

        if (scenario.refusal) return scenario.refusal;
        const url = new URL(link);
        links.set((now) => [
          ...now,
          { id: "xmltv-new", origin: url.origin, name: name || null, locked: false },
        ]);

        return null;
      },
      async replace(id: string, link: string) {
        // The link's host, so the log holds no secret.
        log(`replace ${id} ${URL.parse(link)?.host ?? "?"}`);

        return scenario.refusal;
      },
      async remove(id: string) {
        log(`remove ${id}`);
      },
      async refresh(id: string) {
        log(`refresh ${id}`);
      },
      async map(key: string, id: string | null) {
        log(`map ${key} ${id}`);

        return scenario.refusal;
      },
    },
  };
});

vi.mock("../src/guide.ts", () => ({
  guide: {
    subscribe: (listener: () => void) => stores.snapshot.subscribe(listener),
    getSnapshot: () => {
      stores.snapshot.get();

      return scenario.statuses;
    },
    status: (id: string): GuideStatus => ({
      availability: "unknown",
      activity: "idle",
      fetchedAt: null,
      stale: false,
      error: null,
      ...scenario.statuses.get(id),
    }),
    guideIdsOf: () => scenario.ownIds,
    preview: async (_: string, id: string) => {
      if (scenario.previewFailure) throw scenario.previewFailure;

      return scenario.previews.get(id) ?? null;
    },
  },
}));

const { GuidesScreen, GuideMapEditor, GuideMapScreen } = await import("../src/guides-screen.tsx");
const { default: GuideMapRoute } = await import("../src/app/(tabs)/(home)/guide-map.tsx");

const SECRET = "https://epg.example.com/guide.xml?token=s3cret";
const AT = new Date(2026, 9, 29, 10, 12).getTime();

let unmount = () => {};

beforeEach(() => {
  stores.health.set("ready");
  stores.links.set([]);
  stores.mappings.set(new Map());
  stores.failed.set(false);
});

afterEach(() => {
  unmount();
  scenario.sheet = null;
  scenario.alert = null;
  scenario.calls.length = 0;
  scenario.announced.length = 0;
  scenario.found = null;
  scenario.refusal = null;
  scenario.statuses.clear();
  scenario.ownIds = [];
  scenario.previews.clear();
  scenario.previewFailure = null;
  scenario.channel = undefined;
  setLanguage({ locale: "en-US", formats: "en-US" });
  scenario.secrets = [];
  scenario.retryable = true;
});

async function render(element: React.ReactElement) {
  const container = document.createElement("div");
  const root = createRoot(container);
  await React.act(async () => root.render(element));
  unmount = () => React.act(() => root.unmount());
  const find = (id: string) => container.querySelector(`[data-testid="${id}"]`);

  return {
    container,
    text: (id: string) => find(id)?.textContent ?? null,
    label: (id: string) => find(id)?.getAttribute("aria-label") ?? null,
    press: (id: string) =>
      React.act(async () => {
        find(id)!.dispatchEvent(new Event("click", { bubbles: true }));
      }),
    type: (id: string, value: string) =>
      React.act(async () => {
        // React tracks the value it last rendered; setting it through the prototype lets the
        // input event read as a change.
        const input = find(id) as HTMLInputElement;
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }),
  };
}

it("shows a refusal inline, then adds the guide by its host, never its link", async () => {
  const screen = await render(React.createElement(GuidesScreen));
  await screen.type("guides-xmltv-link", SECRET);
  scenario.refusal = "duplicate";
  await screen.press("guides-submit");
  expect(screen.text("guides-refusal")).toBe("That guide is added already");

  scenario.refusal = null;
  await screen.type("guides-xmltv-link", `${SECRET}&again`);
  expect(screen.text("guides-refusal")).toBeNull();
  await screen.press("guides-submit");
  expect(scenario.calls).toEqual(["add ", "add "]);
  expect(screen.label("guides-xmltv-new")).toBe("epg.example.com, Not downloaded yet");
  expect(screen.container.innerHTML).not.toContain("s3cret");
});

it.each([
  ["http://tv.example.net:8080", "tv.example.net:8080"],
  ["http://tv.example.net:80", "tv.example.net"],
  ["https://tv.example.net:443", "tv.example.net"],
])("names an unnamed guide at %s as %s", async (origin, name) => {
  stores.links.set([{ id: "xmltv-a", origin, name: null, locked: false }]);
  const screen = await render(React.createElement(GuidesScreen));
  expect(screen.label("guides-xmltv-a")).toBe(`${name}, Not downloaded yet`);
});

it("says why a guide failed and that its last good guide stays; a locked one asks for its link", async () => {
  stores.links.set([
    { id: "xmltv-a", origin: "https://a.example", name: "Sport", locked: false },
    { id: "xmltv-b", origin: "https://b.example", name: null, locked: true },
    { id: "xmltv-c", origin: "https://c.example", name: "News", locked: false },
  ]);
  scenario.statuses.set("xmltv-a", {
    availability: "available",
    fetchedAt: AT,
    error: "network",
  });
  scenario.statuses.set("xmltv-c", { activity: "loading" });
  const screen = await render(React.createElement(GuidesScreen));
  expect(screen.label("guides-xmltv-a")).toBe(
    `Sport, The guide's server didn't answer, Showing the guide from ${formatDate(AT, "day")} ${formatDate(AT, "time")}`,
  );
  expect(screen.label("guides-xmltv-b")).toBe("b.example, Enter the link again");
  expect(screen.label("guides-xmltv-c")).toBe("News, Downloading");

  await screen.press("guides-xmltv-b");
  const sheet = scenario.sheet!;
  expect(sheet.options).toEqual(["Enter link", "Remove", "Cancel"]);
  await React.act(async () => sheet.pick(0));
  expect(screen.container.textContent).toContain("New link for b.example");
  await screen.type("guides-xmltv-link", SECRET);
  await screen.press("guides-submit");
  expect(scenario.calls).toEqual(["replace xmltv-b epg.example.com"]);
});

it("removes a guide only once Remove is confirmed", async () => {
  stores.links.set([{ id: "xmltv-a", origin: "https://a.example", name: "Sport", locked: false }]);
  const screen = await render(React.createElement(GuidesScreen));
  await screen.press("guides-xmltv-a");
  const sheet = scenario.sheet!;
  expect(sheet.options).toEqual(["Refresh", "Replace link", "Remove", "Cancel"]);
  React.act(() => sheet.pick(sheet.options.indexOf("Remove")));
  expect(scenario.alert!.title).toBe("Remove Sport?");
  expect(scenario.calls).toEqual([]);
  React.act(() => scenario.alert!.buttons.find((each) => each.text === "Remove")!.onPress!());
  expect(scenario.calls).toEqual(["remove xmltv-a"]);
});

const buttons = (screen: Awaited<ReturnType<typeof render>>) => [
  ...screen.container.querySelectorAll("button"),
];

const labels = (screen: Awaited<ReturnType<typeof render>>) =>
  buttons(screen).map((button) => button.textContent);

const click = (screen: Awaited<ReturnType<typeof render>>, label: string) =>
  React.act(async () => {
    buttons(screen)
      .find((button) => button.textContent === label)!
      .dispatchEvent(new Event("click", { bubbles: true }));
  });

it("offers only Retry for a list that can't be read now", async () => {
  stores.health.set("unreadable");
  const screen = await render(React.createElement(GuidesScreen));
  expect(screen.container.textContent).toContain("Couldn't read your added guides");
  expect(labels(screen)).toEqual(["Retry"]);
  await click(screen, "Retry");
  expect(scenario.calls).toEqual(["retry"]);
  await React.act(async () => stores.health.set("ready"));
  expect(screen.container.textContent).toContain("Add guide");
});

it("says when Retry still can't read the list, and when it finds it damaged", async () => {
  stores.health.set("unreadable");
  const screen = await render(React.createElement(GuidesScreen));
  await click(screen, "Retry");
  scenario.found = "damaged";
  await click(screen, "Retry");
  expect(labels(screen)).toEqual(["Start over"]);
  expect(scenario.announced).toEqual([
    "Couldn't read your added guides",
    "Couldn't read your added guides. Start over",
  ]);
});

it("starts a damaged list over only once confirmed, and stays when that isn't saved", async () => {
  stores.health.set("damaged");
  const screen = await render(React.createElement(GuidesScreen));
  expect(screen.container.textContent).toContain("Couldn't read your added guides");
  expect(labels(screen)).toEqual(["Start over"]);
  await click(screen, "Start over");
  expect(scenario.calls).toEqual([]);
  expect(scenario.alert).toMatchObject({
    title: "Start over?",
    body: "This clears your added guides and channel mappings.",
  });
  const [cancel, confirm] = scenario.alert!.buttons;
  expect(cancel).toEqual({ text: "Cancel", style: "cancel" });

  scenario.refusal = "saving";
  await React.act(async () => confirm!.onPress!());
  expect(scenario.alert!.title).toBe("Couldn't save. Nothing changed.");
  expect(labels(screen)).toEqual(["Start over"]);

  scenario.refusal = null;
  await click(screen, "Start over");
  await React.act(async () => scenario.alert!.buttons[1]!.onPress!());
  expect(scenario.calls).toEqual(["start over", "start over"]);
  expect(screen.container.textContent).toContain("Add guide");
});

it.each<[Locale, string, string, string]>([
  ["en-US", "Start over", "A name is at most 200 characters", "A link is at most 8,192 characters"],
  [
    "nl-NL",
    "Opnieuw beginnen",
    "Een naam is hoogstens 200 tekens",
    "Een link is hoogstens 8.192 tekens",
  ],
  [
    "fr-FR",
    "Repartir de zéro",
    "Un nom fait au plus 200 caractères",
    "Un lien fait au plus 8 192 caractères",
  ],
  [
    "de-DE",
    "Neu beginnen",
    "Ein Name hat höchstens 200 Zeichen",
    "Ein Link hat höchstens 8.192 Zeichen",
  ],
  [
    "es-ES",
    "Empezar de nuevo",
    "Un nombre tiene como mucho 200 caracteres",
    "Un enlace tiene como mucho 8192 caracteres",
  ],
])("words a damaged list and the caps in %s", async (locale, startOver, name, link) => {
  setLanguage({ locale, formats: locale });
  stores.health.set("damaged");
  const screen = await render(React.createElement(GuidesScreen));
  expect(labels(screen)).toEqual([startOver]);
  await React.act(async () => stores.health.set("ready"));

  for (const [refusal, words] of [
    ["long-name", name],
    ["long-link", link],
  ] as const) {
    await screen.type("guides-xmltv-link", `${SECRET}&${refusal}`);
    scenario.refusal = refusal;
    await screen.press("guides-submit");
    expect(screen.text("guides-refusal")?.replaceAll(/\s/g, " ")).toBe(words);
  }
});

it("refreshes a guide, and gives it a new link through the same form, refusals inline", async () => {
  stores.links.set([{ id: "xmltv-a", origin: "https://a.example", name: "Sport", locked: false }]);
  const screen = await render(React.createElement(GuidesScreen));

  const pick = async (action: string) => {
    await screen.press("guides-xmltv-a");
    const sheet = scenario.sheet!;
    await React.act(async () => sheet.pick(sheet.options.indexOf(action)));
  };

  await pick("Refresh");
  expect(scenario.calls).toEqual(["refresh xmltv-a"]);

  await pick("Replace link");
  expect(screen.container.textContent).toContain("New link for Sport");
  expect(screen.text("guides-name")).toBeNull();
  await screen.press("guides-cancel");
  expect(screen.container.textContent).toContain("Add guide");

  await pick("Replace link");
  await screen.type("guides-xmltv-link", SECRET);
  scenario.refusal = "address";
  await screen.press("guides-submit");
  expect(screen.text("guides-refusal")).toBe("That isn't a web link");
  scenario.refusal = null;
  await screen.press("guides-submit");
  expect(scenario.calls.slice(1)).toEqual([
    "replace xmltv-a epg.example.com",
    "replace xmltv-a epg.example.com",
  ]);
  expect(screen.container.textContent).toContain("Add guide");
  expect(screen.container.innerHTML).not.toContain("s3cret");
});

it("finds channels by name or mapped guide id", async () => {
  stores.mappings.set(new Map([["home:1", "BBC1.uk"]]));
  const screen = await render(React.createElement(GuideMapScreen));
  await screen.type("guide-map-search", "two");
  expect(screen.label("guide-map-home:7")).not.toBeNull();
  expect(screen.label("guide-map-home:1")).toBeNull();
  await screen.type("guide-map-search", "bbc1.uk");
  expect(screen.label("guide-map-home:1")).not.toBeNull();
  expect(screen.label("guide-map-home:7")).toBeNull();
});

it("keeps the editor open with the refusal when a mapping isn't saved", async () => {
  const screen = await render(React.createElement(GuideMapEditor, { channelKey: "home:7" }));
  await screen.type("guide-map-id", "bbc2.uk");
  scenario.refusal = "saving";
  await screen.press("guide-map-save");
  expect(screen.text("guide-map-refusal")).toBe("Couldn't save. Nothing changed.");
  expect(scenario.calls).toEqual(["map home:7 bbc2.uk"]);
  scenario.refusal = null;
  await screen.press("guide-map-save");
  expect(scenario.calls).toEqual(["map home:7 bbc2.uk", "map home:7 bbc2.uk", "back"]);
});

it("maps the first channel in a repeated channel route query", async () => {
  scenario.channel = ["home:7", "home:1"];
  const screen = await render(React.createElement(GuideMapRoute));
  await screen.type("guide-map-id", "bbc2.uk");
  await screen.press("guide-map-save");
  expect(scenario.calls).toEqual(["map home:7 bbc2.uk", "back"]);
});

it("shows a failed catalogue beside saved mappings and retries its channels", async () => {
  stores.failed.set(true);
  stores.mappings.set(new Map([["home:1", "BBC1.uk"]]));
  const screen = await render(React.createElement(GuideMapScreen));
  expect(screen.container.textContent).toContain("Couldn't load channels");
  expect(screen.container.textContent).not.toContain("Loading channels");
  expect(screen.label("guide-map-home:1")).not.toBeNull();
  expect(screen.label("guide-map-home:7")).toBeNull();

  const again = [...screen.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Try again",
  );

  expect(again).toBeDefined();
  await React.act(async () => {
    again!.dispatchEvent(new Event("click", { bubbles: true }));
  });
  expect(scenario.calls).toEqual(["retry channels"]);
  expect(screen.label("guide-map-home:7")).toContain("BBC Two HD");
  expect(screen.container.textContent).not.toContain("Couldn't load channels");
});

it.each([
  { kind: "xtream" as const, label: "Enter password for Living room" },
  { kind: "m3u" as const, label: "Enter playlist link for Living room" },
])(
  "opens the provider form for a missing $kind secret instead of retrying",
  async ({ kind, label }) => {
    stores.failed.set(true);
    scenario.secrets = [{ id: "locked", kind, label: "Living room" }];
    scenario.retryable = false;
    const screen = await render(React.createElement(GuideMapScreen));
    const buttons = [...screen.container.querySelectorAll("button")];
    expect(buttons.some((button) => button.textContent === "Try again")).toBe(false);
    const enter = buttons.find((button) => button.textContent === label);
    expect(enter).toBeDefined();
    await React.act(async () => enter!.dispatchEvent(new Event("click", { bubbles: true })));
    expect(scenario.calls).toEqual(['push {"pathname":"/provider","params":{"id":"locked"}}']);
  },
);

it("offers both secret entry and retry when different providers need them", async () => {
  stores.failed.set(true);
  scenario.secrets = [{ id: "locked", kind: "xtream", label: "Living room" }];
  const screen = await render(React.createElement(GuideMapScreen));

  const labels = [...screen.container.querySelectorAll("button")].map(
    (button) => button.textContent,
  );

  expect(labels).toContain("Enter password for Living room");
  expect(labels).toContain("Try again");
});

it("lists mapped channels first, those no longer listed too, then Automatic ones", async () => {
  stores.mappings.set(
    new Map([
      ["home:1", "BBC1.uk"],
      ["home:99", "SVT1.se"],
    ]),
  );
  const screen = await render(React.createElement(GuideMapScreen));
  expect(screen.label("guide-map-home:1")).toBe("BBC One HD, BBC1.uk");
  expect(screen.label("guide-map-home:99")).toBe(
    "Channel 99, Living room · No longer listed, SVT1.se",
  );
  expect(screen.label("guide-map-home:7")).toBe(
    "BBC Two HD, United Kingdom · Entertainment, Automatic",
  );
});

it("previews which guide answers a guide id, saves it, and clears back to Automatic", async () => {
  stores.links.set([
    { id: "xmltv-a", origin: "https://a.example", name: "UK Freeview", locked: false },
  ]);
  stores.mappings.set(new Map([["home:1", "BBC1.uk"]]));
  scenario.ownIds = ["bbc1.uk.hd"];
  scenario.previews.set("BBC1.uk", {
    guide: "xmltv-a",
    listing: {
      now: { start: AT, stop: 0, title: "EastEnders" },
      next: null,
    },
  });
  const screen = await render(React.createElement(GuideMapEditor, { channelKey: "home:1" }));
  expect(screen.text("guide-map-own")).toBe("Its guide idsbbc1.uk.hd");
  expect(screen.text("guide-map-preview")).toBe(
    `From UK FreeviewNow  ${formatDate(AT, "time")}  EastEnders`,
  );

  await screen.type("guide-map-id", "nobody.tv");
  expect(screen.text("guide-map-preview")).toBe("No guide has programmes for this id now");
  await screen.press("guide-map-save");
  expect(scenario.calls).toEqual(["map home:1 nobody.tv", "back"]);

  scenario.calls.length = 0;
  await screen.press("guide-map-clear");
  expect(scenario.calls).toEqual(["map home:1 null", "back"]);
});

it("shows a localized retryable error on Map channels preview read failure and keeps prior preview on refresh failure", async () => {
  stores.links.set([
    { id: "xmltv-a", origin: "https://a.example", name: "UK Freeview", locked: false },
  ]);
  scenario.previewFailure = new Error("disk");
  const screen = await render(React.createElement(GuideMapEditor, { channelKey: "home:1" }));
  await screen.type("guide-map-id", "BBC1.uk");

  const expected: readonly [Locale, string, string][] = [
    ["en-US", "The guide couldn't be read", "Try again"],
    ["nl-NL", "De gids kon niet worden gelezen", "Opnieuw proberen"],
    ["fr-FR", "Impossible de lire le guide", "Réessayer"],
    ["de-DE", "Der Programmführer konnte nicht gelesen werden", "Erneut versuchen"],
    ["es-ES", "No se pudo leer la guía", "Reintentar"],
  ];

  for (const [locale, message, retryLabel] of expected) {
    await React.act(async () => setLanguage({ locale, formats: locale }));
    expect(screen.text("guide-map-preview"), locale).toContain(message);
    expect(screen.text("guide-map-preview"), locale).not.toContain(
      "No guide has programmes for this id now",
    );
    expect(screen.text("guide-map-preview-retry"), locale).toBe(retryLabel);
  }

  await React.act(async () => setLanguage({ locale: "en-US", formats: "en-US" }));
  scenario.previewFailure = null;
  scenario.previews.set("BBC1.uk", {
    guide: "xmltv-a",
    listing: {
      now: { start: AT, stop: 0, title: "EastEnders" },
      next: null,
    },
  });
  await screen.press("guide-map-preview-retry");
  expect(screen.text("guide-map-preview")).toBe(
    `From UK FreeviewNow  ${formatDate(AT, "time")}  EastEnders`,
  );
  expect(screen.text("guide-map-preview-retry")).toBeNull();

  // If a later refresh for the same id fails, keep the valid preview visible with retry.
  scenario.previewFailure = new Error("time");
  await React.act(async () => {
    scenario.statuses = new Map(scenario.statuses);
    stores.snapshot.set((n) => n + 1);
  });
  expect(screen.text("guide-map-preview")).toContain("EastEnders");
  expect(screen.text("guide-map-preview")).toContain("The guide couldn't be read");
  expect(screen.text("guide-map-preview-retry")).toBe("Try again");

  scenario.previewFailure = null;
  await screen.press("guide-map-preview-retry");
  expect(screen.text("guide-map-preview")).toContain("EastEnders");
  expect(screen.text("guide-map-preview-retry")).toBeNull();
});
