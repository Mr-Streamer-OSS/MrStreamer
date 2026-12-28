// @vitest-environment happy-dom
import { browseChannels, browseChannelsOf, browseResult } from "./browse-support.ts";
import { ipc, SAVED, SUBSCRIPTION, VIEWER } from "./support.ts";
import { QueryClient } from "@tanstack/react-query";
import { act, createElement, Fragment } from "react";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { queryView } from "./mount.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSubscriptionPreferences } from "@mrstreamer/contracts/preferences";
import { ownedId, ownedKey, type SubscriptionSummary } from "@mrstreamer/contracts/subscription";
import type { Title } from "@mrstreamer/contracts/ondemand";
import type { LiveChannel } from "@mrstreamer/contracts/library";
import type { ListingMatch, Programme } from "@mrstreamer/contracts/guide";
import { normalizeCatalogue } from "@mrstreamer/core/catalogue/normalize";
import { indexLiveSearch } from "@mrstreamer/core/catalogue/search";
import { liveChannels } from "@mrstreamer/core/catalogue/variants";
import { useUi, type ChannelList } from "../../src/renderer/src/app/ui-store.ts";
import { GuidePage } from "../../src/renderer/src/features/live/GuidePage.tsx";
import { SearchPalette } from "../../src/renderer/src/features/search/SearchPalette.tsx";
import { WatchScreen } from "../../src/renderer/src/features/watch/WatchScreen.tsx";
import {
  queries,
  syncGuideUpdates,
  syncLibraryUpdates,
  syncViewing,
} from "../../src/renderer/src/lib/queries.ts";
import { player } from "../../src/renderer/src/player/player.ts";

const HOUR = 60 * 60 * 1000;

const channel = (id: string, title: string, name = title): LiveChannel => ({
  subscriptionId: SUBSCRIPTION,
  id,
  name,
  title,
  tags: [],
  number: Number(id),
  logoUrl: null,
  categoryIds: ["uk"],
  catchupDays: null,
  variants: [{ id, name, tags: [], quality: null }],
});

const CHANNELS = [
  channel("1", "BBC One"),
  channel("2", "ITV1"),
  channel("3", "Channel 4"),
  channel("4", "BBC News"),
  channel("5", "Euronews"),
  channel("6", "Dave", "UK | DAVE HD (COMEDY)"),
  channel("7", "Één"),
];

/** Names a channel or category by the provider's id, as the one subscription lists it. */
const own = (id: string) => ({ subscriptionId: SUBSCRIPTION, id });

/** Favourites, in the order they were starred. */
const FAVOURITES = ["4", "2", "1"].map(own);

/** What a search found per channel, as the main process answers: by each channel's own key. */
const found = (matches: Record<string, ListingMatch>): Record<string, ListingMatch> =>
  Object.fromEntries(Object.entries(matches).map(([id, match]) => [ownedKey(own(id)), match]));

const GREEN = "3f6c1b5e-2a47-4d0e-9c1f-7b8a5d2e4f11";

const catalogue = liveChannels(
  normalizeCatalogue({
    categories: [
      { id: "0", name: "BE | VLAANDEREN" },
      { id: "1", name: "BE | GENERAL" },
    ],
    channels: [
      ["VRT 1 FHD", "0", "VRT1.be"],
      ["VRT 1 HD", "0", "VRT1.be"],
      ["VRT 1 SD", "1", "VRT1.be"],
      ["VRT CANVAS FHD", "0", "VRTCanvas.be"],
      ["VRT CANVAS HD", "1", "VRTCanvas.be"],
    ].map(([name, category, guide], index) => ({
      id: String(index + 1),
      name: `BE | ${name}`,
      number: index + 10,
      logoUrl: null,
      categoryIds: [category!],
      guideId: guide!,
      catchupDays: null,
    })),
  }).streams,
).channels;

const blue: readonly LiveChannel[] = catalogue.map((channel) => ({
  ...channel,
  subscriptionId: SUBSCRIPTION,
}));

const green: readonly LiveChannel[] = catalogue.map((channel) => ({
  ...channel,
  subscriptionId: GREEN,
}));

const all = [...blue, ...green];

const plain = (channels: readonly LiveChannel[]) =>
  channels.map(({ searchIdentity: _identity, searchGroup: _group, ...channel }) => channel);

const responses = (channels: readonly LiveChannel[]) => {
  const stamps = new Map(
    indexLiveSearch(channels).groups.flatMap((group) =>
      group.copies.map((copy, order) => [ownedKey(copy), { key: group.key, order }] as const),
    ),
  );

  return channels.map(({ searchIdentity: _identity, ...channel }) => ({
    ...channel,
    searchGroup: stamps.get(ownedKey(channel))!,
  }));
};

const stamps = (channels: readonly LiveChannel[]) =>
  indexLiveSearch(channels)
    .groups.filter((group) => group.copies.length > 1)
    .map((group) => ({ key: group.key, copies: group.copies.map(ownedKey) }));

const programme = (title: string): Programme => ({
  start: Date.now() - 1000,
  stop: Date.now() + 3600000,
  title,
  description: "From this copy's guide.",
});

const later: Programme = {
  ...programme("Evening news"),
  start: Date.now() + 3600000,
  stop: Date.now() + 7200000,
};

Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
  configurable: true,
  get(this: HTMLElement) {
    return this.dataset["index"] === undefined ? 900 : 60;
  },
});

let unmount = () => {};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  unmount();
  act(() => player.reset());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const settled = (ms = 30) => act(() => vi.advanceTimersByTimeAsync(ms));

// Match when the request arrives, since the selected list can change after registration.
const holdCurrentBrowse = () =>
  ipc.hold(
    "library.browse",
    (query) =>
      query.scope.kind === useUi.getState().list.kind ||
      (query.scope.kind === "channels" &&
        ["favourites", "recent"].includes(useUi.getState().list.kind)),
  );

const updateCatalogue = (subscriptionId: string, channelCount: number) =>
  act(async () =>
    ipc.emit("library.updated", {
      subscriptionId,
      channelCount,
      fetchedAt: 2,
      failure: null,
      failedAt: null,
    }),
  );

async function page(
  kind: "guide" | "palette",
  query = "VRT",
  realPlayback = false,
  listed: readonly LiveChannel[] = responses(all),
  list: ChannelList = { kind: "all" },
) {
  ipc.reset(VIEWER);
  const watch = vi.spyOn(player, "watch");

  if (!realPlayback) watch.mockImplementation(() => {});
  useUi.setState({
    view: "live",
    list,
    // Each test starts where a new window does, not where the last one left Live TV.
    browsing: useUi.getInitialState().browsing,
    watching: false,
    playingTitle: false,
    searchOpen: kind === "palette",
    settings: null,
    details: null,
    searchFrom: query,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const stopLibrary = syncLibraryUpdates(client);
  const stopViewing = syncViewing(client);
  client.setQueryData(queries.subscriptions().queryKey, [
    { ...SAVED, name: "Blue" },
    { ...SAVED, id: GREEN, name: "Green" },
  ]);

  if (kind === "guide") {
    client.setQueryData(browseChannels(null).queryKey, browseResult(plain(listed)));
    client.setQueryData(browseChannelsOf(listed).queryKey, browseResult(plain(listed)));
  }

  ipc.always("library.searchGroups", stamps(all));
  client.setQueryData(
    queries.categories().queryKey,
    ["0", "1"].map((id) => ({
      subscriptionId: SUBSCRIPTION,
      id,
      name: id === "0" ? "BE | VLAANDEREN" : "BE | GENERAL",
      group: "Belgium",
      title: id === "0" ? "Vlaanderen" : "General",
      members: [SUBSCRIPTION, GREEN].map((subscriptionId) => ({ subscriptionId, id })),
      channelCount: all.length,
    })),
  );
  client.setQueryData(queries.libraryStatus().queryKey, [
    { subscriptionId: SUBSCRIPTION, channelCount: 4, fetchedAt: 1, failure: null, failedAt: null },
    { subscriptionId: GREEN, channelCount: 4, fetchedAt: 1, failure: null, failedAt: null },
  ]);
  client.setQueryData(queries.viewing().queryKey, {
    favourites: list.kind === "favourites" ? listed : [green[1]!],
    recent: list.kind === "recent" ? listed : [],
    continueWatching: [],
    marked: [],
    sequence: 1,
  });
  client.setQueryData(queries.search(query).queryKey, query === "VRT" ? responses(all) : []);
  client.setQueryData(queries.titleSearch(query).queryKey, { movies: [], series: [] });
  client.setQueryData(
    queries.programmes(query).queryKey,
    query === "news" ? [{ channel: green[1]!, programme: later }] : [],
  );
  ipc.always(
    "guide.listings",
    Object.fromEntries(
      all.map((channel) => [
        ownedKey(channel),
        {
          now: programme(
            `${channel.subscriptionId === GREEN ? "Green" : "Blue"} guide ${channel.id}`,
          ),
          next: null,
        },
      ]),
    ),
  );
  const mounted = queryView(client);
  const { container } = mounted;
  await mounted.render(
    createElement(
      Fragment,
      null,
      kind === "guide" ? createElement(GuidePage, { active: true }) : createElement(SearchPalette),
      realPlayback ? createElement(WatchScreen) : null,
    ),
  );
  unmount = () => {
    stopLibrary();
    stopViewing();
    mounted.unmount();
  };

  await settled();
  const scope = () => (kind === "guide" ? container : document.body);

  const field = () =>
    scope().querySelector<HTMLInputElement>(kind === "guide" ? "main input" : "input")!;

  const press = (key: string, target: EventTarget = document.activeElement ?? field()) =>
    act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });

  const rows = () =>
    kind === "guide"
      ? [...container.querySelectorAll<HTMLElement>('[data-index] [role="button"]')]
      : [...document.querySelectorAll<HTMLElement>("button[data-group-row]")];

  const button = (label: string, row?: HTMLElement) =>
    [...(row ?? scope()).querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.getAttribute("aria-label") === label,
    )!;

  const click = (target: HTMLElement) => act(async () => target.click());

  const type = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        field(),
        text,
      );
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  const search = async (text: string, matches: Record<string, ListingMatch> = {}) => {
    const answer = ipc.hold("guide.searchList");
    await type(text);
    await settled(150);
    answer.resolve(matches);
    await settled();
  };

  return {
    client,
    watch,
    field,
    press,
    rows,
    button,
    click,
    type,
    search,
    scope,
    names: () => rows().map((row) => row.querySelector("[data-name]")?.textContent),
    row: (title: string) =>
      [...container.querySelectorAll("[data-index]")].find(
        (row) => row.querySelector("[data-name]")?.textContent === title,
      ),
    text: () => container.querySelector("main")?.textContent ?? "",
    notice: () => container.querySelector('[role="status"]')?.textContent ?? "",
    choose: (label: string) =>
      click(
        [...container.querySelectorAll("button")].find((button) =>
          button.textContent?.trim().startsWith(label),
        )!,
      ),
  };
}

