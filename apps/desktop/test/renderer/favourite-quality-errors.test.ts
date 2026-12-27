// @vitest-environment happy-dom
import { ipc, SAVED, SUBSCRIPTION } from "./support.ts";
import { browseChannels, browseResult } from "./browse-support.ts";
import { QueryClient } from "@tanstack/react-query";
import { act, createElement, Fragment } from "react";
import { queryView } from "./mount.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveChannel } from "@mrstreamer/contracts/library";
import { defaultSubscriptionPreferences } from "@mrstreamer/contracts/preferences";
import { App } from "../../src/renderer/src/app/App.tsx";
import { closeWatch, openWatch, useUi } from "../../src/renderer/src/app/ui-store.ts";
import { TooltipProvider } from "../../src/renderer/src/components/ui/tooltip.tsx";
import { GuidePage } from "../../src/renderer/src/features/live/GuidePage.tsx";
import { SearchPalette } from "../../src/renderer/src/features/search/SearchPalette.tsx";
import { useFlash } from "../../src/renderer/src/features/watch/flash-state.ts";
import { WatchScreen } from "../../src/renderer/src/features/watch/WatchScreen.tsx";
import { selectProfileOwner } from "../../src/renderer/src/lib/ipc.ts";
import { queries } from "../../src/renderer/src/lib/queries.ts";
import { player } from "../../src/renderer/src/player/player.ts";
import { titlePlayer } from "../../src/renderer/src/player/title-player.ts";

Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
  configurable: true,
  get(this: HTMLElement) {
    return this.dataset["index"] === undefined ? 900 : 60;
  },
});

const channel: LiveChannel = {
  subscriptionId: SUBSCRIPTION,
  id: "vrt",
  name: "BE | VRT 1 FHD",
  title: "VRT 1",
  tags: [],
  number: 1,
  logoUrl: null,
  categoryIds: ["be"],
  catchupDays: null,
  variants: [
    { id: "vrt", name: "BE | VRT 1 FHD", tags: ["FHD"], quality: "fhd" },
    { id: "vrt-hd", name: "BE | VRT 1 HD", tags: ["HD"], quality: "hd" },
  ],
};

let unmount = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  ipc.reset();
  useFlash.setState({ text: null, at: 0, note: null });
});

afterEach(() => {
  unmount();
  act(() => {
    closeWatch();
    player.reset();
    titlePlayer.close();
  });
  useUi.setState({
    view: "live",
    list: { kind: "all" },
    watching: false,
    channelsOpen: false,
    searchOpen: false,
    searchFrom: "",
    settings: null,
  });
  useFlash.setState({ text: null, at: 0, note: null });
  vi.useRealTimers();
});

const settle = () => act(() => vi.advanceTimersByTimeAsync(150));

function seedClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queries.subscriptions().queryKey, [SAVED]);
  client.setQueryData(queries.categories().queryKey, [
    {
      subscriptionId: SUBSCRIPTION,
      id: "be",
      members: [{ subscriptionId: SUBSCRIPTION, id: "be" }],
      name: "BE",
      group: null,
      title: "Belgium",
      channelCount: 1,
    },
  ]);
  client.setQueryData(browseChannels(null).queryKey, browseResult([channel]));
  client.setQueryData(queries.libraryStatus().queryKey, [
    { subscriptionId: SUBSCRIPTION, channelCount: 1, fetchedAt: 1, failure: null, failedAt: null },
  ]);
  client.setQueryData(queries.viewing().queryKey, {
    sequence: 1,
    favourites: [],
    recent: [],
    continueWatching: [],
    marked: [],
  });
  ipc.always("subscription.list", [SAVED]);
  ipc.always("library.browse", browseResult([channel]));
  ipc.always("library.channels", [channel]);
  ipc.always("library.searchGroups", []);
  ipc.always("guide.listings", {});
  ipc.always("guide.search", []);
  ipc.always("ondemand.search", { movies: [], series: [] });
  ipc.always("customLists.get", []);
  ipc.always("reminders.list", { reminders: [], notifications: null });
  ipc.always("recordings.list", []);

  return client;
}

