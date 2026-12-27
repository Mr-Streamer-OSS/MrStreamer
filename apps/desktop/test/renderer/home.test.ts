// @vitest-environment happy-dom
import { ipc } from "./support.ts";
import { browseResult } from "./browse-support.ts";
import { acceptPreferences } from "../../src/renderer/src/lib/preferences.ts";
import { QueryClient } from "@tanstack/react-query";
import { act, createElement, Fragment } from "react";
import { queryView } from "./mount.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsPage } from "../../src/renderer/src/features/settings/SettingsPage.tsx";
import { WindowBar } from "../../src/renderer/src/components/WindowBar.tsx";
import { useUi } from "../../src/renderer/src/app/ui-store.ts";
import { CustomizeHome } from "../../src/renderer/src/features/home/CustomizeHome.tsx";
import { TooltipProvider } from "../../src/renderer/src/components/ui/tooltip.tsx";

let unmount = () => {};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  unmount();
  useUi.setState({
    settings: null,
    view: "home",
    watching: false,
    details: null,
    savedEntry: null,
    updateDialog: null,
  });
  vi.useRealTimers();
});

/** Lets the page take in what just happened, on the fake clock. */
const settle = () => act(() => vi.advanceTimersByTimeAsync(20));

const labels = () =>
  [...document.querySelectorAll("li label")].map((label) => label.textContent?.trim());

const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (button) => button.getAttribute("aria-label") === name || button.textContent?.trim() === name,
  )!;

