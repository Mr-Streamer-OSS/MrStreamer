import { defined } from "@mrstreamer/core/defined";
import { createRoot, window } from "./dom.ts";
import { nativePlayer } from "./native-player.ts";
import * as React from "react";
import type { DownloadList } from "@mrstreamer/contracts/downloads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Tv, TvLink, Volume } from "../src/cast.ts";
import type { Playing } from "../src/playback.ts";
import { store } from "../src/store.ts";
import { keychain } from "./keychain.ts";

// Dragging Watch's playback scrubber and TV volume slider from their knobs (including the 7 pt
// overhang at 0% and 100%): models iOS UIKit hit-testing (track bounds + hitSlop, pointerEvents)
// and computes locationX relative to whichever view received the touch.

type TouchEvent = { nativeEvent: { locationX: number } };

type GestureState = { dx: number; dy: number; vx: number; vy: number };

type BoxStyle = { readonly left?: number; readonly width?: number | string };

type StyleInput = BoxStyle | false | null | undefined | readonly StyleInput[];

type HitSlop = number | { readonly left?: number; readonly right?: number };

interface ResponderHandlers {
  onResponderGrant?: (event: TouchEvent, state: GestureState) => void;
  onResponderMove?: (event: TouchEvent, state: GestureState) => void;
  onResponderRelease?: (event: TouchEvent, state: GestureState) => void;
  onResponderTerminate?: (event: TouchEvent, state: GestureState) => void;
}

interface ViewMeta {
  pointerEvents: "auto" | "none" | "box-none" | "box-only";
  hitSlop: { readonly left: number; readonly right: number };
  left?: number;
  width?: number;
  onLayout?: (event: { nativeEvent: { layout: { width: number; height: number } } }) => void;
  handlers: ResponderHandlers;
}

interface DomNode {
  readonly children: Iterable<DomNode>;
  readonly textContent: string | null;
  click(): void;
  getAttribute(name: string): string | null;
}

const metaByElement = new WeakMap<object, ViewMeta>();

const slopOf = (slop: HitSlop | undefined) =>
  slop === undefined
    ? { left: 0, right: 0 }
    : Number.isFinite(slop)
      ? { left: Number(slop), right: Number(slop) }
      : {
          left: (slop as { readonly left?: number }).left ?? 0,
          right: (slop as { readonly right?: number }).right ?? 0,
        };

const boxOf = (style: StyleInput): { left?: number; width?: number } => {
  const result: { left?: number; width?: number } = {};

  const visit = (value: StyleInput) => {
    if (!value) return;

    if (Array.isArray(value)) {
      for (const each of value) visit(each);

      return;
    }

    const box = value as BoxStyle;

    if (box.left !== undefined) result.left = box.left;

    if (box.width !== undefined && Number.isFinite(box.width)) result.width = Number(box.width);
  };

  visit(style);

  return result;
};

const port = nativePlayer();

const native = vi.hoisted(() => ({
  volumes: [] as number[],
  tvVolume: null as ReturnType<typeof store<Volume | null>> | null,
}));

const livingRoom: Tv = { id: "tv1", name: "Living Room TV", model: "Sony TV" };

vi.mock("../src/cast.ts", () => ({
  tvAvailable: () => true,
  browseTvs: () => () => undefined,
  onLeftApp: () => () => undefined,
  useTvSearch: () => ({ kind: "searching", tvs: [livingRoom] }),
  connectTv: async (tv: Tv): Promise<TvLink> => {
    const tvVolume = store<Volume | null>({ level: 0.6, muted: false });
    native.tvVolume = tvVolume;

    return {
      tv,
      volume: tvVolume,
      lost: new Promise(() => undefined),
      setVolume: (level: number) => {
        native.volumes.push(level);
        tvVolume.set({ level, muted: false });
      },
      load: async () => ({
        play: () => undefined,
        pause: () => undefined,
        seek: () => undefined,
        stop: async () => undefined,
      }),
      close: async () => undefined,
    };
  },
}));

vi.mock("../src/downloads.ts", () => ({
  useDownloadsSelect: <S>(select: (list: DownloadList) => S) =>
    select({ items: [], series: {}, bytes: 0, free: null, ended: 0 }),
}));

vi.mock("expo-symbols", () => ({ SymbolView: () => null }));

vi.mock("expo-video", () => ({
  VideoView: () => null,
  VideoAirPlayButton: () => null,
  isPictureInPictureSupported: () => false,
  createVideoPlayer: () => port,
}));