/** The palette's programme results: its rows that aren't a channel's. */
const programmeResults = () =>
  [...document.querySelectorAll<HTMLElement>('[role="treeitem"]:not([data-guide-search])')].filter(
    (row) => !row.querySelector("[data-group-row]"),
  );

describe("real search components with two subscriptions", () => {
  it("uses a complete fresh palette answer immediately without another IPC read", async () => {
    const p = await page("palette", "");
    p.client.setQueryData(queries.search("Canvas").queryKey, responses([green[3]!]));
    p.client.setQueryData(queries.programmes("Canvas").queryKey, []);
    p.client.setQueryData(queries.titleSearch("Canvas").queryKey, { movies: [], series: [] });

    await p.type("Canvas");
    expect(p.rows()).toHaveLength(1);
    expect(p.field().getAttribute("aria-activedescendant")).toBeTruthy();
    await p.press("Enter", p.field());
    expect(p.watch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(ownedId(green[3]!)));
    expect(
      ipc.argsOf("analytics.action").filter((action) => action === "search_used"),
    ).toHaveLength(1);

    for (const method of ["library.channels", "guide.search", "ondemand.search"] as const)
      expect(ipc.argsOf(method)).toEqual([]);
  });

  it("keeps a fresh palette answer mounted while its guide refresh is in flight", async () => {
    const p = await page("palette", "");
    p.client.setQueryData(queries.search("Canvas").queryKey, responses([green[3]!]));
    p.client.setQueryData(queries.programmes("Canvas").queryKey, []);
    p.client.setQueryData(queries.titleSearch("Canvas").queryKey, { movies: [], series: [] });
    const stopGuide = syncGuideUpdates(p.client);

    try {
      await p.type("Canvas");
      const refresh = ipc.hold("guide.search");
      await act(async () => ipc.emit("guide.updated", null));
      await settled(10);
      expect(p.rows()).toHaveLength(1);
      expect(p.scope().querySelector('[role="tree"]')?.getAttribute("aria-disabled")).toBe("false");
      expect(ipc.argsOf("guide.search")).toHaveLength(1);
      expect(ipc.argsOf("guide.cancelSearch")).toHaveLength(0);
      await settled(150);
      expect(ipc.argsOf("guide.search")).toHaveLength(1);
      refresh.resolve([]);
      await settled();
      await p.press("Enter", p.field());
      expect(p.watch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(ownedId(green[3]!)));
    } finally {
      stopGuide();
    }
  });

  it.each(["missing programmes", "expired programmes", "changed catalogue"] as const)(
    "keeps the palette typing delay and old rows inactive with %s",
    async (condition) => {
      const p = await page("palette");
      p.client.setQueryData(queries.search("Canvas").queryKey, responses([green[3]!]));
      p.client.setQueryData(queries.titleSearch("Canvas").queryKey, { movies: [], series: [] });

      if (condition !== "missing programmes")
        p.client.setQueryData(queries.programmes("Canvas").queryKey, []);

      // An unobserved guide answer still expires while the viewer searches elsewhere.
      if (condition === "expired programmes") vi.setSystemTime(Date.now() + 61_000);

      if (condition === "changed catalogue")
        await p.client.invalidateQueries({
          queryKey: queries.search("Canvas").queryKey,
          exact: true,
        });
      ipc.always("library.channels", responses([green[3]!]));
      ipc.always("guide.search", []);
      ipc.always("ondemand.search", { movies: [], series: [] });

      await p.type("Canvas");
      const tree = p.scope().querySelector('[role="tree"]')!;
      expect(tree.getAttribute("aria-disabled")).toBe("true");
      await p.press("Enter", p.field());
      await p.click(p.rows()[0]!);
      expect(p.watch).not.toHaveBeenCalled();

      for (const method of ["library.channels", "guide.search", "ondemand.search"] as const)
        expect(ipc.argsOf(method)).toEqual([]);
      await settled(150);
      expect(p.rows()).toHaveLength(1);
      expect(p.scope().querySelector('[role="tree"]')?.getAttribute("aria-disabled")).toBe("false");
      await p.press("Enter", p.field());
      expect(p.watch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(ownedId(green[3]!)));
      expect(
        ipc.argsOf(condition === "changed catalogue" ? "library.channels" : "guide.search"),
      ).toHaveLength(1);
    },
  );

  it("starts the palette catalogue read during typing and shares it across searches and reopen", async () => {
    const p = await page("palette", "");
    expect(ipc.argsOf("library.searchGroups")).toEqual([]);
    expect(ipc.argsOf("library.channels")).toEqual([]);
    const groups = ipc.hold("library.searchGroups");
    const names = ipc.hold("library.channels");
    const programmes = ipc.hold("guide.search");
    const titles = ipc.hold("ondemand.search");
    await p.type("Canvas");
    await settled();
    expect(ipc.argsOf("library.searchGroups")).toEqual([undefined]);
    expect(ipc.argsOf("library.channels")).toEqual([]);
    expect(p.rows()).toHaveLength(0);
    groups.resolve(stamps(all));
    await settled(150);
    expect(ipc.argsOf("library.channels")).toEqual([{ query: "Canvas" }]);
    names.resolve(responses(all.filter((channel) => channel.title === "VRT Canvas")));
    programmes.resolve([]);
    titles.resolve({ movies: [], series: [] });
    await settled();
    expect(p.rows()).toHaveLength(1);
    await p.type("");
    expect(p.scope().querySelector('[role="tree"]')).toBeNull();
    await settled(150);
    ipc.always("library.channels", responses(all));
    ipc.always("guide.search", []);
    ipc.always("ondemand.search", { movies: [], series: [] });
    await p.type("VRT");
    await settled(150);
    await settled();
    expect(p.rows()).toHaveLength(2);
    await act(async () => useUi.setState({ searchOpen: false }));
    await settled(200);
    await act(async () => useUi.setState({ searchOpen: true, searchFrom: "VRT" }));
    await settled(200);
    expect(p.rows()).toHaveLength(2);
    expect(ipc.argsOf("library.searchGroups")).toHaveLength(1);
    await p.press("ArrowRight", p.field());
    await p.press("ArrowDown", p.field());
    await p.press("Enter", p.field());
    expect(p.watch).toHaveBeenLastCalledWith(expect.objectContaining(ownedId(blue[0]!)));
  });

  it.each(["all", "favourites"] as const)(
    "keeps the selected exact copy and row focus through singleton fallback and regroup in %s",
    async (kind) => {
      const listed = kind === "all" ? all : green;
      const p = await page("guide", "", false, listed, { kind });
      await p.search("VRT");
      await p.press("ArrowDown", p.field());
      await p.press("ArrowDown");
      await p.press("ArrowRight");

      const copy = p
        .rows()
        .find((row) =>
          row.getAttribute("aria-label")?.startsWith("VRT Canvas, Green, Belgium, General"),
        )!;

      await act(async () => copy.focus());
      expect(document.activeElement).toBe(copy);
      const groups = ipc.hold("library.searchGroups");
      const channels = holdCurrentBrowse();
      await updateCatalogue(GREEN, listed.length);
      channels.resolve(browseResult(plain(listed)));
      await settled();

      const singleton = p
        .rows()
        .find((row) =>
          row.getAttribute("aria-label")?.startsWith("VRT Canvas, Green, Belgium, General"),
        )!;

      expect(singleton.className).toContain("ring-2");
      expect(document.activeElement).toBe(singleton);
      await p.press("Enter");
      expect(p.watch).toHaveBeenLastCalledWith(expect.objectContaining(ownedId(green[3]!)));
      await act(async () => useUi.setState({ watching: false, view: "live" }));
      groups.resolve(stamps(all));
      await settled();

      const regrouped = p
        .rows()
        .find((row) =>
          row.getAttribute("aria-label")?.startsWith("VRT Canvas, Green, Belgium, General"),
        )!;

      expect(regrouped.className).toContain("ring-2");
      expect(document.activeElement).toBe(regrouped);
      await p.press("Enter");
      expect(p.watch).toHaveBeenLastCalledWith(expect.objectContaining(ownedId(green[3]!)));
      expect(p.watch).toHaveBeenCalledTimes(2);
    },
  );

  it("restores a chosen companion copy after its programme match regroups", async () => {
    const p = await page("guide");
    await p.search("news", { [ownedKey(green[3]!)]: { now: true, later: null } });
    p.field().blur();
    await p.press("ArrowRight", window);

    const chosenRow = () =>
      p
        .rows()
        .find((row) =>
          row.getAttribute("aria-label")?.startsWith("VRT Canvas, Blue, Belgium, Vlaanderen"),
        )!;

    await act(async () => chosenRow().focus());
    expect(chosenRow().className).toContain("ring-2");
    const groups = ipc.hold("library.searchGroups");
    const channels = holdCurrentBrowse();
    await updateCatalogue(GREEN, all.length);
    channels.resolve(browseResult(plain(all)));
    await settled();
    expect(p.rows()).toHaveLength(1);
    expect(document.activeElement).toBe(p.rows()[0]);
    groups.resolve(stamps(all));
    await settled();
    expect(chosenRow().className).toContain("ring-2");
    expect(document.activeElement).toBe(chosenRow());
    await p.press("Enter");
    expect(p.watch).toHaveBeenLastCalledWith(expect.objectContaining(ownedId(blue[2]!)));
  });

  it("falls back to current singletons when the first stamp read fails, and keeps a retried search filtered", async () => {
    const p = await page("guide");
    const groups = ipc.hold("library.searchGroups");
    await p.search("Canvas");
    groups.reject({ kind: "unexpected", detail: "Unavailable" });
    await settled();
    expect(p.rows()).toHaveLength(4);
    expect(p.rows().every((row) => row.getAttribute("aria-label")?.startsWith("VRT Canvas,"))).toBe(
      true,
    );
    expect(p.button("Show copies")).toBeUndefined();
    expect(p.scope().textContent).toContain("4 channels · 4 streams");
    await p.type("");
    await settled();
    expect(p.rows()).toHaveLength(8);
    const retry = ipc.hold("library.searchGroups");
    await p.search("Canvas");
    expect(p.field().value).toBe("Canvas");
    expect(p.rows()).toHaveLength(4);
    expect(p.rows().every((row) => row.getAttribute("aria-label")?.startsWith("VRT Canvas,"))).toBe(
      true,
    );
    expect(p.scope().textContent).toContain("4 channels · 4 streams");
    await p.press("ArrowDown", p.field());
    await p.press("Enter");
    expect(p.watch).toHaveBeenLastCalledWith(expect.objectContaining(ownedId(blue[2]!)));
    retry.resolve(stamps(all));
    await settled();
    expect(p.rows()).toHaveLength(1);
    expect(p.scope().textContent).toContain("1 channel · 4 streams");
    expect(ipc.argsOf("library.searchGroups")).toHaveLength(2);
  });

  it("does not accept a first stamp answer made obsolete by a catalogue update", async () => {
    const p = await page("guide");
    const old = ipc.hold("library.searchGroups");
    await p.search("VRT");

    const current = all.map((channel) =>
      channel.subscriptionId === GREEN && channel.title === "VRT 1"
        ? { ...channel, searchIdentity: { ...channel.searchIdentity!, guideId: "different.be" } }
        : channel,
    );

    const listed = holdCurrentBrowse();
    const fresh = ipc.hold("library.searchGroups");
    await updateCatalogue(GREEN, current.length);
    listed.resolve(browseResult(plain(current)));
    old.resolve(stamps(all));
    await settled();
    expect(p.rows()).toHaveLength(8);
    expect(p.button("Show copies")).toBeUndefined();
    fresh.resolve(stamps(current));
    await settled();
    expect(p.rows()).toHaveLength(3);
    expect(
      p.rows().filter((row) => row.getAttribute("aria-label")?.startsWith("VRT 1,")),
    ).toHaveLength(2);
  });

  it("shows safe name singletons while cold catalogue stamps and programmes are pending", async () => {
    const p = await page("guide");
    const groups = ipc.hold("library.searchGroups");
    const programmes = ipc.hold("guide.searchList");
    await p.type("V");
    await settled();
    expect(ipc.argsOf("library.searchGroups")).toEqual([undefined]);
    expect(ipc.argsOf("guide.searchList")).toEqual([]);
    await p.type("VRT");
    await settled(150);
    expect(p.rows()).toHaveLength(8);
    programmes.resolve({});
    await settled();
    expect(p.rows()).toHaveLength(8);
    expect(p.button("Show copies")).toBeUndefined();
    groups.resolve(stamps(all));
    await settled();
    expect(p.rows()).toHaveLength(2);
    expect(ipc.argsOf("library.channels")).toEqual([]);
    expect(ipc.argsOf("library.searchGroups")).toHaveLength(1);
    expect(ipc.argsOf("guide.searchList")).toEqual([
      {
        query: "VRT",
        channels: all.map(ownedId),
        until: expect.any(Number),
        request: { view: "live", id: expect.any(String) },
      },
    ]);
  });

  it("keeps Search all channels filtered without a second grouping read", async () => {
    const p = await page("guide", "", false, [blue[2]!], { kind: "favourites" });
    await act(async () =>
      p.client.setQueryData(browseChannels(null).queryKey, browseResult(plain(all))),
    );
    await p.search("VRT 1");
    expect(p.rows()).toHaveLength(0);
    const programmes = ipc.hold("guide.searchList");

    const searchAll = [...p.scope().querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Search all channels",
    )!;

    await p.click(searchAll);
    await settled();
    expect(p.field().value).toBe("VRT 1");
    expect(p.rows()).toHaveLength(1);
    expect(p.rows()[0]!.getAttribute("aria-label")).toMatch(/^VRT 1,/);
    expect(ipc.argsOf("library.searchGroups")).toHaveLength(1);
    programmes.resolve({});
    await settled();
    expect(p.rows()).toHaveLength(1);
  });

  it("keeps a recent list filtered when another channel is watched", async () => {
    const p = await page("guide", "", false, [blue[2]!], { kind: "recent" });
    await p.search("Canvas");
    const viewing = p.client.getQueryData(queries.viewing().queryKey)!;
    const changed = ipc.hold("viewing.get");
    const listed = holdCurrentBrowse();
    await act(async () =>
      ipc.emit("profiles.viewingChanged", { owner: VIEWER, sequence: viewing.sequence + 1 }),
    );
    changed.resolve({ ...viewing, recent: [blue[0]!, blue[2]!], sequence: viewing.sequence + 1 });
    await settled();
    listed.resolve(browseResult(plain([blue[0]!, blue[2]!])));
    await settled();
    expect(p.field().value).toBe("Canvas");
    expect(p.rows()).toHaveLength(1);
    expect(p.rows()[0]!.getAttribute("aria-label")).toMatch(/^VRT Canvas,/);
    expect(ipc.argsOf("library.searchGroups")).toHaveLength(1);
  });

  it("keeps a subset apart while a hidden full-catalogue conflict is awaiting fresh stamps", async () => {
    const unguided = {
      ...green[0]!,
      searchIdentity: { ...green[0]!.searchIdentity!, guideId: null },
    };

    const subset = [blue[0]!, unguided];

    const hidden: LiveChannel = {
      ...blue[0]!,
      id: "hidden",
      searchIdentity: {
        ...blue[0]!.searchIdentity!,
        guideId: "other.be",
      },
    };

    const p = await page("guide", "", false, subset, { kind: "favourites" });
    ipc.always("library.searchGroups", stamps(subset));
    await p.search("VRT");
    expect(p.rows()).toHaveLength(1);
    const listed = holdCurrentBrowse();
    const groups = ipc.hold("library.searchGroups");
    await updateCatalogue(SUBSCRIPTION, 3);
    listed.resolve(browseResult(plain(subset)));
    await settled();
    expect(p.rows()).toHaveLength(2);
    expect(p.button("Show copies")).toBeUndefined();
    groups.resolve(stamps([...subset, hidden]));
    await settled();
    expect(p.rows()).toHaveLength(2);
    expect(p.button("Show copies")).toBeUndefined();
  });

  it("ignores a late programme answer for a category the viewer left", async () => {
    const category = { subscriptionId: SUBSCRIPTION, id: "0" };
    const p = await page("guide");
    await act(async () => {
      p.client.setQueryData(browseChannels(category).queryKey, browseResult(plain([blue[0]!])));
      useUi.setState({ list: { kind: "category", category } });
    });
    const old = ipc.hold("guide.searchList");
    await p.type("news");
    await settled(150);
    await act(async () => useUi.setState({ list: { kind: "all" } }));
    await p.search("Canvas");
    expect(p.rows()).toHaveLength(1);
    old.resolve({ [ownedKey(blue[0]!)]: { now: true, later: null } });
    await settled();
    expect(p.field().value).toBe("Canvas");
    expect(p.rows()).toHaveLength(1);
    expect(p.rows()[0]!.getAttribute("aria-label")).toMatch(/^VRT Canvas,/);
  });

  it("clears immediately while stamps are held and ignores their late arrival", async () => {
    const p = await page("guide");
    const groups = ipc.hold("library.searchGroups");
    await p.search("Canvas");
    await p.type("");
    expect(p.rows()).toHaveLength(8);
    expect(p.rows().every((row) => !row.hasAttribute("aria-label"))).toBe(true);
    groups.resolve(stamps(all));
    await settled();
    expect(p.rows()).toHaveLength(8);
    await p.search("Canvas");
    expect(p.rows()).toHaveLength(1);
    expect(ipc.argsOf("library.searchGroups")).toHaveLength(1);
  });

  it("keeps removed copies out and newly matching channels playable while grouping refreshes", async () => {
    const p = await page("guide");
    await p.search("VRT");

    const added: LiveChannel = {
      ...plain([blue[0]!])[0]!,
      id: "extra",
      title: "VRT Extra",
      name: "VRT Extra",
      variants: [{ id: "extra", name: "VRT Extra", quality: null, tags: [] }],
    };

    const current = [...blue, added];
    const listed = holdCurrentBrowse();
    const groups = ipc.hold("library.searchGroups");
    await updateCatalogue(SUBSCRIPTION, current.length);
    listed.resolve(browseResult(plain(current)));
    await settled();
    expect(p.rows()).toHaveLength(5);
    expect(p.scope().textContent).toContain("5 channels · 6 streams");
    expect(p.rows().some((row) => row.getAttribute("aria-label")?.includes("Green"))).toBe(false);

    for (const row of p.rows()) await p.click(row);
    expect(p.watch.mock.calls.map(([channel]) => ownedKey(channel))).toEqual(current.map(ownedKey));
    groups.resolve(stamps(current));
    await settled();
    expect(p.rows()).toHaveLength(3);
    expect(p.scope().textContent).toContain("3 channels · 6 streams");
  });

  it("rejects stale joins after the same owned channels acquire conflicting guide metadata", async () => {
    const p = await page("guide");
    await p.search("VRT");
    await p.search("");

    const current = all.map((channel) =>
      channel.subscriptionId === GREEN && channel.title === "VRT 1"
        ? { ...channel, searchIdentity: { ...channel.searchIdentity!, guideId: "different.be" } }
        : channel,
    );

    const listed = holdCurrentBrowse();
    await updateCatalogue(GREEN, current.length);
    listed.resolve(browseResult(plain(current)));
    await settled();
    const groups = ipc.hold("library.searchGroups");
    await p.search("VRT");
    expect(p.rows()).toHaveLength(8);
    expect(p.button("Show copies")).toBeUndefined();
    groups.resolve(stamps(current));
    await settled();
    expect(p.rows()).toHaveLength(3);
    expect(
      p.rows().filter((row) => row.getAttribute("aria-label")?.startsWith("VRT 1,")),
    ).toHaveLength(2);
  });

  it("retains the name filter when removing a favourite changes its list", async () => {
    const favourites = [blue[0]!, blue[2]!, green[2]!];
    const p = await page("guide", "", false, favourites, { kind: "favourites" });
    await p.search("Canvas");
    expect(p.rows()).toHaveLength(1);
    const viewing = p.client.getQueryData(queries.viewing().queryKey)!;
    const remaining = favourites.slice(0, 2);
    const changed = ipc.hold("viewing.setFavourite");
    const listed = holdCurrentBrowse();
    await p.click(p.button("Show copies", p.rows()[0]));
    await p.click(p.button("Remove from favourites", p.rows()[2]));
    changed.resolve({
      ...viewing,
      favourites: remaining.map(ownedId),
      sequence: viewing.sequence + 1,
    });
    await settled();
    listed.resolve(browseResult(plain(remaining)));
    await settled();
    expect(p.field().value).toBe("Canvas");
    expect(p.rows()).toHaveLength(1);
    expect(p.rows()[0]!.getAttribute("aria-label")).toMatch(/^VRT Canvas,/);
    expect(ipc.argsOf("library.searchGroups")).toHaveLength(1);
  });

  it("hands keyboard input to the lists without leaving Space on a stale channel row", async () => {
    const p = await page("guide");
    await p.search("VRT");
    await p.press("ArrowDown", p.field());
    expect(document.activeElement).toBe(p.rows()[0]);
    await p.press("ArrowLeft");
    expect(document.activeElement).not.toBe(p.rows()[0]);
    await p.press(" ");
    expect(p.watch).not.toHaveBeenCalled();
    await p.press("ArrowRight");
    await p.press(" ");
    expect(p.watch).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscriptionId: green[1]!.subscriptionId, id: green[1]!.id }),
    );
  });

  it("keeps focus on a different group's button when reached from the selected row", async () => {
    const p = await page("guide");
    await p.search("VRT");
    await p.press("ArrowDown", p.field());
    const copies = p.button("Show copies", p.rows()[1]);
    await act(async () => copies.focus());
    expect(document.activeElement).toBe(copies);
    await p.click(copies);
    expect(p.rows()).toHaveLength(6);
    expect(document.activeElement).toBe(copies);
    expect(copies.getAttribute("aria-label")).toBe("Hide copies");
    await p.press("Enter", copies);
    expect(p.watch).not.toHaveBeenCalled();
    await p.click(copies);
    expect(p.rows()).toHaveLength(2);
    expect(document.activeElement).toBe(copies);
  });

  it("keeps Tab on unrelated controls when pointer use changes to keyboard use", async () => {
    const p = await page("guide");
    await p.search("VRT");

    const other = [...p.scope().querySelectorAll<HTMLButtonElement>("button")].find(
      (button) =>
        !button.closest("[data-index]") && button.getAttribute("aria-label") !== "Clear search",
    )!;

    await act(async () => {
      window.dispatchEvent(new MouseEvent("mousemove", { movementX: 3, movementY: 3 }));
      other.focus();
    });
    await p.press("Tab", other);
    expect(document.activeElement).toBe(other);
    await p.press("ArrowDown", p.field());
    expect(document.activeElement).toBe(p.rows()[0]);
    await p.press("ArrowDown");
    expect(document.activeElement).toBe(p.rows()[1]);
  });

  it("closes hidden copy schedules with the copies before Left hands focus to lists", async () => {
    const p = await page("guide");
    await p.search("VRT");
    await p.press("ArrowDown", p.field());
    await p.press("ArrowRight");
    await p.press("ArrowDown");
    const schedule = ipc.hold("guide.schedule");
    await p.press("ArrowRight");
    schedule.resolve([later]);
    await settled();
    expect(ipc.argsOf("guide.schedule").at(-1)).toEqual({
      channel: { subscriptionId: SUBSCRIPTION, id: "1" },
      from: expect.any(Number),
      until: expect.any(Number),
    });
    expect(p.rows()[1]!.parentElement?.textContent).toContain("Evening news");
    await p.press("ArrowDown");
    await p.press("ArrowLeft");
    expect(p.rows()).toHaveLength(2);
    expect(document.activeElement).toBe(p.rows()[0]);
    await p.press("ArrowLeft");
    expect(p.rows()).not.toContain(document.activeElement);
    await p.press("ArrowRight");
    await p.press("ArrowRight");
    expect(p.rows()).toHaveLength(6);
    expect(p.rows()[1]!.parentElement?.textContent).not.toContain("Evening news");
    await p.click(p.button("Later programmes", p.rows()[1]));
    await settled();
    expect(p.rows()[1]!.parentElement?.textContent).toContain("Evening news");
  });

  it("announces each single Guide result's owned source, category, number, quality and matched programme", async () => {
    const listed = responses(all).filter((channel) =>
      [ownedKey(green[1]!), ownedKey(blue[2]!)].includes(ownedKey(channel)),
    );

    const p = await page("guide", "VRT", false, listed);
    await p.search("news", {
      [ownedKey(green[1]!)]: { now: true, later: null },
      [ownedKey(blue[2]!)]: { now: false, later: { title: later.title, start: later.start } },
    });
    expect(p.rows()).toHaveLength(2);
    await expect
      .poll(() => p.rows()[1]!.getAttribute("aria-label"))
      .toBe("VRT 1, Green, Belgium, General, 12, SD, Green guide 3");
    expect(p.rows()[0]!.getAttribute("aria-label")).toBe(
      "VRT Canvas, Blue, Belgium, Vlaanderen, 13, FHD, Evening news",
    );
  });

  it("selects the playing channel's collapsed group even when a different copy represents it", async () => {
    vi.spyOn(player, "current").mockReturnValue(green[2]!);
    const p = await page("guide");
    await p.search("VRT");
    await p.press("ArrowDown", p.field());
    expect(document.activeElement).toBe(p.rows()[1]);
    expect(p.rows()[1]?.textContent).toContain("VRT Canvas");
    await p.press("Enter");
    expect(p.watch).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscriptionId: SUBSCRIPTION, id: "4" }),
    );
  });

  it("GuidePage preserves ordinary lists, counts groups, chooses a favourite, expands exact copies and returns focus on Left", async () => {
    const p = await page("guide");
    expect(p.rows()).toHaveLength(8);
    expect(ipc.argsOf("library.channels")).toEqual([]);
    const groups = ipc.hold("library.searchGroups");
    await p.search("VRT");
    expect(ipc.argsOf("library.channels")).toEqual([]);
    expect(ipc.argsOf("library.searchGroups")).toEqual([undefined]);
    expect(p.rows()).toHaveLength(8);
    groups.resolve(stamps(all));
    await settled();
    expect(p.rows().map((row) => row.getAttribute("aria-label")?.split(",")[0])).toEqual([
      "VRT 1",
      "VRT Canvas",
    ]);
    expect(p.scope().textContent).toContain("2 channels · 10 streams");
    expect(p.rows()[0]!.getAttribute("aria-label")).toContain("2 subscriptions");
    expect(p.rows()[0]!.getAttribute("aria-label")).toContain("6 streams");
    p.field().blur();
    await p.press("Enter", window);
    expect(p.watch).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscriptionId: green[1]!.subscriptionId, id: green[1]!.id }),
    );
    await act(async () => useUi.setState({ watching: false }));
    await p.press("ArrowRight", window);
    expect(p.rows()).toHaveLength(6);
    expect(p.rows()[0]!.getAttribute("aria-expanded")).toBe("true");
    // Each copy's line under the name leads with the subscription that tells it apart.
    expect(p.rows()[1]!.textContent).toContain("Blue · FHD · HD · Belgium · Vlaanderen");
    expect(p.rows()[2]!.textContent).toContain("Blue · SD · Belgium · General");
    expect(p.rows()[1]!.getAttribute("aria-label")).toContain("Belgium, Vlaanderen, 10");
    await expect
      .poll(async () => {
        await settled();

        return p.rows()[3]!.textContent;
      })
      .toContain("Green guide 1");
    await p.press("ArrowDown", window);
    await p.press("Enter", window);
    expect(p.watch).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscriptionId: blue[0]!.subscriptionId, id: blue[0]!.id }),
    );
    expect(p.watch.mock.calls.at(-1)![0].variants.map((variant) => variant.id)).toEqual(["1", "2"]);
    await act(async () => useUi.setState({ watching: false }));
    await p.click(p.button("Add to favourites", p.rows()[1]));
    expect(ipc.argsOf("viewing.setFavourite").at(-1)).toMatchObject({
      channel: { subscriptionId: SUBSCRIPTION, id: "1" },
      favourite: true,
    });
    await p.press("ArrowLeft", window);
    expect(p.rows()).toHaveLength(2);
    expect(document.activeElement).toBe(p.rows()[0]);
    expect(p.scope().textContent).toContain("2 channels · 10 streams");
    await p.search("");
    expect(p.rows()).toHaveLength(8);
  });

  it("GuidePage plays the selected ordinary row after leaving an empty search field", async () => {
    const p = await page("guide", "");
    expect(p.rows().every((row) => !row.hasAttribute("aria-label"))).toBe(true);
    await p.press("/", window);
    await p.press("ArrowDown", p.field());
    await p.press("ArrowDown", window);
    await p.press("ArrowDown", window);
    await p.press("Enter");
    expect(p.watch).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscriptionId: blue[2]!.subscriptionId, id: blue[2]!.id }),
    );
  });

  it("GuidePage commits a typed channel number from a focused search row", async () => {
    const p = await page("guide");
    await p.search("VRT");
    await p.press("ArrowDown", p.field());
    await p.press("1");
    await p.press("3");
    await p.press("Enter");
    expect(p.watch).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscriptionId: blue[2]!.subscriptionId, id: blue[2]!.id }),
    );
  });

  it("GuidePage keeps the actual matching copy's programme and schedule while retaining the entire group", async () => {
    const p = await page("guide");
    await p.search("news", {
      [ownedKey(green[1]!)]: { now: false, later: { title: later.title, start: later.start } },
    });
    expect(p.rows()).toHaveLength(1);
    expect(p.rows()[0]!.textContent).toContain("Evening news");
    expect(p.scope().textContent).toContain("1 channel · 6 streams");
    p.field().blur();
    await p.press("ArrowRight", window);
    expect(p.rows()).toHaveLength(5);
    await p.press("ArrowDown", window);
    await p.press("ArrowDown", window);
    await p.press("ArrowDown", window);
    await p.press("ArrowDown", window);
    const day = ipc.hold("guide.schedule");
    await p.press("ArrowRight", window);
    day.resolve([later]);
    await settled();
    expect(ipc.argsOf("guide.schedule").at(-1)).toEqual({
      channel: { subscriptionId: GREEN, id: "3" },
      from: expect.any(Number),
      until: expect.any(Number),
    });
    expect(p.rows()[4]!.parentElement?.textContent).toContain("From this copy's guide.");
  });

  it("SearchPalette uses the same groups, favourite default, exact copy play, stars and keyboard collapse", async () => {
    const p = await page("palette");
    expect(p.rows()).toHaveLength(2);
    expect(p.scope().textContent).toContain("2 channels · 10 streams");
    expect(ipc.argsOf("library.channels")).toEqual([]);
    expect(p.rows()[0]!.getAttribute("aria-label")).toContain(
      "2 subscriptions, 6 streams, FHD · HD · SD",
    );
    expect(p.rows()[1]!.getAttribute("aria-label")).toContain(
      "2 subscriptions, 4 streams, FHD · HD",
    );
    await p.press("Enter", p.field());
    expect(p.watch).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscriptionId: green[1]!.subscriptionId, id: green[1]!.id }),
    );
    // Keep this mounted popup's input available for the keyboard path after playback closes it.
    await act(async () => useUi.setState({ watching: false, searchOpen: true }));
    await settled();
    await p.press("ArrowRight", p.field());
    expect(p.rows()).toHaveLength(6);
    expect(p.rows()[1]!.textContent).toContain("Belgium · Vlaanderen · Blue · 10 · FHD · HD");
    await p.press("ArrowDown", p.field());
    await p.press("Enter", p.field());
    expect(p.watch).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscriptionId: blue[0]!.subscriptionId, id: blue[0]!.id }),
    );
    await act(async () => useUi.setState({ watching: false, searchOpen: true }));
    await settled();
    await p.press("ArrowRight", p.field());
    await p.press("ArrowDown", p.field());
    await p.click(p.button("Add to favourites", p.rows()[1]!.parentElement!));
    expect(ipc.argsOf("viewing.setFavourite").at(-1)).toMatchObject({
      channel: { subscriptionId: SUBSCRIPTION, id: "1" },
    });
    await p.press("ArrowLeft", p.field());
    expect(p.rows()).toHaveLength(2);
    expect(document.activeElement).toBe(p.field());
  });

  it("Q after an explicit copy opens only that subscription's qualities and remembers its choice", async () => {
    const p = await page("guide", "VRT", true);
    await p.search("VRT");
    p.field().blur();
    await p.press("ArrowRight", window);
    await p.click(p.rows()[3]!);
    await settled();
    expect(player.state().channel).toMatchObject({ subscriptionId: GREEN, id: "1" });
    expect(ipc.argsOf("playback.open").at(-1)).toMatchObject({
      channel: { subscriptionId: GREEN, id: "1" },
    });
    expect(ipc.argsOf("subscription.updatePreferences")).toEqual([]);
    await p.press("q", window);
    await settled();
    const choices = [...document.querySelectorAll<HTMLButtonElement>("[data-item]")];
    expect(choices.map((choice) => choice.textContent)).toEqual(
      expect.arrayContaining(["Full HD", "HD"]),
    );
    const hd = choices.find((choice) => choice.textContent === "HD")!;
    ipc.always("subscription.updatePreferences", {
      ...defaultSubscriptionPreferences,
      channelVariants: { "1": "2" },
    });
    await p.click(hd);
    await settled();
    expect(ipc.argsOf("subscription.updatePreferences").at(-1)).toEqual({
      subscriptionId: GREEN,
      patch: { channelVariants: { "1": "2" } },
    });
    expect(ipc.argsOf("playback.open").at(-1)).toMatchObject({
      channel: { subscriptionId: GREEN, id: "1" },
    });
    expect(ipc.argsOf("playback.open")).toHaveLength(2);
    expect(player.state().channel?.subscriptionId).toBe(GREEN);
  });

  it("SearchPalette keeps later programme rows and opens their description without playing", async () => {
    const p = await page("palette", "news");
    expect(p.rows()).toHaveLength(0);
    const [row] = programmeResults();
    expect(row!.textContent).toContain("Evening news");
    expect(row!.textContent).not.toContain("From this copy's guide.");
    await p.press("Enter", p.field());
    expect(row!.textContent).toContain("From this copy's guide.");
    // Still to come: its details offer Remind me.
    expect(row!.textContent).toContain("From this copy's guide.Remind me");
    expect(p.watch).not.toHaveBeenCalled();
  });

  it("keeps a programme's open description attached when channel copies change its row position", async () => {
    const p = await page("palette", "news");
    await act(async () => {
      p.client.setQueryData(queries.search("news").queryKey, responses(all));
      p.client.setQueryData(
        queries.programmes("news").queryKey,
        ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"].map((title, at) => ({
          channel: green[1]!,
          programme: {
            ...later,
            title,
            start: later.start + at * 1000,
            description: `About ${title}`,
          },
        })),
      );
    });
    await settled();

    const programmeRow = (title: string) =>
      programmeResults().find((row) => row.textContent?.includes(title))!;

    await p.click(programmeRow("Epsilon").querySelector("button")!);
    expect(programmeRow("Epsilon").textContent).toContain("About Epsilon");
    await p.click(
      p.rows()[0]!.parentElement!.querySelector<HTMLElement>('[aria-label="Show copies"]')!,
    );
    expect(programmeRow("Epsilon").textContent).toContain("About Epsilon");
    expect(programmeRow("Alpha").textContent).not.toContain("About Alpha");
    await p.click(
      p.rows()[0]!.parentElement!.querySelector<HTMLElement>('[aria-label="Hide copies"]')!,
    );
    expect(programmeRow("Epsilon").textContent).toContain("About Epsilon");
    expect(p.watch).not.toHaveBeenCalled();
  });

  it("SearchPalette retains both an on-now programme and its later match", async () => {
    const p = await page("palette", "news");
    await act(async () =>
      p.client.setQueryData(queries.programmes("news").queryKey, [
        {
          channel: green[1]!,
          programme: { ...programme("Morning news"), start: Date.now() - 120000 },
        },
        { channel: green[1]!, programme: later },
      ]),
    );
    await settled();
    const rows = programmeResults();
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Morning news");
    expect(rows[0]!.textContent).toContain("On now");
    expect(rows[1]!.textContent).toContain("Evening news");
    expect(rows[1]!.getAttribute("aria-selected")).toBe("true");
    await p.press("ArrowUp", p.field());
    await p.press("Enter", p.field());
    expect(p.watch).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscriptionId: green[1]!.subscriptionId, id: green[1]!.id }),
    );
  });

  it("SearchPalette retains programme matches beyond the twenty channel-name results", async () => {
    const p = await page("palette", "news");

    const names = Array.from({ length: 25 }, (_, index): LiveChannel => ({
      ...blue[0]!,
      id: `news-${index}`,
      name: `News ${index}`,
      title: `News ${index}`,
      searchIdentity: {
        title: `news ${index}`,
        region: "Belgium",
        language: null,
        topics: ["Belgium|news"],
        guideId: null,
      },
      variants: [{ id: `news-${index}`, name: `News ${index}`, tags: [], quality: null }],
    }));

    await act(async () => p.client.setQueryData(queries.search("news").queryKey, responses(names)));
    await expect.poll(() => p.rows().length).toBe(20);

    const rows = [
      ...document.querySelectorAll<HTMLElement>('[role="treeitem"]:not([data-guide-search])'),
    ];

    expect(rows).toHaveLength(21);
    expect(rows[20]!.textContent).toContain("Evening news");
    expect(p.scope().textContent).toContain("20 channels · 20 streams");

    // Twenty Downs from the first row reach the programme, with the guide-search row after it.
    for (let index = 0; index < 20; index++) await p.press("ArrowUp", p.field());

    for (let index = 0; index < 20; index++) await p.press("ArrowDown", p.field());
    expect(p.field().getAttribute("aria-activedescendant")).toBe(rows[20]!.id);
    await p.press("Enter", p.field());
    expect(rows[20]!.textContent).toContain("From this copy's guide.");
    expect(p.watch).not.toHaveBeenCalled();
  });

  // VRT 1's two copies, then VRT Canvas on its own row, all from the first subscription.
  it.each(["guide", "palette"] as const)(
    "%s names a channel's subscription on its search rows only while several are saved",
    async (kind) => {
      const listed = [blue[0]!, blue[1]!, blue[2]!];

      const named = async (saved: readonly SubscriptionSummary[]) => {
        const p = await page(kind, kind === "guide" ? "" : "VRT", false, responses(listed));
        ipc.always("library.searchGroups", stamps(listed));
        await act(async () => {
          p.client.setQueryData(queries.subscriptions().queryKey, saved);
          p.client.setQueryData(queries.search("VRT").queryKey, responses(listed));
        });
        await settled();

        if (kind === "guide") {
          await p.search("VRT");
          p.field().blur();
          await p.press("ArrowRight", window);
        } else await p.press("ArrowRight", p.field());
        const rows = p.rows();
        expect(rows.map((row) => row.getAttribute("aria-label")?.split(",")[0])).toEqual([
          "VRT 1",
          "VRT 1",
          "VRT 1",
          "VRT Canvas",
        ]);

        const names = rows.map((row) =>
          `${row.getAttribute("aria-label")} ${row.textContent}`.includes("Northline"),
        );

        unmount();

        return names;
      };

      const northline = { ...SAVED, name: "Northline" };
      expect(await named([northline])).toEqual([false, false, false, false]);
      // A subscription whose login can't be read is still saved.
      expect(
        await named([northline, { ...SAVED, id: GREEN, name: "Green", needsSecret: true }]),
      ).toEqual([false, true, true, true]);
    },
  );
});

