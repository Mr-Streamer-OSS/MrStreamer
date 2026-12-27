// @vitest-environment happy-dom
// A row's Channel options popover suppresses clipped channel-name tooltips while it is open,
// and restores them once it closes, including when Restore channel closes it itself.
import { ipc, SAVED, SUBSCRIPTION } from "./support.ts";
import { QueryClient } from "@tanstack/react-query";
import { act, createElement } from "react";
import { queryView } from "./mount.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveChannel } from "@mrstreamer/contracts/library";
import { RESTORE_CHANNEL } from "@mrstreamer/contracts/preferences";
import { TooltipProvider } from "../../src/renderer/src/components/ui/tooltip.tsx";
import { ChannelTable } from "../../src/renderer/src/features/live/ChannelTable.tsx";
import { syncProfiles } from "../../src/renderer/src/features/profiles/profiles.ts";
import { queries } from "../../src/renderer/src/lib/queries.ts";

const RENAMED: LiveChannel = {
  subscriptionId: SUBSCRIPTION,
  id: "1",
  name: "NL | PROVIDER SPORTS HD",
  title: "My Sports",
  tags: [],
  number: 1,
  logoUrl: null,
  categoryIds: [],
  catchupDays: null,
  variants: [{ id: "1", name: "NL | PROVIDER SPORTS HD", tags: [], quality: null }],
  choices: { name: "My Sports" },
  provided: { title: "Provider Sports HD", number: 1 },
};

const RESTORED: LiveChannel = {
  subscriptionId: SUBSCRIPTION,
  id: "1",
  name: "NL | PROVIDER SPORTS HD",
  title: "Provider Sports HD",
  tags: [],
  number: 1,
  logoUrl: null,
  categoryIds: [],
  catchupDays: null,
  variants: [{ id: "1", name: "NL | PROVIDER SPORTS HD", tags: [], quality: null }],
};

const CLIPPED: LiveChannel = {
  subscriptionId: SUBSCRIPTION,
  id: "2",
  name: "INT | VERY LONG INTERNATIONAL DOCUMENTARY NETWORK HD",
  title: "Very Long International Documentary Network HD",
  tags: [],
  number: 2,
  logoUrl: null,
  categoryIds: [],
  catchupDays: null,
  variants: [
    {
      id: "2",
      name: "INT | VERY LONG INTERNATIONAL DOCUMENTARY NETWORK HD",
      tags: [],
      quality: null,
    },
  ],
};

let cleanup = () => {};

beforeEach(() => {
  ipc.reset();
  ipc.always("subscription.list", [SAVED]);
  ipc.always("profiles.list", [{ id: "default", name: "Default", deleting: false }]);
  ipc.always("output.status", {
    owner: { id: "default", revision: 1 },
    offers: [],
    airplayRoutes: null,
    scanning: false,
    receivers: [],
    output: { kind: "local" },
  });
  ipc.always("guide.listings", {});
  ipc.always("library.chooseForChannel", RESTORED);

  // happy-dom lays nothing out: give the scroller and rows height, and mark channel names clipped.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.dataset["index"] === undefined ? 900 : 60;
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.hasAttribute("data-name") ? 120 : 800;
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.hasAttribute("data-name") ? 280 : 800;
  });
});

afterEach(() => {
  cleanup();
  cleanup = () => {};

  vi.restoreAllMocks();
  vi.useRealTimers();
});

const EMPTY_CATEGORIES = new Map();
const EMPTY_SET = new Set<string>();
const EMPTY_WORDS: readonly string[] = [];
const EMPTY_MATCHES = {};
const noop = () => {};

function tableElement(channels: readonly LiveChannel[], selected: number | null) {
  return createElement(
    TooltipProvider,
    null,
    createElement(ChannelTable, {
      channels,
      searchRows: null,
      searchFocus: 0,
      categories: EMPTY_CATEGORIES,
      expandedCopies: EMPTY_SET,
      onToggleCopies: noop,
      onSelectSearch: noop,
      selected,
      covered: false,
      playingKey: null,
      expandedKey: null,
      favourites: EMPTY_SET,
      words: EMPTY_WORDS,
      matches: EMPTY_MATCHES,
      order: null,
      lists: null,
      unlisted: [],
      onRemoveUnlisted: noop,
      onWatch: noop,
      onWatchArchive: noop,
      onToggleSchedule: noop,
      onToggleFavourite: noop,
    }),
  );
}

async function mountTable(channels: readonly LiveChannel[], selected: number | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queries.subscriptions().queryKey, [SAVED]);
  const stopProfiles = syncProfiles(client);
  const view = queryView(client);

  cleanup = () => {
    view.unmount();
    stopProfiles();
  };

  await view.render(tableElement(channels, selected));
  await vi.waitFor(() => {
    expect(document.querySelector("[aria-label='Options for My Sports']")).not.toBeNull();
  });

  return {
    container: view.container,
    rerender: (nextChannels: readonly LiveChannel[], nextSelected: number | null) =>
      view.render(tableElement(nextChannels, nextSelected)),
  };
}