vi.mock("react-native", async () => {
  const base = (await import("./react-native.ts")).reactNative;

  const View = (props: {
    children?: React.ReactNode;
    testID?: string;
    accessibilityLabel?: string;
    accessibilityValue?: { min?: number; max?: number; now?: number; text?: string };
    pointerEvents?: "auto" | "none" | "box-none" | "box-only";
    hitSlop?: HitSlop;
    style?: StyleInput;
    onLayout?: ViewMeta["onLayout"];
    onResponderGrant?: ResponderHandlers["onResponderGrant"];
    onResponderMove?: ResponderHandlers["onResponderMove"];
    onResponderRelease?: ResponderHandlers["onResponderRelease"];
    onResponderTerminate?: ResponderHandlers["onResponderTerminate"];
  }) => {
    const box = boxOf(props.style);

    const meta: ViewMeta = {
      pointerEvents: props.pointerEvents ?? "auto",
      hitSlop: slopOf(props.hitSlop),
      ...defined({
        left: box.left,
        width: box.width,
        onLayout: props.onLayout,
      }),
      handlers: defined({
        onResponderGrant: props.onResponderGrant,
        onResponderMove: props.onResponderMove,
        onResponderRelease: props.onResponderRelease,
        onResponderTerminate: props.onResponderTerminate,
      }),
    };

    return React.createElement(
      "div",
      {
        "data-testid": props.testID,
        "aria-label": props.accessibilityLabel,
        "aria-valuenow": props.accessibilityValue?.now,
        "aria-valuetext": props.accessibilityValue?.text,
        ref: (node: HTMLDivElement | null) => {
          if (node) metaByElement.set(node, meta);
        },
      },
      props.children,
    );
  };

  return {
    ...base,
    View,
    Text: ({ children, testID }: { children?: React.ReactNode; testID?: string }) =>
      React.createElement("span", { "data-testid": testID }, children),
    PanResponder: {
      create: (config: {
        onPanResponderGrant?: (event: TouchEvent, state: GestureState) => void;
        onPanResponderMove?: (event: TouchEvent, state: GestureState) => void;
        onPanResponderRelease?: (event: TouchEvent, state: GestureState) => void;
        onPanResponderTerminate?: (event: TouchEvent, state: GestureState) => void;
      }) => ({
        panHandlers: {
          onResponderGrant: config.onPanResponderGrant,
          onResponderMove: config.onPanResponderMove,
          onResponderRelease: config.onPanResponderRelease,
          onResponderTerminate: config.onPanResponderTerminate,
        },
      }),
    },
  };
});

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock("expo-screen-orientation", () => ({
  OrientationLock: { LANDSCAPE: 1 },
  lockAsync: async () => undefined,
  unlockAsync: async () => undefined,
}));

vi.mock("expo-router", () => ({
  router: { push: () => undefined },
  useRootNavigationState: () => ({ index: 0, routes: [] }),
  usePathname: () => "/films",
}));

vi.mock("../src/glass.tsx", async () => {
  const { createElement } = await import("react");

  type Props = { testID?: string; label: string; onPress: () => void };

  return {
    Glass: ({ children }: { children: React.ReactNode }) => createElement("div", null, children),
    IconButton: ({ testID, label, onPress }: Props) =>
      createElement("button", { "data-testid": testID, "aria-label": label, onClick: onPress }),
  };
});

vi.mock("../src/ui.tsx", () => ({ colors: { text: "#FFFFFF", dim: "#A1A1A6" } }));

vi.mock("expo-file-system", () => import("./native-files.ts"));

vi.mock("expo-secure-store", () => keychain(() => new Map()));

vi.mock("../src/account.ts", () => ({
  useCatalogue: () => ({ kind: "loading" }),
  currentCatalogue: () => ({ kind: "loading" }),
  useRoster: () => ({ kind: "ready", members: [] }),
  members: () => [],
}));

const { play, playOnTv, stop } = await import("../src/playback.ts");
const { WatchLayer } = await import("../src/watch.tsx");
const { act } = React;

const movie: Playing = {
  id: "m1",
  subscriptionId: "a",
  title: "Harbour Lights",
  place: "2026",
  live: false,
  next: false,
  versions: false,
};

let container = window.document.createElement("div");
let unmount = () => {};

const find = (testID: string) =>
  container.querySelector(`[data-testid="${testID}"]`) as DomNode | null;

/**
 * UIKit hit-test within a horizontal track: checks the track frame expanded by `hitSlop`, then
 * (unless `box-only`) checks topmost touchable children so `locationX` is measured from whichever
 * view actually received the touch.
 */
function hitTestTrack(track: DomNode, width: number, x: number): DomNode | null {
  const trackMeta = metaByElement.get(track);

  if (!trackMeta) return null;
  const inTrack = x >= -trackMeta.hitSlop.left && x <= width + trackMeta.hitSlop.right;

  if (trackMeta.pointerEvents === "box-only") return inTrack ? track : null;

  for (const child of [...track.children].reverse()) {
    const meta = metaByElement.get(child);

    if (!meta || meta.pointerEvents === "none") continue;

    if (
      meta.left !== undefined &&
      meta.width !== undefined &&
      x >= meta.left &&
      x <= meta.left + meta.width
    ) {
      return child;
    }
  }

  return inTrack ? track : null;
}