it("does not announce empty while titles or programmes are pending", async () => {
  const p = await page("palette", "");
  ipc.always("library.channels", []);
  const titles = ipc.hold("ondemand.search");
  const programmes = ipc.hold("guide.search");
  await p.type("missing");
  await settled(150);
  expect(p.scope().textContent).toContain("Searching");
  expect(p.scope().textContent).not.toContain("No matches");
  titles.resolve({ movies: [], series: [] });
  await settled();
  expect(p.scope().textContent).not.toContain("No matches");
  programmes.resolve([]);
  await settled();
  expect(p.scope().textContent).not.toContain("No matches");
  expect(p.scope().querySelector("[data-guide-search]")).not.toBeNull();
});

it("keeps a selected programme when channel results arrive before it", async () => {
  const p = await page("palette", "");
  const names = ipc.hold("library.channels");
  ipc.always("ondemand.search", { movies: [], series: [] });
  ipc.always("guide.search", [{ channel: green[1]!, programme: programme("Current news") }]);
  await p.type("current");
  await settled(150);
  await settled();
  expect(p.scope().querySelector('[aria-selected="true"]')?.textContent).toContain("Current news");
  names.resolve(responses(all));
  await settled();
  const selected = p.scope().querySelector('[aria-selected="true"]');
  expect(selected?.textContent).toContain("Current news");
  await p.press("Enter", p.field());
  expect(p.watch).toHaveBeenLastCalledWith(expect.objectContaining(ownedId(green[1]!)));
});

