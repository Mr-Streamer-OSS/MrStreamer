// @vitest-environment happy-dom
import { ipc, SAVED, SUBSCRIPTION, VIEWER } from "./support.ts";
import { QueryClient } from "@tanstack/react-query";
import { act, createElement } from "react";
import { queryView } from "./mount.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FilterOptions } from "@mrstreamer/contracts/title-filters";
import type { Title, TitleKind, MovieDetails } from "@mrstreamer/contracts/ondemand";
import { defaultSubscriptionPreferences } from "@mrstreamer/contracts/preferences";
import { openCollection, TitlesPage } from "../../src/renderer/src/features/titles/TitlesPage.tsx";
import { useUi } from "../../src/renderer/src/app/ui-store.ts";
import { syncViewing, queries } from "../../src/renderer/src/lib/queries.ts";
import { DetailsView } from "../../src/renderer/src/features/titles/DetailsView.tsx";
import type { DetailsTarget } from "../../src/renderer/src/app/ui-store.ts";
import { RuleMenus } from "../../src/renderer/src/features/titles/TitleFilters.tsx";

const options: FilterOptions = {
  qualities: ["4k", "full-hd", "hd", "unknown"],
  languages: ["en", "nl", "de", "fr", "es", "it", "pt", "pl", "tr", "multi", "unknown"],
  verified: [],
  files: 0,
};

const film: Title = {
  kind: "movie",
  key: "movie:603",
  subscriptionId: SUBSCRIPTION,
  id: "4k",
  name: "Night Harbour 4K (EN)",
  title: "Night Harbour",
  originalTitle: null,
  originalLanguage: "en",
  tags: ["4K", "EN"],
  year: 2024,
  posterUrl: null,
  backdropUrl: null,
  rating: null,
  addedAt: null,
  adult: false,
  tmdbId: "603",
  genres: [],
  versions: [
    { subscriptionId: SUBSCRIPTION, id: "4k", tags: ["4K", "EN"] },
    { subscriptionId: SUBSCRIPTION, id: "hd", tags: ["1080p", "EN"] },
  ],
};

let cleanup = () => {};

beforeEach(() => {
  vi.useFakeTimers();
});

beforeEach(() => ipc.reset(VIEWER));

afterEach(() => {
  cleanup();
  ipc.reset();
  // Each test starts where a new window does, not where the last one left Movies.
  useUi.setState({
    details: null,
    searchOpen: false,
    browsing: useUi.getInitialState().browsing,
  });
  vi.useRealTimers();
});