function dragTrack(testID: string, width: number) {
  const track = find(testID)!;
  expect(track).not.toBeNull();
  act(() => {
    metaByElement.get(track)?.onLayout?.({ nativeEvent: { layout: { width, height: 32 } } });
  });

  let target: DomNode | null = null;
  let startX = 0;

  const locationIn = (x: number) => {
    if (!target || target === track) return x;

    return x - (metaByElement.get(target)?.left ?? 0);
  };

  return {
    grant(x: number) {
      target = hitTestTrack(track, width, x);

      if (!target) return;
      startX = x;
      act(() => {
        metaByElement
          .get(track)
          ?.handlers.onResponderGrant?.(
            { nativeEvent: { locationX: locationIn(x) } },
            { dx: 0, dy: 0, vx: 0, vy: 0 },
          );
      });
    },
    move(x: number) {
      if (!target) return;
      act(() => {
        metaByElement
          .get(track)
          ?.handlers.onResponderMove?.(
            { nativeEvent: { locationX: locationIn(x) } },
            { dx: x - startX, dy: 0, vx: 0, vy: 0 },
          );
      });
    },
    release(x: number) {
      if (!target) return;
      act(() => {
        metaByElement
          .get(track)
          ?.handlers.onResponderRelease?.(
            { nativeEvent: { locationX: locationIn(x) } },
            { dx: x - startX, dy: 0, vx: 0, vy: 0 },
          );
      });
      target = null;
    },
  };
}

beforeEach(async () => {
  await stop();
  native.volumes = [];
  port.duration = 600;
  port.currentTime = 300;
  container = window.document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(React.createElement(WatchLayer)));
  unmount = () => act(() => root.unmount());
  await act(() =>
    play(
      movie,
      {
        kind: "file",
        originalLanguage: null,
        open: async () => ({ url: "file:fixture", container: "mp4" }),
      },
      { watch: true, login: [] },
    ),
  );
  act(() => {
    port.ready();
    port.state(true);
  });
});

afterEach(() => unmount());

describe("Watch scrubber and TV volume knob gestures", () => {
  it("keeps the playhead under the finger when touching and dragging the scrubber knob", () => {
    const scrub = dragTrack("watch-scrubber", 300);
    // At 300s of 600s on a 300 pt track, the 14 pt knob sits at left=143..157.
    scrub.grant(150);
    expect(find("watch-time")?.textContent).toBe("5:00");

    scrub.move(165);
    expect(find("watch-time")?.textContent).toBe("5:30");

    scrub.move(180);
    expect(find("watch-time")?.textContent).toBe("6:00");

    scrub.release(180);
    expect(port.currentTime).toBe(360);
  });

  it("drags the scrubber from the overhanging outer half of the knob at 0% and 100%", () => {
    const scrub = dragTrack("watch-scrubber", 300);

    // At 0%, the 14 pt knob hangs 7 pt past the left edge (-7..7).
    act(() => {
      port.currentTime = 0;
      port.state(true);
    });
    expect(find("watch-time")?.textContent).toBe("0:00");
    scrub.grant(-4);
    scrub.move(150);
    expect(find("watch-time")?.textContent).toBe("5:00");
    scrub.release(150);
    expect(port.currentTime).toBe(300);

    // At 100%, the 14 pt knob hangs 7 pt past the right edge (293..307).
    act(() => {
      port.currentTime = 600;
      port.state(true);
    });
    expect(find("watch-time")?.textContent).toBe("10:00");
    scrub.grant(304);
    scrub.move(150);
    expect(find("watch-time")?.textContent).toBe("5:00");
    scrub.release(150);
    expect(port.currentTime).toBe(300);
  });

  it("keeps TV volume under the finger when touching and dragging the TV volume knob", async () => {
    await act(async () => {
      await playOnTv(livingRoom);
    });
    act(() => find("watch-tv")?.click());

    const volume = dragTrack("watch-tv-volume", 200);
    // At 60% on a 200 pt track, the 14 pt knob sits at left=113..127.
    volume.grant(120);
    expect(find("watch-tv-volume")?.getAttribute("aria-valuenow")).toBe("60");

    volume.move(140);
    expect(find("watch-tv-volume")?.getAttribute("aria-valuenow")).toBe("70");

    volume.move(150);
    expect(find("watch-tv-volume")?.getAttribute("aria-valuenow")).toBe("75");

    volume.release(150);
    expect(native.volumes).toEqual([0.75]);
  });

  it("drags TV volume from the overhanging outer half of the knob at 0% and 100%", async () => {
    await act(async () => {
      await playOnTv(livingRoom);
    });
    act(() => find("watch-tv")?.click());

    const volume = dragTrack("watch-tv-volume", 200);

    // At 0%, the 14 pt knob hangs 7 pt past the left edge (-7..7).
    act(() => native.tvVolume?.set({ level: 0, muted: false }));
    volume.grant(-4);
    volume.move(100);
    expect(find("watch-tv-volume")?.getAttribute("aria-valuenow")).toBe("50");
    volume.release(100);
    expect(native.volumes).toEqual([0.5]);

    // At 100%, the 14 pt knob hangs 7 pt past the right edge (193..207).
    act(() => native.tvVolume?.set({ level: 1, muted: false }));
    volume.grant(204);
    volume.move(100);
    expect(find("watch-tv-volume")?.getAttribute("aria-valuenow")).toBe("50");
    volume.release(100);
    expect(native.volumes).toEqual([0.5, 0.5]);
  });
});