describe("B061: favourite save failures", () => {
  it("reports a favourite save failure in Live TV guide", async () => {
    const client = seedClient();
    useUi.setState({ view: "live", list: { kind: "all" }, watching: false, searchOpen: false });
    const mounted = queryView(client);
    unmount = mounted.unmount;
    await mounted.render(createElement(GuidePage, { active: true }));
    await settle();

    ipc.refuse("viewing.setFavourite", { kind: "unexpected", detail: "viewing db locked" });

    const star = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add to favourites"]',
    )!;

    expect(star).toBeTruthy();
    await act(async () => star.click());
    await settle();

    expect(star.getAttribute("aria-label")).toBe("Add to favourites");
    expect(mounted.container.textContent).toContain("Couldn't save favourite.");
    expect(mounted.container.textContent).toContain("viewing db locked");

    // A later successful toggle clears the favourite failure note.
    ipc.always("viewing.setFavourite", {
      sequence: 2,
      favourites: [{ subscriptionId: SUBSCRIPTION, id: channel.id }],
      recent: [],
      continueWatching: [],
      marked: [],
    });
    await act(async () => star.click());
    await settle();
    expect(mounted.container.textContent).not.toContain("Couldn't save favourite.");
  });

  it("reports a favourite save failure inside Search and lets the viewer dismiss it", async () => {
    const client = seedClient();
    useUi.setState({ searchOpen: true, searchFrom: "VRT" });
    const mounted = queryView(client);
    unmount = mounted.unmount;
    await mounted.render(createElement(SearchPalette));
    await settle();

    ipc.refuse("viewing.setFavourite", { kind: "unexpected", detail: "search favourite failed" });

    const star = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Add to favourites"]',
    )!;

    expect(star).toBeTruthy();
    await act(async () => star.click());
    await settle();

    expect(star.getAttribute("aria-label")).toBe("Add to favourites");
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Couldn't save favourite.");
    expect(alert?.textContent).toContain("search favourite failed");

    const close = [...alert!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === "Close",
    )!;

    const searchInput = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    await act(async () => {
      close.focus();
      close.click();
    });
    await settle();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(searchInput);
  });

  it("falls back to Flash when Search closes before a favourite save rejects", async () => {
    const client = seedClient();
    useUi.setState({ view: "live", list: { kind: "all" }, searchOpen: true, searchFrom: "" });
    const mounted = queryView(client);
    unmount = mounted.unmount;
    await mounted.render(
      createElement(
        Fragment,
        null,
        createElement(GuidePage, { active: true }),
        createElement(SearchPalette),
      ),
    );
    await settle();

    const searchInput = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        searchInput,
        "VRT",
      );
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    await settle();

    const pending = ipc.hold("viewing.setFavourite");

    const star = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[aria-label="Add to favourites"]',
    )!;

    expect(star).toBeTruthy();
    await act(async () => star.click());

    // Close Search before the save settles.
    await act(async () => useUi.setState({ searchOpen: false }));
    await settle();

    await act(async () =>
      pending.reject({ kind: "unexpected", detail: "late search favourite failed" }),
    );
    await settle();

    expect(mounted.container.textContent).toContain("Couldn't save favourite.");
    expect(mounted.container.textContent).toContain("late search favourite failed");
  });

  it("shows the fallback Flash error on Home when Search closes before a favourite save rejects", async () => {
    const client = seedClient();
    selectProfileOwner({ id: "default", revision: 1 });
    ipc.always("liveBrowse.get", { kind: "all" });
    ipc.always("output.status", {
      owner: { id: "default", revision: 1 },
      offers: [],
      airplayRoutes: null,
      scanning: false,
      receivers: [],
      output: { kind: "local" },
    });
    ipc.always("ondemand.status", { lists: [], metadata: null });
    ipc.always("viewing.get", {
      sequence: 1,
      favourites: [],
      recent: [],
      continueWatching: [],
      marked: [],
    });
    ipc.always("library.categories", [
      {
        subscriptionId: SUBSCRIPTION,
        id: "be",
        members: [{ subscriptionId: SUBSCRIPTION, id: "be" }],
        name: "BE",
        group: null,
        title: "Belgium",
        channelCount: 1,
      },
    ]);
    useUi.setState({ view: "home", list: { kind: "all" }, watching: false, searchOpen: false });
    const mounted = queryView(client);
    unmount = mounted.unmount;
    await mounted.render(createElement(TooltipProvider, null, createElement(App)));
    await settle();

    // Open Search over Home (neither Live TV nor Watch is mounted).
    await act(async () => useUi.setState({ searchOpen: true, searchFrom: "" }));
    await settle();

    const searchInput = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        searchInput,
        "VRT",
      );
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    await settle();

    const pending = ipc.hold("viewing.setFavourite");

    const star = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[aria-label="Add to favourites"]',
    )!;

    expect(star).toBeTruthy();
    await act(async () => star.click());

    // Close Search back to Home before the save rejects.
    await act(async () => useUi.setState({ searchOpen: false }));
    await settle();

    await act(async () =>
      pending.reject({ kind: "unexpected", detail: "home search favourite failed" }),
    );
    await settle();

    expect(mounted.container.textContent).toContain("Couldn't save favourite.");
    expect(mounted.container.textContent).toContain("home search favourite failed");
    expect(mounted.container.querySelector('[aria-label="Close message"]')).not.toBeNull();
  });

  it("tracks favourite failures per channel and ignores obsolete rejections after a newer success", async () => {
    const second: LiveChannel = {
      ...channel,
      id: "canvas",
      name: "BE | Canvas",
      title: "Canvas",
      number: 2,
      variants: [{ id: "canvas", name: "BE | Canvas", tags: [], quality: null }],
    };

    const client = seedClient();
    client.setQueryData(browseChannels(null).queryKey, browseResult([channel, second]));
    ipc.always("library.browse", browseResult([channel, second]));
    useUi.setState({ view: "live", list: { kind: "all" }, watching: false, searchOpen: false });
    const mounted = queryView(client);
    unmount = mounted.unmount;
    await mounted.render(createElement(GuidePage, { active: true }));
    await settle();

    const stars = [
      ...mounted.container.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Add to favourites"]',
      ),
    ];

    expect(stars).toHaveLength(2);

    // Channel A fails; succeeding on channel B must keep channel A's error visible.
    ipc
      .hold("viewing.setFavourite", ({ channel: target }) => target.id === channel.id)
      .reject({ kind: "unexpected", detail: "channel A failed" });
    await act(async () => stars[0]!.click());
    await settle();
    expect(mounted.container.textContent).toContain("channel A failed");

    ipc
      .hold("viewing.setFavourite", ({ channel: target }) => target.id === second.id)
      .resolve({
        sequence: 2,
        favourites: [{ subscriptionId: SUBSCRIPTION, id: second.id }],
        recent: [],
        continueWatching: [],
        marked: [],
      });
    await act(async () => stars[1]!.click());
    await settle();
    expect(mounted.container.textContent).toContain("channel A failed");

    // Two overlapping requests on channel A: newer succeeds first, older rejects later.
    const slowFailure = ipc.hold(
      "viewing.setFavourite",
      ({ channel: target }) => target.id === channel.id,
    );

    const fastSuccess = ipc.hold(
      "viewing.setFavourite",
      ({ channel: target }) => target.id === channel.id,
    );

    await act(async () => stars[0]!.click());
    await act(async () => stars[0]!.click());
    await act(async () =>
      fastSuccess.resolve({
        sequence: 3,
        favourites: [
          { subscriptionId: SUBSCRIPTION, id: second.id },
          { subscriptionId: SUBSCRIPTION, id: channel.id },
        ],
        recent: [],
        continueWatching: [],
        marked: [],
      }),
    );
    await settle();
    expect(mounted.container.textContent).not.toContain("channel A failed");

    await act(async () =>
      slowFailure.reject({ kind: "unexpected", detail: "stale channel A error" }),
    );
    await settle();
    expect(mounted.container.textContent).not.toContain("stale channel A error");
  });

  it("reports a favourite save failure from Watch bar, shortcut and channel overlay", async () => {
    const client = seedClient();
    const opened = ipc.hold("playback.open");
    await act(async () => {
      player.play(channel);
      openWatch();
    });
    const mounted = queryView(client);
    unmount = mounted.unmount;
    await mounted.render(createElement(WatchScreen));
    await act(async () => {
      opened.resolve({
        sessionId: "s1",
        channel: { subscriptionId: SUBSCRIPTION, id: channel.id },
        url: "http://127.0.0.1/stream/s1",
        format: "hls",
      });
      await vi.dynamicImportSettled();
    });
    await settle();

    // 1. Player bar star
    ipc.refuse("viewing.setFavourite", { kind: "unexpected", detail: "bar favourite failed" });

    const barStar = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add to favourites"]',
    )!;

    expect(barStar).toBeTruthy();
    await act(async () => barStar.click());
    await settle();

    expect(barStar.getAttribute("aria-pressed")).toBe("false");
    expect(mounted.container.textContent).toContain("Couldn't save favourite.");
    expect(mounted.container.textContent).toContain("bar favourite failed");
    expect(mounted.container.querySelector('[aria-label="Close message"]')).not.toBeNull();

    // Close the message and trigger via Watch shortcut ("s").
    await act(async () =>
      mounted.container.querySelector<HTMLButtonElement>('[aria-label="Close message"]')!.click(),
    );
    await settle();
    expect(mounted.container.textContent).not.toContain("bar favourite failed");

    ipc.refuse("viewing.setFavourite", { kind: "unexpected", detail: "shortcut favourite failed" });
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true }),
      );
    });
    await settle();
    expect(mounted.container.textContent).toContain("Couldn't save favourite.");
    expect(mounted.container.textContent).toContain("shortcut favourite failed");

    // 3. Channel overlay star
    useUi.setState({ channelsOpen: true });
    await settle();
    ipc.refuse("viewing.setFavourite", { kind: "unexpected", detail: "overlay favourite failed" });

    const overlay = mounted.container
      .querySelector<HTMLButtonElement>('button[aria-label="Close"]')!
      .closest(".z-20")!;

    const overlayStar = overlay.querySelector<HTMLButtonElement>(
      'button[aria-label="Add to favourites"]',
    )!;

    expect(overlayStar).toBeTruthy();
    await act(async () => overlayStar.click());
    await settle();
    expect(mounted.container.textContent).toContain("Couldn't save favourite.");
    expect(mounted.container.textContent).toContain("overlay favourite failed");
  });
});