async function mount() {
  const subscription = { ...SAVED, kind: "m3u" as const, playlistMapped: true };
  ipc.always("subscription.list", [subscription]);
  ipc.always("ondemand.status", { lists: [], metadata: null });
  ipc.always("ondemand.collection", { name: "All", titles: [], total: 10 });
  ipc.always("ondemand.filterOptions", options);
  useUi.setState({
    view: "movies",
    details: null,
    playingTitle: false,
    searchOpen: false,
    settings: null,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queries.subscriptions().queryKey, [subscription]);
  const mounted = queryView(client);
  const { container } = mounted;

  const render = (kind: TitleKind, active = true) =>
    mounted.render(createElement(TitlesPage, { kind, active }));

  const showDetails = (target: DetailsTarget) =>
    mounted.render(createElement(DetailsView, { target }));

  cleanup = mounted.unmount;

  // Lets the page's timers and answers run on the fake clock until `check` passes.
  const until = (check: () => void) =>
    vi.waitFor(
      async () => {
        await act(() => vi.advanceTimersByTimeAsync(10));
        check();
      },
      { interval: 1 },
    );

  const group = (label: string) =>
    container.querySelector<HTMLElement>(`[role=group][aria-label="${label}"]`)!;

  const click = async (label: string, inGroup?: string) => {
    if (inGroup && !document.querySelector(`[role="menu"][aria-label="${inGroup}"]`)) {
      const trigger = group(inGroup).querySelector<HTMLButtonElement>("button")!;
      await act(async () => trigger.click());
      await until(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    }

    const parent = inGroup ? document.querySelector('[role="menu"]')! : container;

    const button = [...parent.querySelectorAll<HTMLElement>("button, [role=menuitemradio]")].find(
      (each) => each.textContent === label,
    );

    expect(button).toBeDefined();
    await act(async () => button!.click());

    // After choosing with the pointer, let the menu close, then leave it before handing keys to
    // the grid.
    if (inGroup) {
      await act(() => vi.advanceTimersByTimeAsync(10));
      await act(async () => (document.activeElement as HTMLElement)?.blur());
    }
  };

  await render("movie");
  await click("All movies");
  await until(() => expect(container.textContent).toContain("10 of 10"));

  return { client, container, group, click, render, until, showDetails };
}

it("keeps grid arrows and Enter after a mouse click on an inline filter word", async () => {
  const page = await mount();

  const second: Title = {
    ...film,
    id: "second",
    key: "movie:second",
    versions: [{ subscriptionId: SUBSCRIPTION, id: "second", tags: ["4K", "EN"] }],
  };

  ipc.always("ondemand.collection", {
    name: "All",
    titles: [film, second],
    total: 2,
    unfiltered: 10,
  });
  await page.click("4K", "Quality");
  await page.until(() => expect(page.container.textContent).toContain("2 of 10"));
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
  });
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  });
  expect(useUi.getState().details).toEqual({
    kind: "movie",
    subscriptionId: SUBSCRIPTION,
    id: "second",
    asked: true,
  });
});

it("keeps additional languages reachable in one menu and returns keyboard focus to its trigger", async () => {
  const page = await mount();
  const trigger = page.group("Language").querySelector<HTMLButtonElement>("button")!;
  await act(async () => trigger.click());
  await page.until(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());

  const polish = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
    (each) => each.textContent === "Polski",
  )!;

  await act(async () => {
    polish.focus();
    polish.click();
  });
  await page.until(() =>
    expect(ipc.argsOf("ondemand.collection").at(-1)?.filters).toEqual({ language: "pl" }),
  );
  expect(document.activeElement).toBe(trigger);
  expect(trigger.textContent).toContain("Polski");
  await page.click("Any", "Language");
  await page.until(() => expect(trigger.textContent).toBe("Language"));
});

it.each(["Quality", "Sort"])(
  "leaves a collection with Escape from a closed %s control",
  async (label) => {
    const page = await mount();
    await act(async () => openCollection("movie", "genre:Drama"));

    const back = () =>
      [...page.container.querySelectorAll("button")].find(
        (button) => button.textContent === "Back",
      );

    await page.until(() => expect(back()).toBeDefined());
    const trigger = page.group(label).querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await page.until(() => expect(back()).toBeUndefined());
  },
);