it("blocks old palette rows immediately within the input event, and respects IME keys", async () => {
  const p = await page("palette");
  const oldNames = p.rows().map((row) => row.textContent);
  const old = p.rows()[0]!;
  await act(async () => {
    p.field().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }),
    );
  });
  expect(p.watch).not.toHaveBeenCalled();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      p.field(),
      "Canvas",
    );
    p.field().dispatchEvent(new Event("input", { bubbles: true }));
    old.click();
    p.field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(p.watch).not.toHaveBeenCalled();
  expect(p.scope().querySelector('[role="tree"]')?.getAttribute("aria-disabled")).toBe("true");
  expect(p.rows()).not.toHaveLength(0);
  expect(p.rows().map((row) => row.textContent)).toEqual(oldNames);
  // An empty answer replaces the old rows once the typing delay ends.
  ipc.always("library.channels", []);
  ipc.always("guide.search", []);
  ipc.always("ondemand.search", { movies: [], series: [] });
  await settled(150);
  await settled();
  expect(p.rows()).toHaveLength(0);
  expect(p.scope().textContent).not.toContain("No matches");
  expect(p.scope().querySelector("[data-guide-search]")).not.toBeNull();
});

it("blocks old Live rows in the raw debounce window and keeps names usable on guide failure", async () => {
  const p = await page("guide");
  await p.search("VRT");
  const old = p.rows()[0]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      p.field(),
      "Canvas",
    );
    p.field().dispatchEvent(new Event("input", { bubbles: true }));
    old.click();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(p.watch).not.toHaveBeenCalled();
  ipc.refuse("guide.searchList", { kind: "unexpected", detail: "Fixture failure" });
  await settled(150);
  await settled();
  expect(p.rows()).toHaveLength(1);
  expect(p.scope().textContent).toContain("Service unavailable");
  await p.press("ArrowDown", p.field());
  await p.press("Enter");
  expect(p.watch).toHaveBeenLastCalledWith(expect.objectContaining(ownedId(blue[2]!)));
});