it("edits empty Home rows, retains focus and future IDs, serializes writes and resets defaults", async () => {
  ipc.reset();
  ipc.prefer({
    homeRows: [
      { id: "watchlist", visible: false },
      { id: "future", visible: false },
    ],
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mounted = queryView(client);
  await mounted.render(createElement(TooltipProvider, null, createElement(CustomizeHome)));
  unmount = mounted.unmount;
  await settle();
  expect(labels()).toEqual([
    "Watchlist",
    "Continue watching",
    "Recommendations",
    "Favourites",
    "Recently watched",
    "New movies",
    "New series",
    "Current category",
  ]);
  expect(document.querySelector<HTMLInputElement>("li input")?.checked).toBe(false);
  const held = ipc.hold("preferences.update");
  const move = button("Move Watchlist down");
  move.focus();
  await act(async () => {
    move.click();
    move.click();
  });
  await settle();
  expect(ipc.argsOf("preferences.update")).toHaveLength(1);
  expect(document.querySelector("section[aria-busy=true]")).not.toBeNull();
  expect(document.querySelector('[role="status"]')?.textContent).toBe("Saving…");
  expect(labels()[0]).toBe("Continue watching");
  await act(async () =>
    acceptPreferences(
      client,
      ipc.snapshot({
        volume: 0.6,
        muted: false,
        audioLanguage: "nl",
        homeRows: [
          { id: "watchlist", visible: false },
          { id: "future", visible: false },
        ],
      }),
    ),
  );
  await settle();
  expect(labels().slice(0, 2)).toEqual(["Continue watching", "Watchlist"]);
  const patch = ipc.argsOf("preferences.update")[0]!;
  expect(patch.homeRows?.at(-1)).toEqual({ id: "future", visible: false });
  await act(async () => held.resolve(ipc.snapshot({ volume: 1, muted: false, ...patch })));
  await settle();
  expect(labels().slice(0, 2)).toEqual(["Continue watching", "Watchlist"]);
  expect(document.activeElement).toBe(move);
  const visible = ipc.hold("preferences.update");
  await act(async () => document.querySelectorAll<HTMLInputElement>("li input")[1]!.click());
  await act(async () =>
    visible.resolve(
      ipc.snapshot({ volume: 1, muted: false, ...ipc.argsOf("preferences.update").at(-1)! }),
    ),
  );
  await settle();
  expect(document.querySelectorAll<HTMLInputElement>("li input")[1]!.checked).toBe(true);
  const reset = ipc.hold("preferences.update");
  await act(async () => button("Reset to defaults").click());
  expect(ipc.argsOf("preferences.update").at(-1)?.homeRows?.at(-1)).toEqual({
    id: "future",
    visible: false,
  });
  await act(async () =>
    reset.resolve(
      ipc.snapshot({ volume: 1, muted: false, ...ipc.argsOf("preferences.update").at(-1)! }),
    ),
  );
  await settle();
  expect(labels().slice(0, 3)).toEqual(["Continue watching", "Recommendations", "Watchlist"]);
  expect(
    [...document.querySelectorAll<HTMLInputElement>("li input")].every((input) => input.checked),
  ).toBe(true);
});

const checkbox = (name: string) =>
  [...document.querySelectorAll("li label")]
    .find((label) => label.textContent?.trim() === name)!
    .querySelector<HTMLInputElement>("input")!;

/** Real Settings tab switches and closing/reopening share the same preference write. */
async function showReopenable() {
  ipc.reset();
  const mounted = queryView(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  useUi.setState({ settings: "home" });
  await mounted.render(
    createElement(
      TooltipProvider,
      null,
      createElement(Fragment, null, createElement(WindowBar), createElement(SettingsPage)),
    ),
  );
  unmount = mounted.unmount;
  await settle();
}

it("returns from Home settings with Escape on a row checkbox", async () => {
  await showReopenable();
  const control = checkbox("Watchlist");
  control.focus();
  await act(async () =>
    control.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    ),
  );
  expect(useUi.getState().settings).toBeNull();
});

it("blocks a move during save notification and preserves the settled visibility on retry", async () => {
  await showReopenable();
  const hide = ipc.hold("preferences.update");
  await act(async () => checkbox("Watchlist").click());
  await settle();
  const hidden = ipc.argsOf("preferences.update")[0]!;
  hide.resolve(ipc.snapshot({ volume: 1, muted: false, ...hidden }));

  // Let the IPC promise finish before React receives the scheduled observer notification.
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(button("Move Watchlist up").getAttribute("aria-disabled")).toBe("true");
  button("Move Watchlist up").click();
  expect(ipc.argsOf("preferences.update")).toHaveLength(1);
  await settle();
  const move = ipc.hold("preferences.update");
  await act(async () => button("Move Watchlist up").click());
  const moved = ipc.argsOf("preferences.update")[1]!;
  expect(moved.homeRows?.[1]).toEqual({ id: "watchlist", visible: false });
  await act(async () => move.resolve(ipc.snapshot({ volume: 1, muted: false, ...moved })));
  await settle();
  expect(labels().slice(0, 3)).toEqual(["Continue watching", "Watchlist", "Recommendations"]);
  expect(checkbox("Watchlist").checked).toBe(false);
});

it("blocks reopened controls until a held save settles, then retains both edits", async () => {
  await showReopenable();
  const first = ipc.hold("preferences.update");
  await act(async () => button("Move Continue watching down").click());
  const reordered = ipc.argsOf("preferences.update")[0]!;
  await act(async () => button("General").click());
  await act(async () => button("Home").click());
  expect(checkbox("Watchlist").getAttribute("aria-disabled")).toBe("true");
  expect(button("Move Watchlist down").getAttribute("aria-disabled")).toBe("true");
  await act(async () => {
    button("Move Watchlist down").click();
    button("Reset to defaults").click();
    checkbox("Watchlist").click();
  });
  expect(ipc.argsOf("preferences.update")).toHaveLength(1);
  await act(async () => first.resolve(ipc.snapshot({ volume: 1, muted: false, ...reordered })));
  await settle();
  expect(labels().slice(0, 2)).toEqual(["Recommendations", "Continue watching"]);
  const second = ipc.hold("preferences.update");
  await act(async () => checkbox("Watchlist").click());
  const hidden = ipc.argsOf("preferences.update")[1]!;
  expect(hidden.homeRows?.slice(0, 2).map((row) => row.id)).toEqual([
    "recommendations",
    "continue",
  ]);
  expect(hidden.homeRows?.[2]).toEqual({ id: "watchlist", visible: false });
  await act(async () => second.resolve(ipc.snapshot({ volume: 1, muted: false, ...hidden })));
  await settle();
  expect(labels().slice(0, 2)).toEqual(["Recommendations", "Continue watching"]);
  expect(checkbox("Watchlist").checked).toBe(false);
});

it("shows a failed save after reopening, retains saved rows and allows retry then another edit", async () => {
  await showReopenable();
  const first = ipc.hold("preferences.update");
  await act(async () => checkbox("Watchlist").click());
  await act(async () => button("Back").click());
  await act(async () => button("Settings").click());
  await act(async () => button("Home").click());
  await act(async () => button("Move Watchlist up").click());
  expect(ipc.argsOf("preferences.update")).toHaveLength(1);
  await act(async () => first.reject({ kind: "unexpected", detail: "Disk write refused" }));
  await settle();
  expect(checkbox("Watchlist").checked).toBe(true);
  expect(labels().slice(0, 3)).toEqual(["Continue watching", "Recommendations", "Watchlist"]);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Disk write refused");
  const retry = ipc.hold("preferences.update");
  await act(async () => checkbox("Watchlist").click());
  const hidden = ipc.argsOf("preferences.update")[1]!;
  await act(async () => retry.resolve(ipc.snapshot({ volume: 1, muted: false, ...hidden })));
  await settle();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  const next = ipc.hold("preferences.update");
  await act(async () => button("Move Watchlist up").click());
  const moved = ipc.argsOf("preferences.update")[2]!;
  await act(async () => next.resolve(ipc.snapshot({ volume: 1, muted: false, ...moved })));
  await settle();
  expect(labels()[1]).toBe("Watchlist");
  expect(checkbox("Watchlist").checked).toBe(false);
});

// The complete Home view uses the same row preferences and public title actions as its controls.
it("promotes the first visible nonempty channel row once, across title rows, moves, hides and reset", async () => {
  const { HomeScreen } = await import("../../src/renderer/src/features/home/HomeScreen.tsx");
  const { SAVED, SUBSCRIPTION } = await import("./support.ts");
  const { defaultPreferences } = await import("@mrstreamer/contracts/preferences");
  const { queries } = await import("../../src/renderer/src/lib/queries.ts");

  const channel = {
    subscriptionId: SUBSCRIPTION,
    id: "one",
    name: "Channel one",
    title: "Channel one",
    tags: [],
    number: 1,
    logoUrl: null,
    categoryIds: ["all"],
    catchupDays: null,
    variants: [{ id: "one", name: "Channel one", tags: [], quality: null }],
  };

  const film = {
    kind: "movie" as const,
    key: "movie:continuing",
    subscriptionId: SUBSCRIPTION,
    id: "film",
    name: "Continuing film",
    title: "Continuing film",
    originalTitle: null,
    originalLanguage: null,
    tags: [],
    year: null,
    posterUrl: null,
    backdropUrl: null,
    rating: null,
    addedAt: null,
    adult: false,
    tmdbId: null,
    genres: [],
    versions: [{ subscriptionId: SUBSCRIPTION, id: "film", tags: [] }],
  };

  ipc.reset();
  ipc.always("subscription.list", [SAVED]);
  ipc.always("library.categories", [
    {
      subscriptionId: SUBSCRIPTION,
      id: "all",
      name: "Channels",
      title: "Channels",
      group: null,
      channelCount: 1,
      members: [{ subscriptionId: SUBSCRIPTION, id: "all" }],
    },
  ]);
  ipc.always("library.browse", browseResult([channel]));
  ipc.always("library.status", []);
  ipc.always("guide.listings", {});
  ipc.always("viewing.get", {
    favourites: [channel],
    recent: [channel],
    continueWatching: [
      {
        title: { kind: "movie", subscriptionId: SUBSCRIPTION, id: "film" },
        position: 500,
        duration: 1000,
        finished: false,
        at: 1,
        since: 1,
      },
    ],
    marked: [],
    sequence: 0,
  });
  ipc.always("ondemand.titles", [film]);
  ipc.always("ondemand.collection", { name: "All", total: 0, titles: [] });
  ipc.always("watchlist.list", { total: 0, entries: [] });
  ipc.prefer({
    homeRows: [
      { id: "watchlist", visible: true },
      { id: "category", visible: true },
      { id: "recent", visible: true },
      { id: "favourites", visible: true },
    ],
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queries.subscriptions().queryKey, [SAVED]);
  const mounted = queryView(client);
  const { container } = mounted;
  unmount = mounted.unmount;
  await mounted.render(
    createElement(
      TooltipProvider,
      null,
      createElement(
        Fragment,
        null,
        createElement(HomeScreen, { active: false }),
        createElement(SettingsPage),
      ),
    ),
  );
  await settle();

  const promoted = () =>
    container.querySelector("[data-home-promoted]")?.getAttribute("data-home-row");

  const assertOnce = (id: string) => {
    expect(promoted()).toBe(id);
    expect(container.querySelectorAll(`[data-home-row=${id}]`)).toHaveLength(1);
  };

  assertOnce("category");
  expect(
    [...container.querySelectorAll("[data-home-row]")].map((r) => r.getAttribute("data-home-row")),
  ).toEqual(["category", "recent", "favourites", "continue"]);
  await act(async () => button("Settings").click());
  await act(async () => button("Home").click());
  expect(button("Reset to defaults")).toBeDefined();
  expect([...document.querySelectorAll("button")].some((b) => b.textContent === "Done")).toBe(
    false,
  );

  const save = async (action: () => void) => {
    const held = ipc.hold("preferences.update");
    await act(async () => action());
    await act(async () =>
      held.resolve(
        ipc.snapshot({ ...defaultPreferences, ...ipc.argsOf("preferences.update").at(-1)! }),
      ),
    );
    await settle();
  };

  await save(() => checkbox("Current category").click());
  assertOnce("recent");
  await save(() => button("Move Favourites up").click());
  assertOnce("favourites");
  await save(() => checkbox("Favourites").click());
  assertOnce("recent");
  await save(() => button("Reset to defaults").click());
  assertOnce("favourites");
});

it("sparse saved titles keep their resolved owner and unavailable-entry action without eager details", async () => {
  const measuredWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1280);
  const { HomeScreen } = await import("../../src/renderer/src/features/home/HomeScreen.tsx");
  const { useUi } = await import("../../src/renderer/src/app/ui-store.ts");
  const { SAVED, SUBSCRIPTION } = await import("./support.ts");
  const { queries } = await import("../../src/renderer/src/lib/queries.ts");

  const title = {
    kind: "movie" as const,
    key: "movie:original",
    subscriptionId: SUBSCRIPTION,
    id: "original",
    name: "Owned movie",
    title: "Owned movie",
    originalTitle: null,
    originalLanguage: null,
    tags: [],
    year: 2024,
    posterUrl: null,
    backdropUrl: null,
    rating: null,
    addedAt: null,
    adult: false,
    tmdbId: null,
    genres: [],
    versions: [{ subscriptionId: SUBSCRIPTION, id: "original", tags: [] }],
  };

  const resolved = {
    subscriptionId: SUBSCRIPTION,
    id: "saved",
    kind: "movie" as const,
    name: title.name,
    year: title.year,
    savedAt: 1,
    title,
    artworkUrl: null,
    sources: [SUBSCRIPTION],
    listed: true,
  };

  const unavailable = { ...resolved, id: "missing", name: "Missing movie", title: null };
  ipc.reset();
  useUi.setState(useUi.getInitialState(), true);
  ipc.always("subscription.list", [SAVED]);
  ipc.always("library.categories", []);
  ipc.always("library.browse", browseResult([]));
  ipc.always("library.status", []);
  ipc.always("viewing.get", {
    favourites: [],
    recent: [],
    continueWatching: [],
    marked: [],
    sequence: 0,
  });
  ipc.always("ondemand.collection", { name: "All", total: 0, titles: [] });
  ipc.always("watchlist.list", { total: 2, entries: [resolved, unavailable] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queries.subscriptions().queryKey, [SAVED]);
  const mounted = queryView(client);
  const { container } = mounted;
  unmount = () => {
    mounted.unmount();
    useUi.setState(useUi.getInitialState(), true);
    measuredWidth.mockRestore();
  };

  await mounted.render(createElement(HomeScreen, { active: false }));
  await settle();
  const cards = container.querySelectorAll("[data-home-row=watchlist] article");
  expect(cards).toHaveLength(2);
  expect(cards[0]?.textContent).toContain("Play");
  expect(cards[1]?.textContent).toContain("Unavailable");
  expect(cards[1]?.textContent).not.toContain("Play");
  expect(ipc.argsOf("ondemand.details")).toHaveLength(0);
  await act(async () => cards[0]!.querySelector<HTMLButtonElement>("button[title]")!.click());
  expect(useUi.getState().details).toEqual({
    kind: "movie",
    subscriptionId: SUBSCRIPTION,
    id: "original",
  });
  await act(async () =>
    [...cards[0]!.querySelectorAll("button")].find((b) => b.textContent === "Details")!.click(),
  );
  expect(useUi.getState().details).toEqual({
    kind: "movie",
    subscriptionId: SUBSCRIPTION,
    id: "original",
  });
  await act(async () =>
    [...cards[1]!.querySelectorAll("button")].find((b) => b.textContent === "Details")!.click(),
  );
  expect(useUi.getState().savedEntry).toEqual(unavailable);
});

it("shows Watchlist and Continue watching read errors with Try again and keeps existing titles on refresh failure", async () => {
  const { HomeScreen } = await import("../../src/renderer/src/features/home/HomeScreen.tsx");
  const { SAVED, SUBSCRIPTION } = await import("./support.ts");
  const { queries } = await import("../../src/renderer/src/lib/queries.ts");

  const film = {
    kind: "movie" as const,
    key: "movie:continuing",
    subscriptionId: SUBSCRIPTION,
    id: "film",
    name: "Continuing film",
    title: "Continuing film",
    originalTitle: null,
    originalLanguage: null,
    tags: [],
    year: 2024,
    posterUrl: null,
    backdropUrl: null,
    rating: null,
    addedAt: null,
    adult: false,
    tmdbId: null,
    genres: [],
    versions: [{ subscriptionId: SUBSCRIPTION, id: "film", tags: [] }],
  };

  const savedEntry = {
    subscriptionId: SUBSCRIPTION,
    id: "saved",
    kind: "movie" as const,
    name: film.name,
    year: film.year,
    savedAt: 1,
    title: film,
    artworkUrl: null,
    sources: [SUBSCRIPTION],
    listed: true,
  };

  ipc.reset();
  ipc.always("subscription.list", [SAVED]);
  ipc.always("library.categories", []);
  ipc.always("library.browse", browseResult([]));
  ipc.always("library.status", []);
  ipc.always("ondemand.collection", { name: "All", total: 0, titles: [] });
  ipc.always("ondemand.titles", [film]);
  ipc.refuse("watchlist.list", { kind: "unexpected", detail: "watchlist file unreadable" });
  ipc.refuse("viewing.get", { kind: "unexpected", detail: "viewing record unreadable" });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queries.subscriptions().queryKey, [SAVED]);
  const mounted = queryView(client);
  const { container } = mounted;
  unmount = mounted.unmount;

  await mounted.render(
    createElement(TooltipProvider, null, createElement(HomeScreen, { active: true })),
  );
  await settle();

  const watchlistRow = () => container.querySelector("[data-home-row=watchlist]");
  const continueRow = () => container.querySelector("[data-home-row=continue]");

  expect(watchlistRow()?.querySelector('[role="alert"]')?.textContent).toContain(
    "Watchlist couldn't be read.",
  );
  expect(watchlistRow()?.querySelector('[role="alert"]')?.textContent).toContain(
    "watchlist file unreadable",
  );
  expect(continueRow()?.querySelector('[role="alert"]')?.textContent).toContain(
    "Couldn't read what you watched.",
  );
  expect(continueRow()?.querySelector('[role="alert"]')?.textContent).toContain(
    "viewing record unreadable",
  );

  // Retrying recovers both rows cleanly.
  ipc.always("watchlist.list", { total: 1, entries: [savedEntry] });
  ipc.always("viewing.get", {
    favourites: [],
    recent: [],
    continueWatching: [
      {
        title: { kind: "movie", subscriptionId: SUBSCRIPTION, id: "film" },
        position: 500,
        duration: 1000,
        finished: false,
        at: 1,
        since: 1,
      },
    ],
    marked: [],
    sequence: 1,
  });

  await act(async () =>
    watchlistRow()?.querySelector<HTMLButtonElement>('[role="alert"] button')?.click(),
  );
  await act(async () =>
    continueRow()?.querySelector<HTMLButtonElement>('[role="alert"] button')?.click(),
  );
  await settle();

  expect(watchlistRow()?.querySelector('[role="alert"]')).toBeNull();
  expect(watchlistRow()?.textContent).toContain("Continuing film");
  expect(continueRow()?.querySelector('[role="alert"]')).toBeNull();
  expect(continueRow()?.textContent).toContain("Continuing film");

  // A later refresh failure keeps existing data visible alongside the error and Try again.
  ipc.refuse("watchlist.list", { kind: "unexpected", detail: "watchlist refresh failed" });
  ipc.refuse("viewing.get", { kind: "unexpected", detail: "viewing refresh failed" });
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["watchlist"] });
    await client.invalidateQueries({ queryKey: ["viewing"] });
  });
  await settle();

  expect(watchlistRow()?.textContent).toContain("Continuing film");
  expect(watchlistRow()?.querySelector('[role="alert"]')?.textContent).toContain(
    "watchlist refresh failed",
  );
  expect(continueRow()?.textContent).toContain("Continuing film");
  expect(continueRow()?.querySelector('[role="alert"]')?.textContent).toContain(
    "viewing refresh failed",
  );
});