it("closes the popup on the first Escape and leaves the collection on the next", async () => {
  const page = await mount();
  await act(async () => openCollection("movie", "genre:Drama"));
  const trigger = page.group("Quality").querySelector<HTMLButtonElement>("button")!;
  await act(async () => trigger.click());
  await page.until(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
  await act(async () => {
    document
      .querySelector<HTMLElement>('[role="menuitemradio"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await page.until(() => expect(document.querySelector('[role="menu"]')).toBeNull());
  expect(page.container.textContent).toContain("Back");
  expect(document.activeElement).toBe(trigger);
  await act(async () =>
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  await page.until(() => expect(page.container.textContent).not.toContain("Back"));
});

it.each(["Quality", "Sort"])(
  "lets application modifier shortcuts pass the closed %s control",
  async (label) => {
    const page = await mount();
    const trigger = page.group(label).querySelector<HTMLButtonElement>("button")!;
    const shortcut = vi.fn();
    window.addEventListener("keydown", shortcut);

    try {
      await act(async () => {
        trigger.focus();
        trigger.dispatchEvent(
          new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }),
        );
        trigger.dispatchEvent(
          new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }),
        );
      });
      expect(shortcut).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener("keydown", shortcut);
    }
  },
);

it.each(["filter", "4k tab", "normal list"] as const)(
  "opens the correct version over a remembered choice from %s and keeps menu alternatives",
  async (entry) => {
    const page = await mount();

    const details: MovieDetails = {
      kind: "movie",
      title: film,
      originalTitle: null,
      plot: null,
      genres: [],
      cast: [],
      directors: [],
      releaseDate: null,
      duration: null,
      backdropUrl: null,
    };

    page.client.setQueryData(queries.subscriptionPreferences(SUBSCRIPTION).queryKey, {
      ...defaultSubscriptionPreferences,
      titleVersions: { "movie:603": "hd" },
    });
    ipc.always("ondemand.collection", { name: "All", titles: [film], total: 1, unfiltered: 10 });
    ipc.always("ondemand.titles", [film]);
    ipc.always("viewing.progress", []);
    ipc.always("ondemand.details", details);

    if (entry === "filter") await page.click("4K", "Quality");
    else if (entry === "4k tab") await page.click("4K");
    else await page.client.invalidateQueries({ queryKey: ["ondemand", "collection"] });
    await page.until(() => expect(page.container.textContent).toContain("1 of 10"));

    if (entry === "filter") {
      const control = page.group("Quality").querySelector<HTMLButtonElement>("button")!;
      expect(document.activeElement).not.toBe(control);
      await act(async () => {
        control.focus();
        control.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        control.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(useUi.getState().details).toBeNull();
      // Leaving a keyboard-focused word returns the keys to the grid.
      control.blur();
    }

    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "End", bubbles: true }),
      );
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      );
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    const target = useUi.getState().details;
    expect(target).toEqual({
      kind: "movie",
      subscriptionId: SUBSCRIPTION,
      id: "4k",
      asked: entry !== "normal list",
    });
    await page.showDetails(target!);
    await page.until(() =>
      expect(ipc.argsOf("ondemand.details").at(-1)?.version.id).toBe(
        entry === "normal list" ? "hd" : "4k",
      ),
    );
    // Simply opening a matching tile does not rewrite the remembered preference.
    expect(ipc.argsOf("subscription.updatePreferences")).toHaveLength(0);
    await page.until(() =>
      expect(document.querySelector('[aria-label="Versions"]')).not.toBeNull(),
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Versions"]')!.click(),
    );
    await page.until(() => expect(document.querySelector('[role="menuitemradio"]')).not.toBeNull());

    const hd = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) =>
      item.textContent?.includes("FHD"),
    );

    expect(hd).toBeDefined();
    await act(async () => hd!.click());
    await page.until(() => expect(ipc.argsOf("ondemand.details").at(-1)?.version.id).toBe("hd"));
    await page.until(() =>
      expect(
        page.client.getQueryData<{ titleVersions: Record<string, string> }>(
          queries.subscriptionPreferences(SUBSCRIPTION).queryKey,
        )?.titleVersions["movie:603"],
      ).toBe("hd"),
    );
    const returning = useUi.getState().details!;
    // App unmounts this sheet while Settings or playback covers it.
    await page.render("movie");
    await page.showDetails(returning);
    await page.until(() =>
      expect(document.querySelector('[aria-label="Versions"]')).not.toBeNull(),
    );
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="Versions"]')!.click(),
    );
    await page.until(() =>
      expect(
        document.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent,
      ).toContain("FHD"),
    );
  },
);