it("reports a failed palette source without announcing final empty", async () => {
  const p = await page("palette", "");
  ipc.always("library.channels", []);
  ipc.always("ondemand.search", { movies: [], series: [] });
  ipc.refuse("guide.search", { kind: "unexpected", detail: "Fixture failure" });
  await p.type("missing");
  await settled(150);
  await settled();
  expect(p.scope().textContent).toContain("Service unavailable");
  expect(p.scope().textContent).not.toContain("No matches");
});

it("keeps the selected Live name when programme-only matches prepend", async () => {
  const p = await page("guide");
  const programmes = ipc.hold("guide.searchList");
  await p.type("Canvas");
  await settled(150);
  await settled();
  expect(p.rows()).toHaveLength(1);
  await p.press("ArrowDown", p.field());
  programmes.resolve({ [ownedKey(blue[0]!)]: { now: true, later: null } });
  await settled();
  expect(p.rows()).toHaveLength(2);
  expect(document.activeElement?.textContent).toContain("VRT Canvas");
  await p.press("Enter");
  expect(p.watch).toHaveBeenLastCalledWith(expect.objectContaining(ownedId(blue[2]!)));
});

it("drops out-of-order palette replies and cancels on close before reopening", async () => {
  const p = await page("palette", "");
  ipc.always("guide.cancelSearch", null);
  const namesA = ipc.hold("library.channels");
  const programmesA = ipc.hold("guide.search");
  const titlesA = ipc.hold("ondemand.search");
  await p.type("Alpha");
  await settled(150);
  const first = ipc.argsOf("guide.search")[0]!.request;
  const namesB = ipc.hold("library.channels");
  const programmesB = ipc.hold("guide.search");
  ipc.always("ondemand.search", { movies: [], series: [] });
  await p.type("Beta");
  expect(ipc.argsOf("guide.cancelSearch")).toEqual([first]);
  await settled(150);
  const second = ipc.argsOf("guide.search")[1]!.request;
  ipc.always(
    "library.channels",
    responses(all.filter((channel) => channel.title === "VRT Canvas")),
  );
  ipc.always("guide.search", []);
  await p.type("Canvas");
  await settled(150);
  await settled();
  expect(p.rows()).toHaveLength(1);
  expect(p.rows()[0]!.textContent).toContain("VRT Canvas");
  namesB.resolve(responses(all));
  programmesB.resolve([]);
  namesA.resolve(responses(all));
  programmesA.resolve([]);
  titlesA.resolve({ movies: [], series: [] });
  await settled();
  expect(p.rows()).toHaveLength(1);
  expect(p.rows()[0]!.textContent).toContain("VRT Canvas");
  expect(ipc.argsOf("guide.cancelSearch")).toEqual([first, second]);
  const closing = ipc.hold("guide.search");
  await p.type("Closing");
  await settled(150);
  const third = ipc.argsOf("guide.search").at(-1)!.request;
  await act(async () => useUi.setState({ searchOpen: false }));
  expect(ipc.argsOf("guide.cancelSearch").at(-1)).toEqual(third);
  closing.resolve([]);
  await settled();
  await act(async () => useUi.setState({ searchOpen: true, searchFrom: "VRT" }));
  await settled();
  expect(p.field().value).toBe("VRT");
});