it("shows the viewing read error with Try again for live-only viewers and when Continue watching is hidden", async () => {
  const { HomeScreen } = await import("../../src/renderer/src/features/home/HomeScreen.tsx");
  const { SAVED, SUBSCRIPTION } = await import("./support.ts");
  const { queries } = await import("../../src/renderer/src/lib/queries.ts");

  const channel = {
    subscriptionId: SUBSCRIPTION,
    id: "one",
    name: "Channel one",
    title: "Channel one",
    tags: [],
    number: 1,
    logoUrl: null,
    categoryIds: ["all"],
    catchupDays: null,
    variants: [{ id: "one", name: "Channel one", tags: [], quality: null }],
  };

  const liveOnly = {
    ...SAVED,
    kind: "m3u" as const,
    name: "Live list",
    username: "",
  };

  // Case 1: live-only subscription (no on-demand titles) with viewing.get failure.
  ipc.reset();
  ipc.always("subscription.list", [liveOnly]);
  ipc.always("library.categories", [
    {
      subscriptionId: SUBSCRIPTION,
      id: "all",
      name: "Channels",
      title: "Channels",
      group: null,
      channelCount: 1,
      members: [{ subscriptionId: SUBSCRIPTION, id: "all" }],
    },
  ]);
  ipc.always("library.browse", browseResult([channel]));
  ipc.always("library.status", []);
  ipc.always("guide.listings", {});
  ipc.refuse("viewing.get", { kind: "unexpected", detail: "live viewing unreadable" });

  let client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queries.subscriptions().queryKey, [liveOnly]);
  let mounted = queryView(client);
  unmount = mounted.unmount;

  await mounted.render(
    createElement(TooltipProvider, null, createElement(HomeScreen, { active: true })),
  );
  await settle();

  expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain(
    "Couldn't read what you watched.",
  );
  expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain(
    "live viewing unreadable",
  );
  expect(mounted.container.querySelector("[data-home-row=watchlist]")).toBeNull();

  ipc.always("viewing.get", {
    favourites: [channel],
    recent: [],
    continueWatching: [],
    marked: [],
    sequence: 1,
  });
  await act(async () =>
    mounted.container.querySelector<HTMLButtonElement>('[role="alert"] button')?.click(),
  );
  await settle();
  expect(mounted.container.querySelector('[role="alert"]')).toBeNull();
  expect(mounted.container.querySelector("[data-home-row=favourites]")).not.toBeNull();
  mounted.unmount();

  // Case 2: on-demand subscription with Continue watching hidden in Home preferences.
  ipc.reset();
  ipc.prefer({
    homeRows: [
      { id: "continue", visible: false },
      { id: "favourites", visible: true },
    ],
  });
  ipc.always("subscription.list", [SAVED]);
  ipc.always("library.categories", []);
  ipc.always("library.browse", browseResult([]));
  ipc.always("library.status", []);
  ipc.always("ondemand.collection", { name: "All", total: 0, titles: [] });
  ipc.always("watchlist.list", { total: 0, entries: [] });
  ipc.refuse("viewing.get", { kind: "unexpected", detail: "hidden continue viewing error" });

  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queries.subscriptions().queryKey, [SAVED]);
  mounted = queryView(client);
  unmount = mounted.unmount;

  await mounted.render(
    createElement(TooltipProvider, null, createElement(HomeScreen, { active: true })),
  );
  await settle();

  expect(mounted.container.querySelector("[data-home-row=continue]")).toBeNull();
  expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain(
    "hidden continue viewing error",
  );
});