it("uses current-kind words, keeps Unknown and MULTI reachable, resets between kinds and makes no file reads", async () => {
  const page = await mount();
  await act(async () => page.group("Language").querySelector<HTMLButtonElement>("button")!.click());
  await page.until(() =>
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("Polski"),
  );
  expect(document.querySelector('[role="menu"]')?.textContent).toContain("Unknown");
  expect(document.querySelector('[role="menu"]')?.textContent).toContain("MULTI");
  await page.click("Polski", "Language");
  await page.until(() =>
    expect(ipc.argsOf("ondemand.collection")).toContainEqual(
      expect.objectContaining({ kind: "movie", id: "all", filters: { language: "pl" } }),
    ),
  );
  expect(page.group("Language").querySelector("button")?.textContent).toBe("LanguagePolski");
  ipc.always("ondemand.collection", { name: "All", titles: [], total: 3, unfiltered: 10 });
  await page.click("4K", "Quality");
  await page.until(() => expect(page.container.textContent).toContain("3 of 10"));
  expect(ipc.argsOf("ondemand.collection").at(-1)?.filters).toEqual({
    language: "pl",
    quality: "4k",
  });
  await page.click("Reset");
  await page.until(() =>
    expect(page.group("Quality").querySelector("button")?.textContent).toBe("Quality"),
  );
  await page.click("Unknown", "Language");
  await page.render("series");
  await page.until(() =>
    expect(page.group("Language").querySelector("button")?.textContent).toBe("Language"),
  );
  expect(
    ipc
      .argsOf("ondemand.collection")
      .filter((entry) => entry.kind === "series")
      .every((entry) => !entry.filters),
  ).toBe(true);
  // Movies comes back with its own filter: each kind keeps its place.
  await page.render("movie");
  expect(page.group("Language").querySelector("button")?.textContent).toBe("LanguageUnknown");
  expect(
    ipc
      .methods()
      .filter((method) => method === "ondemand.details" || method.startsWith("playback.")),
  ).toEqual([]);
});