it("keeps a selected movie's owned version when channels arrive and opens that version on Enter", async () => {
  const p = await page("palette", "");
  const names = ipc.hold("library.channels");

  const title: Title = {
    kind: "movie",
    key: "movie:tmdb:fixture",
    subscriptionId: GREEN,
    id: "movie-fixture",
    name: "Fixture FR",
    title: "Fixture",
    originalTitle: null,
    originalLanguage: "fr",
    tags: ["FR"],
    year: 1995,
    posterUrl: null,
    backdropUrl: null,
    rating: null,
    addedAt: null,
    adult: false,
    tmdbId: "fixture",
    genres: [],
    versions: [{ subscriptionId: GREEN, id: "movie-fixture", tags: ["FR"] }],
  };

  ipc.always("ondemand.search", { movies: [title], series: [] });
  ipc.always("guide.search", []);
  await p.type("fixture");
  await settled(150);
  await settled();
  expect(p.scope().querySelector('[aria-selected="true"]')?.textContent).toContain("Fixture");
  names.resolve(responses(all));
  await settled();
  expect(p.scope().querySelector('[aria-selected="true"]')?.textContent).toContain("Fixture");
  await p.press("Enter", p.field());
  expect(useUi.getState().details).toMatchObject({
    kind: "movie",
    subscriptionId: GREEN,
    id: "movie-fixture",
  });
  expect(p.watch).not.toHaveBeenCalled();
});