it("keeps loaded Continue watching titles when a new continuing-titles query key fails", async () => {
  const measuredWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1280);
  const { HomeScreen } = await import("../../src/renderer/src/features/home/HomeScreen.tsx");
  const { SAVED, SUBSCRIPTION } = await import("./support.ts");
  const { queries } = await import("../../src/renderer/src/lib/queries.ts");

  const film = (id: string, title: string) => ({
    kind: "movie" as const,
    key: `movie:${id}`,
    subscriptionId: SUBSCRIPTION,
    id,
    name: title,
    title,
    originalTitle: null,
    originalLanguage: null,
    tags: [],
    year: 2024,
    posterUrl: null,
    backdropUrl: null,
    rating: null,
    addedAt: null,
    adult: false,
    tmdbId: null,
    genres: [],
    versions: [{ subscriptionId: SUBSCRIPTION, id, tags: [] }],
  });

  const first = film("f1", "First film");
  const second = film("f2", "Second film");

  ipc.reset();
  ipc.always("subscription.list", [SAVED]);
  ipc.always("library.categories", []);
  ipc.always("library.browse", browseResult([]));
  ipc.always("library.status", []);
  ipc.always("ondemand.collection", { name: "All", total: 0, titles: [] });
  ipc.always("watchlist.list", { total: 0, entries: [] });
  ipc.always("viewing.get", {
    favourites: [],
    recent: [],
    continueWatching: [
      {
        title: { kind: "movie", subscriptionId: SUBSCRIPTION, id: "f1" },
        position: 500,
        duration: 1000,
        finished: false,
        at: 1,
        since: 1,
      },
    ],
    marked: [],
    sequence: 1,
  });
  ipc.always("ondemand.titles", [first]);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queries.subscriptions().queryKey, [SAVED]);
  const mounted = queryView(client);
  unmount = () => {
    mounted.unmount();
    measuredWidth.mockRestore();
  };

  await mounted.render(
    createElement(TooltipProvider, null, createElement(HomeScreen, { active: true })),
  );
  await settle();

  const continueRow = () => mounted.container.querySelector("[data-home-row=continue]");
  expect(continueRow()?.textContent).toContain("First film");

  // Watching a second movie introduces a new continuing query key that fails.
  ipc.refuse("ondemand.titles", { kind: "unexpected", detail: "catalogue busy" });
  await act(async () => {
    client.setQueryData(queries.viewing().queryKey, {
      favourites: [],
      recent: [],
      continueWatching: [
        {
          title: { kind: "movie", subscriptionId: SUBSCRIPTION, id: "f2" },
          position: 300,
          duration: 1000,
          finished: false,
          at: 2,
          since: 2,
        },
        {
          title: { kind: "movie", subscriptionId: SUBSCRIPTION, id: "f1" },
          position: 500,
          duration: 1000,
          finished: false,
          at: 1,
          since: 1,
        },
      ],
      marked: [],
      sequence: 2,
    });
  });
  await settle();

  expect(continueRow()?.textContent).toContain("First film");
  expect(continueRow()?.querySelector('[role="alert"]')?.textContent).toContain("catalogue busy");

  ipc.always("ondemand.titles", [second, first]);
  await act(async () =>
    continueRow()?.querySelector<HTMLButtonElement>('[role="alert"] button')?.click(),
  );
  await settle();
  expect(continueRow()?.querySelector('[role="alert"]')).toBeNull();
  expect(continueRow()?.textContent).toContain("Second film");
  expect(continueRow()?.textContent).toContain("First film");
});

