// @vitest-environment happy-dom
import { ipc, SUBSCRIPTION } from "./support.ts";
import { browseChannels, browseResult } from "./browse-support.ts";
import { QueryClient } from "@tanstack/react-query";
import { act, createElement, type ReactNode } from "react";
import { queryView } from "./mount.ts";
import { afterEach, expect, it, vi } from "vitest";
import type { LiveChannel } from "@mrstreamer/contracts/library";
import {
  closeWatch,
  openWatch,
  useUi,
  type ChannelList,
} from "../../src/renderer/src/app/ui-store.ts";
import { NumberEntry, numberEntry } from "../../src/renderer/src/features/watch/NumberEntry.tsx";
import { GuidePage } from "../../src/renderer/src/features/live/GuidePage.tsx";
import { WatchScreen } from "../../src/renderer/src/features/watch/WatchScreen.tsx";
import { queries } from "../../src/renderer/src/lib/queries.ts";
import { player } from "../../src/renderer/src/player/player.ts";

let cleanup = () => {};

afterEach(() => {
  cleanup();
  cleanup = () => {};

  numberEntry.cancel();
  closeWatch();
  player.reset();
  vi.useRealTimers();
});

const numbered = (number: number | null, id = `n${number}`): LiveChannel => ({
  subscriptionId: SUBSCRIPTION,
  id,
  name: id,
  title: id,
  number,
  tags: [],
  logoUrl: null,
  categoryIds: [],
  catchupDays: null,
  variants: [{ id, name: id, tags: [], quality: null }],
});

/** Channels numbered from 1 to `count`. */
const upTo = (count: number) => Array.from({ length: count }, (_, index) => numbered(index + 1));

const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

/** Presses keys in Watch a tenth of a second apart, or held down. */
async function press(keys: readonly string[], { repeat = false } = {}) {
  for (const key of keys) {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, repeat, cancelable: true }));
    });
    await wait(100);
  }
}

const type = (digits: string) => press([...digits]);

/** The id of the channel on screen. */
const shown = () => player.state().channel?.id;

/** The ids of the channels asked of the provider so far, in order. */
const opened = () => ipc.argsOf("playback.open").map((each) => each.channel.id);

/** The guide, and Watch while it is open, as the app has them. */
function Views() {
  const watching = useUi((state) => state.watching);

  return createElement(
    "div",
    null,
    createElement(GuidePage, { active: !watching }),
    watching && createElement(WatchScreen),
  );
}

/** Mounts Watch over `channels`, with channel 7 playing; `list` puts another list in place. */
async function watching(channels: readonly LiveChannel[], view: () => ReactNode = WatchScreen) {
  ipc.reset();
  useUi.setState({ view: "live", list: { kind: "all" }, channelsOpen: false });
  useUi.setState({ settings: null, searchOpen: false, details: null, playingTitle: false });
  ipc.answer("library.browse", () => browseResult(channels));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await client.fetchQuery(queries.preferences());
  await client.fetchQuery(browseChannels(null));
  const mounted = queryView(client);
  cleanup = mounted.unmount;
  vi.useFakeTimers();
  await act(async () => {
    openWatch();
    player.play(numbered(7));
  });
  await mounted.render(createElement(view));
  await wait(100);

  return {
    /** What the entry shows. */
    entry: () =>
      [...mounted.container.querySelectorAll("div")].find((each) =>
        /^\d+(No channel|n\d+)$/.test(each.textContent),
      )?.textContent,
    list: (next: readonly LiveChannel[]) =>
      act(async () => {
        client.setQueryData(browseChannels(null).queryKey, browseResult(next));
        await vi.advanceTimersByTimeAsync(0);
      }),
  };
}

it("tunes at once with as many digits as the longest number, and waits with fewer", async () => {
  await watching([...upTo(500), numbered(null)]);
  await type("0100");
  expect(shown()).toBe("n100");
  await wait(500);

  // No number goes on from 99, but it may be the start of one no channel has, as 999. Zeros in
  // front count for nothing.
  for (const [digits, id] of [
    ["99", "n99"],
    ["052", "n52"],
  ] as const) {
    const before = shown();
    await type(digits);
    await wait(1050);
    expect(shown()).toBe(before);
    await wait(50);
    expect(shown()).toBe(id);
  }
});

it("waits after 0, which any digit can follow", async () => {
  await watching([numbered(0), ...upTo(9)]);
  await type("0");
  expect(shown()).toBe("n7");
  await type("5");
  expect(opened()).toEqual(["n7", "n5"]);
});

it("says for the whole wait that a number has no channel, and opens nothing", async () => {
  const { entry } = await watching(upTo(500));
  await type("999");
  await wait(1050);
  expect(entry()).toBe("999No channel");
  await wait(50);
  expect(entry()).toBeUndefined();
  expect(shown()).toBe("n7");
  expect(opened()).toEqual(["n7"]);
});

it("is done with a number that tuned at once, whatever is typed right after it", async () => {
  const { entry } = await watching(upTo(500));
  await type("5007");
  await wait(200);
  // Still the same go: each digit in it has the keys wait again.
  await type("12");
  expect(entry()).toBeUndefined();
  await wait(1200);
  expect(opened()).toEqual(["n7", "n500"]);
  expect(player.state().previous?.id).toBe("n7");

  await type("205");
  await wait(400);
  await type("207");
  expect(opened()).toEqual(["n7", "n500", "n205", "n207"]);
  expect(player.state().previous?.id).toBe("n205");
});