/** Live TV on its own channels, which no other subscription's copies group with. */
async function live(channels: readonly LiveChannel[] = CHANNELS, list?: ChannelList) {
  const p = await page("guide", "", false, channels, list);
  ipc.always("library.searchGroups", []);

  return p;
}

/** Moves the fake clock 10 ms and flushes React until `check` passes, for a second at most. */
const ready = async (check: () => void) => {
  for (let waited = 10; ; waited += 10) {
    await act(async () => void (await vi.advanceTimersByTimeAsync(10)));

    try {
      return check();
    } catch (error) {
      if (waited >= 1000) throw error;
    }
  }
};

/** Types a search and answers it with the programme matches, keyed by provider channel id. */
async function searched(
  p: Awaited<ReturnType<typeof page>>,
  text: string,
  rows: string[],
  matches: Record<string, ListingMatch> = {},
) {
  const asked = ipc.argsOf("guide.searchList").length;
  const answer = ipc.hold("guide.searchList");
  await p.type(text);
  await ready(() => {
    expect(ipc.argsOf("guide.searchList")).toHaveLength(asked + 1);
    expect(ipc.argsOf("guide.searchList").at(-1)).toMatchObject({ query: text });
  });
  await act(async () => answer.resolve(found(matches)));
  await ready(() => expect(p.names()).toEqual(rows));
}

const laterMatch = (title: string): ListingMatch => ({
  now: false,
  later: { start: Date.now() + 2 * HOUR, title },
});

describe("searching the list Live TV shows", () => {
  it("shows All channels and names a removed category after refresh, then clears the message on another list", async () => {
    const p = await live();
    await act(async () => {
      p.client.setQueryData(queries.categories().queryKey, [
        {
          ...own("uk"),
          members: [own("uk")],
          name: "UK | NEWS",
          group: null,
          title: "News",
          channelCount: CHANNELS.length,
        },
      ]);
      p.client.setQueryData(browseChannels(own("uk")).queryKey, browseResult(CHANNELS));
      useUi.setState({ list: { kind: "category", category: own("uk") } });
    });
    await settled();
    expect(p.text()).toContain("News");
    await act(async () =>
      p.client.setQueryData(queries.categories().queryKey, [
        {
          ...own("other"),
          members: [own("other")],
          name: "Other",
          title: "Other",
          group: null,
          channelCount: 1,
        },
      ]),
    );
    await ready(() => expect(useUi.getState().list).toEqual({ kind: "all" }));
    expect(p.notice()).toContain("News is no longer listed. Showing all channels.");
    await p.choose("Favourites");
    await ready(() => expect(p.notice()).not.toContain("is no longer listed"));
  });

  it("shows names before programmes, then combines them in list order", async () => {
    const p = await live();
    const answer = ipc.hold("guide.searchList");

    await p.type("News");
    await ready(() =>
      expect(ipc.argsOf("guide.searchList").at(-1)).toMatchObject({ query: "News" }),
    );

    // Current name matches remain usable while the guide is still searching.
    expect(p.names()).toEqual(["BBC News", "Euronews"]);
    expect(p.text()).toContain("Searching");
    await p.click(p.rows()[0]!);
    expect(p.watch).toHaveBeenLastCalledWith(expect.objectContaining(own("4")));
    await act(async () => useUi.setState({ watching: false }));
    expect(ipc.argsOf("guide.searchList")).toEqual([
      {
        query: "News",
        channels: CHANNELS.map(ownedId),
        until: expect.any(Number),
        request: { view: "live", id: expect.any(String) },
      },
    ]);

    await act(async () =>
      answer.resolve(
        found({
          "1": { now: true, later: null },
          "2": laterMatch("ITV News at Ten"),
          "4": laterMatch("Newsnight"),
        }),
      ),
    );
    await ready(() => expect(p.names()).toEqual(["BBC One", "ITV1", "BBC News", "Euronews"]));
    expect(p.text()).toContain("4 channels · 4 streams");
    expect(p.row("ITV1")?.textContent).toContain("ITV News at Ten");

    // What matched is marked: in a name, inside a word, and in the later programme.
    const marked = (title: string) =>
      [...(p.row(title)?.querySelectorAll("mark") ?? [])].map((mark) => mark.textContent);

    expect(marked("BBC News")).toEqual(["News", "News"]);
    expect(marked("Euronews")).toEqual(["news"]);
    expect(marked("ITV1")).toEqual(["News"]);
  });

  it("finds names without a guide, by the provider's name too and whatever the accents", async () => {
    const p = await live();
    const answer = ipc.hold("guide.searchList");
    await p.type("comedy");
    await ready(() =>
      expect(ipc.argsOf("guide.searchList").at(-1)).toMatchObject({ query: "comedy" }),
    );
    answer.reject({ kind: "unexpected", detail: "No guide." });
    await ready(() => expect(p.names()).toEqual(["Dave"]));

    await searched(p, "EEN", ["Één"]);

    await searched(p, "bbc news", ["BBC News"]);
  });

  it("goes to the field with /, hands the keys to the channels found, and clears before it leaves", async () => {
    const p = await live();

    await p.press("/", window);
    expect(document.activeElement).toBe(p.field());
    // In the field a digit is text, not a channel number.
    await p.press("4");
    await settled(1300);
    expect(p.watch).not.toHaveBeenCalled();
    await searched(p, "4", ["Channel 4"]);

    await searched(p, "bbc", ["BBC One", "BBC News"]);
    await p.press("ArrowDown");
    expect(document.activeElement).not.toBe(p.field());
    await p.press("ArrowDown");
    await p.press("Enter");
    expect(p.watch).toHaveBeenLastCalledWith(expect.objectContaining(own("4")));
    expect(useUi.getState().watching).toBe(true);

    // Back from Watch, the search stands. Escape clears it first, and only then goes Home.
    await act(async () => useUi.setState({ watching: false }));
    expect(p.names()).toEqual(["BBC One", "BBC News"]);
    await p.press("Escape");
    expect(p.field().value).toBe("");
    expect(p.names()).toHaveLength(CHANNELS.length);
    expect(useUi.getState().view).toBe("live");
    await p.press("Escape");
    expect(useUi.getState().view).toBe("home");
  });

  it("clears and leaves the field on Escape there, and watches the first channel found on Enter twice", async () => {
    const p = await live();
    await p.press("/", window);
    await searched(p, "itv", ["ITV1"]);

    await p.press("Escape");
    expect(p.field().value).toBe("");
    expect(document.activeElement).not.toBe(p.field());
    expect(useUi.getState().view).toBe("live");

    await p.press("/", window);
    await searched(p, "euro", ["Euronews"]);
    await p.press("Enter");
    expect(useUi.getState().watching).toBe(false);
    expect(p.watch).not.toHaveBeenCalled();
    await p.press("Enter");
    expect(p.watch).toHaveBeenLastCalledWith(expect.objectContaining(own("5")));
  });

  it("searches the favourites alone, and every channel for the same once asked", async () => {
    const favourites = FAVOURITES.map(({ id }) => CHANNELS.find((channel) => channel.id === id)!);
    const p = await live(favourites, { kind: "favourites" });
    p.client.setQueryData(browseChannels(null).queryKey, browseResult(CHANNELS));
    expect(p.field().placeholder).toBe("Search Favourites");

    await searched(p, "bbc", ["BBC News", "BBC One"]);
    expect(ipc.argsOf("guide.searchList").at(-1)).toMatchObject({
      query: "bbc",
      channels: FAVOURITES,
    });

    await searched(p, "dave", []);
    expect(p.text()).toContain("Nothing in Favourites for dave.");
    expect(useUi.getState().searchFrom).toBe("dave");

    const asked = ipc.argsOf("guide.searchList").length;
    const everywhere = ipc.hold("guide.searchList");
    await p.choose("Search all channels");
    await ready(() => expect(ipc.argsOf("guide.searchList")).toHaveLength(asked + 1));
    everywhere.resolve({});
    await ready(() => expect(p.names()).toEqual(["Dave"]));
    expect(useUi.getState().list).toEqual({ kind: "all" });
    expect(p.field().value).toBe("dave");
    expect(ipc.argsOf("guide.searchList").at(-1)).toEqual({
      query: "dave",
      channels: CHANNELS.map(ownedId),
      request: { view: "live", id: expect.any(String) },
      until: expect.any(Number),
    });

    // Another list starts without the search.
    await p.choose("Favourites");
    expect(p.field().value).toBe("");
    expect(p.names()).toEqual(["BBC News", "ITV1", "BBC One"]);
  });

  it("opens the rest of the day on the later programme found, with its description", async () => {
    const p = await live();
    const start = Date.now() + 2 * HOUR;

    const at = (from: number, title: string, description: string): Programme => ({
      start: from,
      stop: from + HOUR,
      title,
      description,
    });

    await searched(p, "ten", ["ITV1"], {
      "2": { now: false, later: { start, title: "News at Ten" } },
    });

    const day = ipc.hold("guide.schedule");
    await p.press("ArrowRight");
    await ready(() => expect(ipc.argsOf("guide.schedule")).toHaveLength(1));
    day.resolve([
      at(start - 2 * HOUR, "Emmerdale", "On now."),
      at(start - HOUR, "Trigger Point", "Not what was searched for."),
      at(start, "News at Ten", "The day's news."),
    ]);
    await ready(() => expect(p.row("ITV1")?.textContent).toContain("The day's news."));

    expect(ipc.argsOf("guide.schedule")).toEqual([
      // The viewer's day: the main process reads no further.
      {
        channel: { subscriptionId: SUBSCRIPTION, id: "2" },
        from: expect.any(Number),
        until: expect.any(Number),
      },
    ]);
    expect(p.row("ITV1")?.textContent).not.toContain("Not what was searched for.");
    // A programme still to come opens with Remind me under its description.
    expect(p.row("ITV1")?.textContent).toContain("The day's news.Remind me");
    // Opening it plays nothing: only the row itself watches the channel.
    expect(useUi.getState().watching).toBe(false);
    expect(p.watch).not.toHaveBeenCalled();
  });
});