it("keeps cached Favourites and Recently watched visible alongside the error when a viewing refresh fails", async () => {
  const { HomeScreen } = await import("../../src/renderer/src/features/home/HomeScreen.tsx");
  const { SAVED, SUBSCRIPTION } = await import("./support.ts");
  const { queries } = await import("../../src/renderer/src/lib/queries.ts");

  const channel = {
    subscriptionId: SUBSCRIPTION,
    id: "one",
    name: "Channel one",
    title: "Channel one",
    tags: [],
    number: 1,
    logoUrl: null,
    categoryIds: ["all"],
    catchupDays: null,
    variants: [{ id: "one", name: "Channel one", tags: [], quality: null }],
  };

  const liveOnly = {
    ...SAVED,
    kind: "m3u" as const,
    name: "Live list",
    username: "",
  };

  ipc.reset();
  ipc.always("subscription.list", [liveOnly]);
  ipc.always("library.categories", [
    {
      subscriptionId: SUBSCRIPTION,
      id: "all",
      name: "Channels",
      title: "Channels",
      group: null,
      channelCount: 1,
      members: [{ subscriptionId: SUBSCRIPTION, id: "all" }],
    },
  ]);
  ipc.always("library.browse", browseResult([channel]));
  ipc.always("library.status", []);
  ipc.always("guide.listings", {});
  ipc.always("viewing.get", {
    favourites: [channel],
    recent: [channel],
    continueWatching: [],
    marked: [],
    sequence: 1,
  });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queries.subscriptions().queryKey, [liveOnly]);
  const mounted = queryView(client);
  unmount = mounted.unmount;

  await mounted.render(
    createElement(TooltipProvider, null, createElement(HomeScreen, { active: true })),
  );
  await settle();

  expect(mounted.container.querySelector("[data-home-row=favourites]")?.textContent).toContain(
    "Channel one",
  );
  expect(mounted.container.querySelector("[data-home-row=recent]")?.textContent).toContain(
    "Channel one",
  );

  // Later viewing refresh fails: cached Favourites and Recently watched stay visible with the alert.
  ipc.refuse("viewing.get", { kind: "unexpected", detail: "viewing refresh error" });
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["viewing"] });
  });
  await settle();

  expect(mounted.container.querySelector("[data-home-row=favourites]")?.textContent).toContain(
    "Channel one",
  );
  expect(mounted.container.querySelector("[data-home-row=recent]")?.textContent).toContain(
    "Channel one",
  );
  expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain(
    "Couldn't read what you watched.",
  );
  expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain(
    "viewing refresh error",
  );

  // Clicking Try again clears the error while keeping the rows.
  ipc.always("viewing.get", {
    favourites: [channel],
    recent: [channel],
    continueWatching: [],
    marked: [],
    sequence: 2,
  });
  await act(async () =>
    mounted.container.querySelector<HTMLButtonElement>('[role="alert"] button')?.click(),
  );
  await settle();
  expect(mounted.container.querySelector('[role="alert"]')).toBeNull();
  expect(mounted.container.querySelector("[data-home-row=favourites]")?.textContent).toContain(
    "Channel one",
  );
});