describe("B062: quality preference read/save failures", () => {
  it("reports a preference save failure from More > Quality without reopening playback", async () => {
    const client = seedClient();
    ipc.always("subscription.preferences", defaultSubscriptionPreferences);
    openWatch();
    const opened = ipc.hold("playback.open");
    const mounted = queryView(client);
    unmount = mounted.unmount;
    await mounted.render(createElement(WatchScreen));
    await act(async () => {
      player.play(channel);
      opened.resolve({
        sessionId: "s1",
        channel: { subscriptionId: SUBSCRIPTION, id: channel.id },
        url: "http://127.0.0.1/stream/s1",
        format: "hls",
      });
      await vi.dynamicImportSettled();
    });
    await settle();

    const more = [...mounted.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.getAttribute("aria-label") === "More",
    )!;

    await act(async () => more.click());
    await settle();

    const qualityBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.getAttribute("aria-label") === "Quality" || b.textContent?.includes("Quality"),
    )!;

    await act(async () => qualityBtn.click());
    await settle();

    ipc.refuse("subscription.updatePreferences", {
      kind: "unexpected",
      detail: "prefs disk full",
    });
    const opensBefore = ipc.argsOf("playback.open").length;

    const hd = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "HD",
    )!;

    await act(async () => hd.click());
    await settle();

    expect(ipc.argsOf("playback.open")).toHaveLength(opensBefore);
    expect(mounted.container.textContent).toContain("Couldn't save quality.");
    expect(mounted.container.textContent).toContain("prefs disk full");
    expect(mounted.container.querySelector('[aria-label="Close message"]')).not.toBeNull();
  });

  it("reports a preference read failure when choosing another quality or Automatic on a failed channel", async () => {
    const client = seedClient();
    // Channel currently has FHD chosen so the failed state offers HD and Automatic.
    ipc.always("subscription.preferences", {
      ...defaultSubscriptionPreferences,
      channelVariants: { vrt: "vrt" },
    });
    openWatch();
    const opened = ipc.hold("playback.open");
    const mounted = queryView(client);
    unmount = mounted.unmount;
    await mounted.render(createElement(WatchScreen));
    await act(async () => {
      player.play(channel);
      opened.reject({
        kind: "stream",
        failure: { kind: "unavailable", status: 404 },
      });
    });
    await settle();

    // Now reading subscription preferences fails when pressing Automatic / HD.
    client.removeQueries({ queryKey: queries.subscriptionPreferences(SUBSCRIPTION).queryKey });
    ipc.refuse("subscription.preferences", { kind: "unexpected", detail: "prefs read error" });

    const opensBefore = ipc.argsOf("playback.open").length;

    const automatic = [...mounted.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Automatic",
    )!;

    expect(automatic).toBeTruthy();
    await act(async () => automatic.click());
    await settle();

    expect(ipc.argsOf("playback.open")).toHaveLength(opensBefore);
    expect(mounted.container.textContent).toContain("Couldn't save quality.");
    expect(mounted.container.textContent).toContain("prefs read error");
    expect(mounted.container.querySelector('[aria-label="Close message"]')).not.toBeNull();
  });
});