describe("what a list search asks the guide again for", () => {
  const FIRST = [own("1"), own("2")];
  const LAST = [own("3"), own("4")];

  const listedAs = (ids: readonly { id: string }[], tag = "") =>
    ids.map(({ id }) => {
      const listed = CHANNELS.find((each) => each.id === id)!;

      return { ...listed, title: listed.title + tag };
    });

  /** Live TV on a category of two channels, next to another category of two. */
  async function categories(first = listedAs(FIRST), last = listedAs(LAST)) {
    const p = await live();
    ipc.always("guide.cancelSearch", null);
    await act(async () => {
      p.client.setQueryData(
        queries.categories().queryKey,
        ["first", "last"].map((id) => ({
          ...own(id),
          members: [own(id)],
          name: id,
          title: id,
          group: null,
          channelCount: 2,
        })),
      );
      p.client.setQueryData(browseChannels(own("first")).queryKey, browseResult(first));
      p.client.setQueryData(browseChannels(own("last")).queryKey, browseResult(last));
    });

    const show = (id: string) =>
      act(async () => useUi.setState({ list: { kind: "category", category: own(id) } }));

    await show("first");

    return { ...p, show, asked: () => ipc.argsOf("guide.searchList") };
  }

  it("keeps the programmes found when the same channels are listed anew", async () => {
    const p = await categories();
    await searched(p, "quiz", ["ITV1"], { "2": laterMatch("Pub Quiz") });

    const listed = holdCurrentBrowse();
    await updateCatalogue(SUBSCRIPTION, CHANNELS.length);
    listed.resolve(browseResult(listedAs(FIRST, " HD")));

    // A second search would never be answered here, and this name alone doesn't match.
    await ready(() => expect(p.names()).toEqual(["ITV1 HD"]));
    expect(p.text()).toContain("Pub Quiz");
    await settled(150);
    expect(p.names()).toEqual(["ITV1 HD"]);
    expect(p.asked()).toHaveLength(1);
  });

  it("asks for another list of as many channels, and drops the search still under way", async () => {
    const p = await categories();
    const first = ipc.hold("guide.searchList");
    await p.type("quiz");
    await ready(() => expect(p.asked()).toHaveLength(1));

    const last = ipc.hold("guide.searchList");
    await act(async () =>
      p.client.setQueryData(browseChannels(own("first")).queryKey, browseResult(listedAs(LAST))),
    );
    await ready(() => expect(p.asked().map(({ channels }) => channels)).toEqual([FIRST, LAST]));
    expect(ipc.argsOf("guide.cancelSearch")).toEqual([p.asked()[0]!.request]);

    first.resolve(found({ "3": laterMatch("Late answer") }));
    last.resolve(found({ "4": laterMatch("Pub Quiz") }));
    await ready(() => expect(p.names()).toEqual(["BBC News"]));
    await settled();
    expect(p.names()).toEqual(["BBC News"]);
  });

  it("asks again when the same channels come in another order", async () => {
    const p = await categories();
    await searched(p, "quiz", ["ITV1"], { "2": laterMatch("Pub Quiz") });

    await act(async () =>
      p.client.setQueryData(
        browseChannels(own("first")).queryKey,
        browseResult(listedAs(FIRST.toReversed())),
      ),
    );
    await ready(() =>
      expect(p.asked().map(({ channels }) => channels)).toEqual([FIRST, FIRST.toReversed()]),
    );
  });

  it("shows an earlier list's fresh answer at once, also when its channels were listed anew", async () => {
    const p = await categories();
    await searched(p, "quiz", ["ITV1"], { "2": laterMatch("Pub Quiz") });
    await p.show("last");
    await searched(p, "quiz", ["BBC News"], { "4": laterMatch("News Quiz") });

    await act(async () =>
      p.client.setQueryData(
        browseChannels(own("first")).queryKey,
        browseResult(listedAs(FIRST, " HD")),
      ),
    );
    await p.show("first");
    await p.type("quiz");
    await ready(() => expect(p.names()).toEqual(["ITV1 HD"]));
    expect(p.text()).toContain("Pub Quiz");
    expect(p.asked()).toHaveLength(2);
  });

  it("shows a list's fresh answer at once after searches in many others", async () => {
    const p = await categories();
    await searched(p, "quiz", ["ITV1"], { "2": laterMatch("Pub Quiz") });
    await p.show("last");

    const others = [...CHANNELS.map((_, index) => CHANNELS.slice(index)), CHANNELS.toReversed()];

    for (const [index, listed] of others.entries()) {
      await act(async () =>
        p.client.setQueryData(browseChannels(own("last")).queryKey, browseResult(listed)),
      );
      await searched(p, `quiz ${index}`, []);
    }

    const asked = p.asked().length;
    await p.show("first");
    await p.type("quiz");
    await ready(() => expect(p.names()).toEqual(["ITV1"]));
    expect(p.text()).toContain("Pub Quiz");
    expect(p.asked()).toHaveLength(asked);
  });

  it("asks for each subscription's channels, also when their providers number them alike", async () => {
    const theirs = listedAs(FIRST).map((each) => ({ ...each, subscriptionId: GREEN }));
    const p = await categories(listedAs(FIRST), theirs);
    await searched(p, "quiz", ["ITV1"], { "2": laterMatch("Pub Quiz") });

    await p.show("last");
    const answer = ipc.hold("guide.searchList");
    await p.type("quiz");
    await ready(() =>
      expect(p.asked().map(({ channels }) => channels)).toEqual([FIRST, theirs.map(ownedId)]),
    );
    answer.resolve({ [ownedKey(theirs[0]!)]: laterMatch("Their Quiz") });
    await ready(() => expect(p.names()).toEqual(["BBC One"]));
  });

  it("lets go of a searched list's channels once its page and answers are gone", async () => {
    const search = async () => {
      const p = await categories();
      await searched(p, "quiz", ["ITV1"], { "2": laterMatch("Pub Quiz") });

      return new WeakRef(p.asked()[0]!.channels!);
    };

    const searchedIds = await search();

    unmount();
    unmount = () => {};

    ipc.reset(VIEWER);
    vi.useRealTimers();
    setFlagsFromString("--expose-gc");
    const collect: () => void = runInNewContext("gc");
    setFlagsFromString("--no-expose-gc");

    await vi.waitFor(() => {
      collect();
      // Not the ids themselves: a failed try would keep them for the next.
      expect(searchedIds.deref() === undefined).toBe(true);
    });
  });

  it("keeps an answer where its key alone finds it", async () => {
    const p = await categories();
    await searched(p, "quiz", ["ITV1"], { "2": laterMatch("Pub Quiz") });
    const { queryKey } = queries.listSearch({ channels: FIRST }, "quiz", p.asked()[0]!.until);
    expect(p.client.getQueryData(queryKey)).toMatchObject({ query: "quiz" });

    ipc.hold("guide.searchList");
    await act(async () => void p.client.invalidateQueries({ queryKey, exact: true }));
    await ready(() => expect(p.asked()).toHaveLength(2));
  });

  it("asks up to the end of the new day once midnight passes", async () => {
    vi.setSystemTime(new Date(2026, 10, 3, 23, 58, 30));
    const p = await categories();
    await searched(p, "quiz", ["ITV1"], { "2": laterMatch("Pub Quiz") });

    ipc.always("guide.searchList", found({ "2": laterMatch("Pub Quiz") }));
    await settled(150_000);
    // Each minute asks again too, up to the end of the same day.
    expect([...new Set(p.asked().map(({ until }) => until))]).toEqual([
      new Date(2026, 10, 4).getTime(),
      new Date(2026, 10, 5).getTime(),
    ]);
  });

  it("asks a new guide once for the open search, with its rows kept, and for others as they return", async () => {
    const p = await categories();
    const stopGuide = syncGuideUpdates(p.client);

    try {
      await searched(p, "drama", ["BBC One"], { "1": laterMatch("Drama") });
      await searched(p, "quiz", ["ITV1"], { "2": laterMatch("Pub Quiz") });

      const refreshed = ipc.hold("guide.searchList");
      await act(async () => ipc.emit("guide.updated", null));
      await ready(() =>
        expect(p.asked().map(({ query }) => query)).toEqual(["drama", "quiz", "quiz"]),
      );
      expect(p.names()).toEqual(["ITV1"]);
      refreshed.resolve(found({ "1": laterMatch("Pub Quiz") }));
      await ready(() => expect(p.names()).toEqual(["BBC One"]));

      const returned = ipc.hold("guide.searchList");
      await p.type("drama");
      await ready(() => expect(p.asked().at(-1)).toMatchObject({ query: "drama" }));
      expect(p.asked()).toHaveLength(4);
      returned.resolve(found({ "2": laterMatch("Drama") }));
      await ready(() => expect(p.names()).toEqual(["ITV1"]));
    } finally {
      stopGuide();
    }
  });
});

it("finds joined channel spellings in Live without changing list order or programme scope", async () => {
  const p = await live([
    channel("1", "O’Brien"),
    channel("2", "Spider-Man"),
    channel("3", "Spider Man"),
  ]);

  await searched(p, "spiderman", ["Spider-Man"]);
  expect(p.row("Spider-Man")?.querySelector("mark")?.textContent).toBe("Spider-Man");
  await searched(p, "obrien", ["O’Brien"]);
  expect(p.row("O’Brien")?.querySelector("mark")?.textContent).toBe("O’Brien");
});