it("refreshes locally verified choices after playback and keeps a late old-filter answer out of the new selection", async () => {
  const page = await mount();
  await page.render("movie", false);
  ipc.always("ondemand.filterOptions", {
    ...options,
    files: 1,
    verified: [
      { kind: "subtitles", language: "nl" },
      { kind: "audio", language: "unknown" },
    ],
  });
  await page.render("movie", true);
  await act(async () => page.group("Verified").querySelector<HTMLButtonElement>("button")!.click());
  await page.until(() =>
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("Dutch subtitles"),
  );
  expect(document.querySelector('[role="menu"]')?.textContent).toContain("1 current file");
  await act(async () =>
    document
      .querySelector<HTMLElement>('[role="menu"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  const old = ipc.hold("ondemand.collection");
  await page.click("4K", "Quality");
  await page.until(() =>
    expect(ipc.argsOf("ondemand.collection").at(-1)?.filters?.quality).toBe("4k"),
  );
  const current = ipc.hold("ondemand.collection");
  await page.click("Full HD", "Quality");
  await page.until(() =>
    expect(ipc.argsOf("ondemand.collection").at(-1)?.filters?.quality).toBe("full-hd"),
  );
  await act(async () => current.resolve({ name: "All", titles: [], total: 2, unfiltered: 10 }));
  await page.until(() => expect(page.container.textContent).toContain("2 of 10"));
  await act(async () => old.resolve({ name: "All", titles: [], total: 7, unfiltered: 10 }));
  expect(page.container.textContent).not.toContain("7 of 10");
  ipc.always("ondemand.collection", { name: "All", titles: [], total: 0, unfiltered: 10 });
  await page.click("Dutch subtitles", "Verified");
  await page.until(() => expect(page.container.textContent).toContain("0 of 10"));
  expect(page.container.textContent).toContain("Filtering opens no files.");
  expect(ipc.methods()).not.toContain("ondemand.file");
});

it("filters the tab search while global search remains unfiltered and filter-button keys do not play a title", async () => {
  const page = await mount();
  ipc.always("ondemand.searchKind", { titles: [], total: 0, unfiltered: 4 });
  ipc.always("ondemand.search", { movies: [], series: [] });
  await page.click("4K", "Quality");
  const field = page.container.querySelector<HTMLInputElement>('[aria-label="Search movies"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      field,
      "Harbour",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.until(() =>
    expect(ipc.argsOf("ondemand.searchKind")).toContainEqual({
      kind: "movie",
      query: "Harbour",
      filters: { quality: "4k" },
    }),
  );
  await page.client.fetchQuery(queries.titleSearch("Harbour"));
  expect(ipc.argsOf("ondemand.search").at(-1)).toEqual({ query: "Harbour" });
  const quality = page.group("Quality").querySelector<HTMLButtonElement>("button")!;
  await act(async () => {
    quality.focus();
    quality.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(useUi.getState().details).toBeNull();
  expect(ipc.argsOf("ondemand.details")).toHaveLength(0);
  // Leave the singleton tab search where it began, so later mounted pages start clean.
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
});

const second: Title = {
  ...film,
  id: "second",
  key: "movie:second",
  versions: [{ subscriptionId: SUBSCRIPTION, id: "second", tags: ["4K", "EN"] }],
};

it("Shift+ArrowRight on a closed filter control stays out of the grid", async () => {
  const page = await mount();
  ipc.always("ondemand.collection", {
    name: "All",
    titles: [film, second],
    total: 2,
    unfiltered: 10,
  });
  await page.client.invalidateQueries({ queryKey: ["ondemand", "collection"] });
  await page.until(() => expect(page.container.textContent).toContain("2 of 10"));
  const control = page.group("Quality").querySelector<HTMLButtonElement>("button")!;
  await act(async () => {
    control.focus();
    control.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }),
    );
  });
  control.blur();
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  // The grid's own selection should still be the first poster.
  expect(useUi.getState().details?.id).toBe("4k");
});

it("Shift+Enter inside an open filter menu does not open a poster", async () => {
  const page = await mount();
  ipc.always("ondemand.collection", {
    name: "All",
    titles: [film, second],
    total: 2,
    unfiltered: 10,
  });
  await page.client.invalidateQueries({ queryKey: ["ondemand", "collection"] });
  await page.until(() => expect(page.container.textContent).toContain("2 of 10"));
  const trigger = page.group("Quality").querySelector<HTMLButtonElement>("button")!;
  await act(async () => trigger.click());
  await page.until(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
  await act(async () => {
    document
      .querySelector<HTMLElement>('[role="menuitemradio"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
  });
  expect(useUi.getState().details).toBeNull();
});

/** Sets a text field's value as typing does. */
async function typeInto(input: HTMLInputElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const enter = (input: HTMLElement) =>
  act(async () => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });

it("saves All's rules as a smart collection of this kind once, also after a refusal", async () => {
  const page = await mount();
  ipc.always("collections.list", []);
  expect(page.container.textContent).not.toContain("Save as collection");

  await page.click("Unwatched", "Watched");
  await page.click("Under 2 h", "Runtime");
  await page.until(() =>
    expect(ipc.argsOf("ondemand.collection").at(-1)?.filters).toEqual({
      watched: "unwatched",
      runtime: { max: 7199 },
    }),
  );

  await page.click("Save as collection");

  const name = await vi.waitFor(() => {
    const found = document.querySelector<HTMLInputElement>("input[aria-label='Collection name']");
    expect(found).not.toBeNull();

    return found!;
  });

  const popup = () =>
    document.querySelector<HTMLElement>("[aria-label='Save as collection'][role=dialog]");

  await page.until(() => expect(popup()?.textContent).toContain("10 movies now."));
  expect(popup()?.textContent).toContain("Under 2 h · Unwatched");

  await typeInto(name, "Short unwatched");
  const refused = ipc.hold("collections.change");
  await enter(name);
  await act(async () => refused.reject({ kind: "unexpected", detail: "disk" }));
  await page.until(() =>
    expect(popup()?.querySelector("[role=alert]")?.textContent).toBe("Couldn't save."),
  );

  ipc.always("collections.change", null);

  const retry = [...popup()!.querySelectorAll("button")].find(
    (each) => each.textContent === "Retry",
  );

  await act(async () => retry!.click());
  await page.until(() => expect(popup()).toBeNull());

  const sent = ipc.argsOf("collections.change");
  expect(sent).toHaveLength(2);
  expect(sent[0]).toEqual({
    kind: "create",
    id: expect.any(String),
    name: "Short unwatched",
    rules: { kind: "movie", filters: { watched: "unwatched", runtime: { max: 7199 } } },
  });
  // Retry sends the same collection, so it is stored once.
  expect(sent[1]).toEqual(sent[0]);
});

it("applies a typed year range only once it is confirmed", async () => {
  const page = await mount();
  const trigger = page.group("Year").querySelector<HTMLButtonElement>("button")!;
  await act(async () => trigger.click());

  const [, to] = await vi.waitFor(() => {
    const fields = [
      ...document.querySelectorAll<HTMLInputElement>("[role=dialog][aria-label=Year] input"),
    ];

    expect(fields).toHaveLength(2);

    return fields;
  });

  const reads = ipc.argsOf("ondemand.collection").length;
  await typeInto(to!, "2015");
  await enter(to!);
  await page.until(() =>
    expect(ipc.argsOf("ondemand.collection").at(-1)?.filters).toEqual({ year: { max: 2015 } }),
  );
  await act(async () => trigger.click());

  const reopened = [
    ...document.querySelectorAll<HTMLInputElement>("[role=dialog][aria-label=Year] input"),
  ];

  await typeInto(reopened[0]!, "2026");
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(ipc.argsOf("ondemand.collection")).toHaveLength(reads + 1);

  await enter(reopened[0]!);
  // Bounds are inclusive and kept in order, whichever field holds which.
  await page.until(() =>
    expect(ipc.argsOf("ondemand.collection").at(-1)?.filters).toEqual({
      year: { min: 2015, max: 2026 },
    }),
  );
  await page.until(() => expect(trigger.getAttribute("aria-label")).toBe("Year: 2015 to 2026"));
  expect(ipc.methods()).not.toContain("ondemand.details");
});

it("reads only Watched-filtered grids again on a viewing event, cancelling an obsolete first read", async () => {
  const page = await mount();
  const stop = syncViewing(page.client);

  try {
    await page.until(() => expect(page.container.textContent).toContain("10"));
    const unfiltered = ipc.argsOf("ondemand.collection").length;
    await act(async () => ipc.emit("profiles.viewingChanged", { owner: VIEWER, sequence: 1 }));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(ipc.argsOf("ondemand.collection")).toHaveLength(unfiltered);

    const held = ipc.hold("ondemand.collection");
    await page.click("Unwatched", "Watched");
    ipc.always("ondemand.collection", { name: "All", titles: [], total: 3 });
    await act(async () => ipc.emit("profiles.viewingChanged", { owner: VIEWER, sequence: 2 }));
    await page.until(() => expect(page.container.textContent).toContain("3 of 3"));
    await act(async () => held.resolve({ name: "All", titles: [], total: 99 }));
    expect(page.container.textContent).toContain("3 of 3");
    expect(page.container.textContent).not.toContain("99 of 99");
  } finally {
    stop();
  }
});

it("announces a collection's count when filtering changes it", async () => {
  const page = await mount();
  await act(async () => openCollection("movie", "genre:Drama"));
  const count = page.container.querySelector<HTMLElement>('[aria-live="polite"]');
  expect(count).not.toBeNull();
  await page.until(() => expect(count?.textContent).toBe("10 of 10"));
  ipc.always("ondemand.collection", { name: "Drama", titles: [], total: 2, unfiltered: 10 });
  await page.click("4K", "Quality");
  await page.until(() => expect(count?.textContent).toBe("2 of 10"));
});

it("returns to Add rule on Escape and hands a picked rule its own menu's focus", async () => {
  vi.useRealTimers();
  ipc.always("subscription.list", [SAVED]);
  ipc.always("ondemand.filterOptions", options);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = queryView(client);
  const onFilters = vi.fn();
  cleanup = view.unmount;
  await view.render(
    createElement(RuleMenus, { kind: "movie", filters: {}, onFilters, setOnly: true }),
  );

  const trigger = view.container.querySelector<HTMLButtonElement>("button[aria-label='Add rule']")!;
  const popup = () => document.querySelector<HTMLElement>("[role=menu][aria-label='Add rule']");
  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(popup()?.contains(document.activeElement)).toBe(true));
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  await vi.waitFor(() => expect(popup()).toBeNull());
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(onFilters).not.toHaveBeenCalled();

  await act(async () => {
    trigger.click();
  });
  await vi.waitFor(() => expect(popup()?.contains(document.activeElement)).toBe(true));

  const rating = [...popup()!.querySelectorAll<HTMLElement>("[role=menuitem]")].find(
    (item) => item.textContent === "Rating",
  )!;

  await act(async () => rating.click());
  await vi.waitFor(() =>
    expect(
      document.querySelector("[role=menu][aria-label=Rating]")?.contains(document.activeElement),
    ).toBe(true),
  );
  expect(popup()).toBeNull();
  expect(onFilters).not.toHaveBeenCalled();
});

it.each([
  ["Rating", "menu"],
  ["Year", "dialog"],
])("returns to Add rule when an empty new %s rule is cancelled", async (rule, role) => {
  vi.useRealTimers();
  ipc.always("subscription.list", [SAVED]);
  ipc.always("ondemand.filterOptions", options);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = queryView(client);
  cleanup = view.unmount;
  await view.render(
    createElement(RuleMenus, { kind: "movie", filters: {}, onFilters: () => {}, setOnly: true }),
  );

  const trigger = view.container.querySelector<HTMLButtonElement>("button[aria-label='Add rule']")!;
  await act(async () => {
    trigger.focus();
    trigger.click();
  });

  const popup = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>("[role=menu][aria-label='Add rule']");
    expect(found).not.toBeNull();

    return found!;
  });

  const choice = [...popup.querySelectorAll<HTMLElement>("[role=menuitem]")].find(
    (item) => item.textContent === rule,
  )!;

  await act(async () => choice.click());

  const editor = () => document.querySelector<HTMLElement>(`[role=${role}][aria-label='${rule}']`);
  await vi.waitFor(() => expect(editor()?.contains(document.activeElement)).toBe(true));
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  await vi.waitFor(() => expect(editor()).toBeNull());
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(view.container.querySelector(`[role=group][aria-label='${rule}']`)).toBeNull();
});

it("returns to Add rule after cancelling its last offered rule", async () => {
  vi.useRealTimers();
  ipc.always("subscription.list", [SAVED]);
  ipc.always("ondemand.filterOptions", options);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = queryView(client);
  cleanup = view.unmount;
  await view.render(
    createElement(RuleMenus, {
      kind: "movie",
      filters: {
        genres: ["Drama"],
        year: { max: 2024 },
        runtime: { max: 7199 },
        watched: "unwatched",
        sourceIds: [SUBSCRIPTION],
        quality: "4k",
        language: "en",
        verified: { kind: "audio", language: "en" },
      },
      onFilters: () => {},
      setOnly: true,
    }),
  );

  await act(async () => {
    const trigger = view.container.querySelector<HTMLButtonElement>(
      "button[aria-label='Add rule']",
    )!;

    trigger.focus();
    trigger.click();
  });

  const choice = await vi.waitFor(() => {
    const items = document.querySelectorAll<HTMLElement>(
      "[role=menu][aria-label='Add rule'] [role=menuitem]",
    );

    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe("Rating");

    return items[0]!;
  });

  await act(async () => choice.click());
  await vi.waitFor(() =>
    expect(
      document.querySelector("[role=menu][aria-label=Rating]")?.contains(document.activeElement),
    ).toBe(true),
  );
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  await vi.waitFor(() =>
    expect(view.container.querySelector("[role=group][aria-label=Rating]")).toBeNull(),
  );
  await vi.waitFor(() => {
    const returned = view.container.querySelector("button[aria-label='Add rule']");
    expect(returned).not.toBeNull();
    expect(document.activeElement).toBe(returned);
  });
});

it("keeps healthy options usable on a verifiedError, disables only Verified with Try again, and shows Try again on collection/search errors", async () => {
  const page = await mount();

  // Partial failure: healthy quality/language options stay usable while Verified reports verifiedError + Try again.
  ipc.always("ondemand.filterOptions", {
    ...options,
    verified: [],
    files: 0,
    verifiedError: {
      kind: "unexpected",
      detail: "Verified tracks couldn't be read.",
    },
  });
  await act(async () => {
    await page.client.invalidateQueries({ queryKey: queries.titleFilterOptions("movie").queryKey });
    await vi.advanceTimersByTimeAsync(20);
  });
  await page.until(() => {
    expect(page.container.textContent).toContain("Verified tracks couldn't be read.");
    expect(page.container.textContent).toContain("Try again");
    expect(page.group("Quality").querySelector<HTMLButtonElement>("button")?.disabled).toBe(false);
    expect(page.group("Language").querySelector<HTMLButtonElement>("button")?.disabled).toBe(false);
    expect(page.group("Verified").querySelector<HTMLButtonElement>("button")?.disabled).toBe(true);
  });

  // Healthy Quality filter still works while verified_files is failing.
  ipc.always("ondemand.collection", {
    name: "All",
    titles: [film],
    total: 1,
    unfiltered: 10,
  });
  await page.click("4K", "Quality");
  await page.until(() => expect(page.container.textContent).toContain("1 of 10"));

  // Retrying filterOptions recovers Verified.
  ipc.always("ondemand.filterOptions", {
    ...options,
    verified: [{ kind: "audio", language: "en" }],
    files: 1,
  });
  await page.click("Try again");
  await page.until(() => {
    expect(page.container.textContent).not.toContain("Verified tracks couldn't be read.");
    expect(page.group("Verified").querySelector<HTMLButtonElement>("button")?.disabled).toBe(false);
  });

  // Fail collection under a Verified filter: shows error + Try again, not empty verified message.
  ipc.refuse("ondemand.collection", {
    kind: "unexpected",
    detail: "Verified tracks couldn't be read.",
  });
  await page.click("English sound", "Verified");
  await page.until(() => {
    expect(page.container.textContent).toContain("Verified tracks couldn't be read.");
    expect(page.container.textContent).toContain("Try again");
    expect(page.container.textContent).not.toContain("No titles match these filters.");
  });

  ipc.always("ondemand.collection", {
    name: "All",
    titles: [film],
    total: 1,
    unfiltered: 10,
  });
  await page.click("Try again");
  await page.until(() => expect(page.container.textContent).toContain("1 of 10"));

  // Fail searchKind under a Verified filter: shows error + Try again, not empty verified message.
  ipc.refuse("ondemand.searchKind", {
    kind: "unexpected",
    detail: "Verified tracks couldn't be read.",
  });
  await act(async () => {
    useUi.setState((state) => ({
      browsing: { ...state.browsing, movie: { ...state.browsing.movie, query: "night" } },
    }));
    await vi.advanceTimersByTimeAsync(200);
  });
  await page.until(() => {
    expect(page.container.textContent).toContain("Verified tracks couldn't be read.");
    expect(page.container.textContent).toContain("Try again");
    expect(page.container.textContent).not.toContain("No titles match these filters.");
  });

  ipc.always("ondemand.searchKind", {
    titles: [film],
    total: 1,
    unfiltered: 10,
  });
  await page.click("Try again");
  await page.until(() => expect(page.container.textContent).toContain("1 movie"));
});