it.each(["Enter", "Backspace", "Escape"])(
  "keeps %s with the number that just tuned",
  async (key) => {
    await watching(upTo(500));
    await type("500");
    await press([key]);
    expect(opened()).toEqual(["n7", "n500"]);
    expect(useUi.getState().watching).toBe(true);
    expect(useUi.getState().channelsOpen).toBe(false);

    // Only one: right after it, the key is Watch's own again.
    await press([key]);
    expect({
      left: !useUi.getState().watching,
      back: shown() === "n7",
      list: useUi.getState().channelsOpen,
    }).toEqual({ left: key === "Escape", back: key === "Backspace", list: key === "Enter" });
  },
);

it("starts a new number after another page covered the one that tuned", async () => {
  await watching(upTo(500));
  await type("500");
  await act(async () => useUi.setState({ searchOpen: true }));
  await act(async () => useUi.setState({ searchOpen: false }));
  await type("9");
  await wait(1100);
  expect(opened()).toEqual(["n7", "n500", "n9"]);
});

it("goes on at once when another key follows the number that tuned", async () => {
  await watching(upTo(500));
  await type("500");
  await press(["ArrowLeft", "ArrowUp", "Enter"]);
  expect(shown()).toBe("n499");
  await press(["Escape"]);
  expect(useUi.getState().channelsOpen).toBe(false);

  await type("205");
  await press(["ArrowDown", "9"]);
  await wait(1100);
  expect(shown()).toBe("n9");

  // Shift is part of a digit on some keyboards.
  await type("300");
  await press(["Shift", "7"]);
  await wait(1200);
  expect(shown()).toBe("n300");
});

it("keeps the keys of a number typed in the guide as Watch opens, and gives them back on leaving", async () => {
  await watching(upTo(500), Views);
  await act(async () => closeWatch());
  await type("5007");
  await wait(1200);
  expect(useUi.getState().watching).toBe(true);
  expect(shown()).toBe("n500");

  await type("205");
  await act(async () => closeWatch());
  await press(["Escape"]);
  expect(useUi.getState().view).toBe("home");
});

it("starts a new number in Watch when it opened over an unfinished one in the guide", async () => {
  await watching(upTo(500), Views);
  await act(async () => closeWatch());
  await type("20");
  await act(async () => openWatch());
  await type("5");
  await wait(1100);
  expect(opened()).toEqual(["n7", "n5"]);
});

it("never tunes at once for a key held down", async () => {
  const { list } = await watching([numbered(111), numbered(500)]);
  await type("1");
  await press(Array<string>(60).fill("1"), { repeat: true });
  await wait(1200);
  expect(opened()).toEqual(["n7"]);

  await list([numbered(11_111), numbered(20_000)]);
  await type("1");
  await press(Array<string>(60).fill("1"), { repeat: true });
  await wait(1200);
  expect(opened()).toEqual(["n7", "n11111"]);
});

it("follows a list that changes while a number is typed, and not after it tuned", async () => {
  const { list } = await watching(upTo(500));
  await type("50");
  expect(shown()).toBe("n7");
  await wait(700);
  await list(upTo(99));
  expect(shown()).toBe("n50");
  // It tuned long after its last digit, so the next one is of another number.
  await type("16");
  expect(shown()).toBe("n16");
  await wait(500);

  const twins = [numbered(80, "first"), numbered(80, "second")];
  await list([...upTo(20), ...twins]);
  await type("80");
  await list([...upTo(20), ...twins.toReversed()]);
  await wait(1200);
  expect(opened()).toEqual(["n7", "n50", "n16", "first"]);
});

it.each([
  [
    "a recording from catch-up",
    () =>
      player.playArchive(numbered(7), {
        start: 0,
        stop: Date.now(),
        title: "Earlier",
        description: null,
      }),
  ],
  // As with a film on the TV, which a page beside it doesn't stop.
  ["no channel", () => player.suspend()],
])("waits as before while %s plays", async (_, begin) => {
  await watching(upTo(500));
  await act(async () => begin());
  const { archive } = player.state();
  await type("251");
  expect(player.state()).toMatchObject({ channel: { id: "n7" }, archive });
  await wait(1100);
  expect(shown()).toBe("n251");
});

it.each<ChannelList>([
  {
    kind: "favourites",
    filters: { countries: ["Belgium"], languages: [], subscriptions: [SUBSCRIPTION] },
  },
  {
    kind: "topic",
    topic: "news",
    filters: { countries: [], languages: ["fr"], subscriptions: [] },
  },
])("tunes a global number from $kind and keeps the browsing descriptor", async (list) => {
  ipc.reset();
  useUi.setState({ list, settings: null, searchOpen: false, details: null, playingTitle: false });

  const first: LiveChannel = {
    subscriptionId: "another-source",
    id: "99",
    name: "Elsewhere",
    title: "Elsewhere",
    number: 99,
    tags: [],
    logoUrl: null,
    categoryIds: [],
    catchupDays: null,
    variants: [{ id: "99", name: "Elsewhere", tags: [], quality: null }],
  };

  const duplicate = { ...first, subscriptionId: SUBSCRIPTION };
  ipc.answer("library.browse", (query) => {
    expect(query).toEqual({
      scope: { kind: "all" },
      filters: { browseTopics: [], countries: [], languages: [], subscriptions: [] },
      visibility: "ordinary",
    });

    return browseResult([first, duplicate]);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await client.fetchQuery(queries.preferences());
  const onChannel = vi.fn();
  const mounted = queryView(client);
  cleanup = mounted.unmount;
  await mounted.render(createElement(NumberEntry, { onChannel }));
  await vi.waitFor(() => expect(ipc.argsOf("library.browse")).toHaveLength(1));
  await act(async () => {
    numberEntry.type("9", false);
    numberEntry.type("9", false);
  });
  await act(async () => {
    numberEntry.commit();
  });
  expect(onChannel).toHaveBeenCalledExactlyOnceWith(first);
  expect(useUi.getState().list).toEqual(list);
});