function fullNameTooltips(container: HTMLElement, title: string): HTMLElement[] {
  return [...document.body.querySelectorAll<HTMLElement>("[data-side]")]
    .filter((node) => !container.contains(node))
    .filter(
      (node) => node.getAttribute("role") !== "dialog" && !node.querySelector("[role=dialog]"),
    )
    .filter((node) => node.textContent?.includes(title));
}

function buttonByText(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (each) => each.textContent?.trim() === label,
  );
}

function optionsDialog(title: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[role="dialog"][aria-label="Options for ${title}"]`);
}

describe("ChannelTable channel options popover", () => {
  it("clears the table's open-menu state when Restore channel closes the popover", async () => {
    const view = await mountTable([RENAMED, CLIPPED]);

    // Open Channel options on the renamed channel.
    const trigger = document.querySelector<HTMLButtonElement>(
      "[aria-label='Options for My Sports']",
    )!;

    await act(async () => trigger.click());
    await vi.waitFor(() => expect(buttonByText("Restore channel")).toBeDefined());

    // While the popover is open, keyboard selection on a clipped channel must stay covered.
    await view.rerender([RENAMED, CLIPPED], 1);
    expect(fullNameTooltips(view.container, CLIPPED.title)).toHaveLength(0);

    // Press Restore channel; the save succeeds and the popover closes itself.
    const restore = ipc.hold("library.chooseForChannel");
    await act(async () => buttonByText("Restore channel")!.click());
    expect(ipc.argsOf("library.chooseForChannel")).toEqual([
      { channel: { subscriptionId: SUBSCRIPTION, id: "1" }, change: RESTORE_CHANNEL },
    ]);

    await act(async () => restore.resolve(RESTORED));
    await vi.waitFor(() => expect(buttonByText("Restore channel")).toBeUndefined());

    // After Restore channel closes the popover, keyboard selection shows the full name again.
    await view.rerender([RESTORED, CLIPPED], 1);
    await vi.waitFor(() => {
      expect(fullNameTooltips(view.container, CLIPPED.title).length).toBeGreaterThan(0);
    });

    // And hover on a clipped channel name also shows its full name again.
    await view.rerender([RESTORED, CLIPPED], null);
    await vi.waitFor(() => expect(fullNameTooltips(view.container, CLIPPED.title)).toHaveLength(0));

    vi.useFakeTimers();
    const clippedName = view.container.querySelector<HTMLElement>(`[data-name="${CLIPPED.name}"]`)!;

    await act(async () => {
      clippedName.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    vi.useRealTimers();

    await vi.waitFor(() => {
      expect(fullNameTooltips(view.container, CLIPPED.title).length).toBeGreaterThan(0);
    });
  });

  it("clears the table's open-menu state when a row unmounts with its options popover open", async () => {
    const view = await mountTable([RENAMED, CLIPPED]);

    const trigger = document.querySelector<HTMLButtonElement>(
      "[aria-label='Options for My Sports']",
    )!;

    await act(async () => trigger.click());
    await vi.waitFor(() => expect(buttonByText("Restore channel")).toBeDefined());

    // Removing the row while its popover is open must not leave the remaining rows covered.
    await view.rerender([CLIPPED], 0);
    await vi.waitFor(() => expect(buttonByText("Restore channel")).toBeUndefined());
    await vi.waitFor(() => {
      expect(fullNameTooltips(view.container, CLIPPED.title).length).toBeGreaterThan(0);
    });
  });

  it("does not clear another row's open menu when a previously restored row unmounts", async () => {
    const view = await mountTable([RENAMED, CLIPPED]);

    await act(async () => {
      document.querySelector<HTMLButtonElement>("[aria-label='Options for My Sports']")!.click();
    });
    await vi.waitFor(() => expect(buttonByText("Restore channel")).toBeDefined());

    const restore = ipc.hold("library.chooseForChannel");
    await act(async () => buttonByText("Restore channel")!.click());
    await act(async () => restore.resolve(RESTORED));
    await vi.waitFor(() => expect(buttonByText("Restore channel")).toBeUndefined());

    // Open the second row's options popover, then remove the first row.
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(`[aria-label='Options for ${CLIPPED.title}']`)!
        .click();
    });
    await vi.waitFor(() => expect(optionsDialog(CLIPPED.title)).not.toBeNull());

    await view.rerender([CLIPPED], 0);
    // The second row's popover remains open and clipped tooltips stay suppressed.
    expect(optionsDialog(CLIPPED.title)).not.toBeNull();
    expect(fullNameTooltips(view.container, CLIPPED.title)).toHaveLength(0);
  });
});