it("never restores stale adult artwork on a fast continuing-titles rejection after an adult-visibility reset", async () => {
  const { HomeScreen } = await import("../../src/renderer/src/features/home/HomeScreen.tsx");
  const { SAVED, SUBSCRIPTION } = await import("./support.ts");
  const { queries, syncOnDemand } = await import("../../src/renderer/src/lib/queries.ts");

  const film = {
    kind: "movie" as const,
    key: "movie:f1",
    subscriptionId: SUBSCRIPTION,
    id: "f1",
    name: "Private film",
    title: "Private film",
    originalTitle: null,
    originalLanguage: null,
    tags: [],
    year: 2024,
    posterUrl: "https://img.invalid/private-adult.jpg",
    backdropUrl: null,
    rating: null,
    addedAt: null,
    adult: false,
    tmdbId: null,
    genres: [],
    versions: [{ subscriptionId: SUBSCRIPTION, id: "f1", tags: [] }],
  };

  ipc.reset();
  ipc.always("subscription.list", [SAVED]);
  ipc.always("library.categories", []);
  ipc.always("library.browse", browseResult([]));
  ipc.always("library.status", []);
  ipc.always("ondemand.collection", { name: "All", total: 0, titles: [] });
  ipc.always("watchlist.list", { total: 0, entries: [] });
  ipc.always("viewing.get", {
    favourites: [],
    recent: [],
    continueWatching: [
      {
        title: { kind: "movie", subscriptionId: SUBSCRIPTION, id: "f1" },
        position: 500,
        duration: 1000,
        finished: false,
        at: 1,
        since: 1,
      },
    ],
    marked: [],
    sequence: 1,
  });
  ipc.always("ondemand.titles", [film]);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queries.subscriptions().queryKey, [SAVED]);
  const stop = syncOnDemand(client);
  const mounted = queryView(client);
  unmount = () => {
    stop();
    mounted.unmount();
  };

  await mounted.render(
    createElement(TooltipProvider, null, createElement(HomeScreen, { active: true })),
  );
  await settle();

  const continueRow = () => mounted.container.querySelector("[data-home-row=continue]");
  expect(continueRow()?.innerHTML).toContain("private-adult.jpg");

  // Adult reset + immediate refusal before React renders any intermediate loading state.
  ipc.refuse("ondemand.titles", { kind: "unexpected", detail: "catalogue busy" });
  await act(async () => {
    ipc.emit("ondemand.updated", {
      lists: [{ subscriptionId: SUBSCRIPTION, movies: 1, series: 0, fetchedAt: 2, failure: null }],
      metadata: null,
      markedForAdults: true,
    });
  });
  await settle();

  expect(continueRow()?.innerHTML).not.toContain("private-adult.jpg");
  expect(continueRow()?.textContent).not.toContain("Private film");
  expect(continueRow()?.querySelector('[role="alert"]')?.textContent).toContain("catalogue busy");
});
