// @vitest-environment happy-dom
// The Picture and sound menu: what the viewer steps and picks plays and is saved, within the
// contract's limits; Reset goes back to the stream's own; a failed save says so and Retry saves
// it; while a receiver plays, the menu says it plays the stream as sent and offers no choices.
import { defined } from "@mrstreamer/core/defined";
import { selectProfileOwner } from "../../src/renderer/src/lib/ipc.ts";
import { ipc } from "./support.ts";
import { QueryClient } from "@tanstack/react-query";
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DEFAULT_PLAYBACK_ADJUSTMENTS,
  defaultPreferences,
  type PlaybackAdjustments,
  type Preferences,
} from "@mrstreamer/contracts/preferences";
import { PictureSoundMenu } from "../../src/renderer/src/features/watch/PictureSound.tsx";
import { acceptPreferences, syncPreferences } from "../../src/renderer/src/lib/preferences.ts";
import {
  attachSound,
  effectiveSoundDelayMs,
  flushSound,
  setSound,
} from "../../src/renderer/src/player/sound.ts";
import {
  hydratePlaybackAdjustments,
  type SoundAdvanceSupport,
} from "../../src/renderer/src/player/adjustments.ts";
import { queryView } from "./mount.ts";

const local = {
  offers: [],
  airplayRoutes: false,
  receivers: [],
  scanning: false,
  output: { kind: "local" as const },
};

let cleanup = () => {};

beforeEach(() => ipc.reset());

afterEach(() => {
  cleanup();
  ipc.emit("output.changed", local);
});

/** Opens the menu over `saved` adjustments; saves answer with what they ask for. */
async function menu(
  saved: PlaybackAdjustments,
  options?: { soundAdvanceMs?: number; soundAdvance?: SoundAdvanceSupport },
) {
  let current: Preferences = {
    ...defaultPreferences,
    playbackAdjustments: saved,
    ...defined({ soundAdvanceMs: options?.soundAdvanceMs }),
  };

  ipc.answer("preferences.update", (change) => {
    const next: Preferences = { ...current, ...change };

    if (change.soundAdvanceMs === 0) delete next.soundAdvanceMs;
    current = next;

    return ipc.snapshot(current);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const stop = syncPreferences(client, hydratePlaybackAdjustments);
  acceptPreferences(client, ipc.snapshot(current));
  const mounted = queryView(client);
  await mounted.render(
    createElement(PictureSoundMenu, {
      open: true,
      onOpenChange: () => {},
      ...defined({ soundAdvance: options?.soundAdvance }),
    }),
  );
  cleanup = () => {
    stop();
    mounted.unmount();
  };

  return client;
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;

const named = (label: string) =>
  dialog().querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

const radio = (group: string, label: string) =>
  dialog().querySelector<HTMLButtonElement>(
    `[role="radiogroup"][aria-label="${group}"] [aria-label="${label}"]`,
  )!;

const button = (text: string) =>
  [...dialog().querySelectorAll("button")].find((each) => each.textContent === text)!;

const press = (element: HTMLElement) => act(async () => element.click());

const saves = () => ipc.argsOf("preferences.update").map((each) => each.playbackAdjustments);

it("plays and saves what is stepped and picked, up to the limits, and resets", async () => {
  await menu({ ...DEFAULT_PLAYBACK_ADJUSTMENTS, soundDelayMs: 1950, zoom: 275 });
  expect(dialog().getAttribute("aria-label")).toBe("Picture and sound");
  expect(dialog().textContent).toContain("1,950 ms");
  expect(dialog().textContent).toContain("Up to 1 second earlier or 2 seconds later.");

  await press(named("Sound later"));
  await press(named("Zoom In"));
  expect(dialog().textContent).toContain("2,000 ms");
  expect(named("Sound later").getAttribute("aria-disabled")).toBe("true");
  expect(named("Zoom In").getAttribute("aria-disabled")).toBe("true");

  await press(radio("Leveling", "On"));

  await press(radio("Crop", "4:3"));
  expect(radio("Crop", "4:3").getAttribute("aria-checked")).toBe("true");
  expect(radio("Aspect", "Automatic").getAttribute("aria-checked")).toBe("true");
  expect(saves().at(-1)).toEqual({
    soundDelayMs: 2000,
    leveling: true,
    aspect: "source",
    crop: "4:3",
    zoom: 300,
  });

  await press(button("Reset"));
  expect(saves().at(-1)).toEqual(DEFAULT_PLAYBACK_ADJUSTMENTS);
  expect(button("Reset").getAttribute("aria-disabled")).toBe("true");
  expect(named("Sound sooner").getAttribute("aria-disabled")).toBe("false");
  expect(named("Zoom Out").getAttribute("aria-disabled")).toBe("true");

  // Stepping below 0 advances sound in 50 ms steps down to -1,000 ms, saved beside playbackAdjustments.
  await press(named("Sound sooner"));
  expect(dialog().textContent).toContain("-50 ms");
  expect(ipc.argsOf("preferences.update").at(-1)).toEqual({
    playbackAdjustments: DEFAULT_PLAYBACK_ADJUSTMENTS,
    soundAdvanceMs: 50,
  });
  expect(button("Reset").getAttribute("aria-disabled")).toBe("false");

  for (let i = 0; i < 19; i++) await press(named("Sound sooner"));
  expect(dialog().textContent).toContain("-1,000 ms");
  expect(named("Sound sooner").getAttribute("aria-disabled")).toBe("true");
  expect(ipc.argsOf("preferences.update").at(-1)?.soundAdvanceMs).toBe(1000);

  await press(button("Reset"));
  expect(ipc.argsOf("preferences.update").at(-1)).toEqual({
    playbackAdjustments: DEFAULT_PLAYBACK_ADJUSTMENTS,
    soundAdvanceMs: 0,
  });
  expect(dialog().querySelector('[aria-label="Sound delay"] [aria-live]')?.textContent).toBe(
    "0 ms",
  );
  expect(button("Reset").getAttribute("aria-disabled")).toBe("true");
});

it.each([
  ["hls", "Direct HLS streams can only delay sound."],
  ["recording", "Recordings still in progress can only delay sound."],
  ["stream", "This stream can only delay sound."],
] as const)(
  "shows effective 0 ms and preserves saved advance on %s delay-only playback",
  async (reason, expectedNote) => {
    await menu(DEFAULT_PLAYBACK_ADJUSTMENTS, {
      soundAdvanceMs: 500,
      soundAdvance: { supported: false, reason },
    });

    expect(dialog().textContent).toContain("0 ms");
    expect(dialog().textContent).toContain(expectedNote);
    expect(dialog().textContent).toContain("Playing at 0 ms here; 500 ms earlier stays saved.");
    expect(named("Sound sooner").getAttribute("aria-disabled")).toBe("true");
    expect(named("Sound later").getAttribute("aria-disabled")).toBe("false");
    expect(button("Reset").getAttribute("aria-disabled")).toBe("false");

    // Unrelated edits keep the saved earlier-sound setting intact.
    await press(named("Zoom In"));
    expect(ipc.argsOf("preferences.update").at(-1)).toEqual({
      playbackAdjustments: { ...DEFAULT_PLAYBACK_ADJUSTMENTS, zoom: 125 },
    });
    expect(dialog().textContent).toContain("Playing at 0 ms here; 500 ms earlier stays saved.");

    // Stepping later sets a positive delay and clears soundAdvanceMs.
    await press(named("Sound later"));
    expect(dialog().textContent).toContain("50 ms");
    expect(ipc.argsOf("preferences.update").at(-1)).toEqual({
      playbackAdjustments: { ...DEFAULT_PLAYBACK_ADJUSTMENTS, soundDelayMs: 50, zoom: 125 },
      soundAdvanceMs: 0,
    });
  },
);

it("computes effective DelayNode timing across packet advance, speed and unsupported transitions", async () => {
  expect(
    effectiveSoundDelayMs({ soundDelayMs: 0, soundAdvanceMs: 500, leveling: false }, 0, 1),
  ).toBe(0);
  expect(
    effectiveSoundDelayMs({ soundDelayMs: 0, soundAdvanceMs: 500, leveling: false }, 1000, 1),
  ).toBe(500);
  expect(
    effectiveSoundDelayMs({ soundDelayMs: 0, soundAdvanceMs: 500, leveling: false }, 1000, 1.5),
  ).toBeCloseTo(166.67, 1);
  expect(
    effectiveSoundDelayMs({ soundDelayMs: 0, soundAdvanceMs: 1000, leveling: false }, 2000, 2),
  ).toBe(0);
  expect(
    effectiveSoundDelayMs({ soundDelayMs: 0, soundAdvanceMs: 500, leveling: false }, 1000, 0.5),
  ).toBe(1500);

  // Delay-only element with saved advance must not open Web Audio before any routed adjustment.
  const createdContexts = vi.fn();
  vi.stubGlobal(
    "AudioContext",
    class {
      constructor() {
        createdContexts();
      }
    },
  );
  const unrouted = document.createElement("video");

  try {
    await setSound({ soundDelayMs: 0, soundAdvanceMs: 500, leveling: false });
    const detachUnsupported = attachSound(unrouted, { packetAdvanceMs: 0 });
    await act(async () => {});
    expect(createdContexts).not.toHaveBeenCalled();
    detachUnsupported();
  } finally {
    await setSound({ soundDelayMs: 0, soundAdvanceMs: 0, leveling: false });
    vi.unstubAllGlobals();
  }
});

it("says a choice wasn't saved, plays the saved one and saves it on Retry", async () => {
  await menu(DEFAULT_PLAYBACK_ADJUSTMENTS);
  const refused = ipc.hold("preferences.update");
  await press(named("Zoom In"));
  await act(async () => refused.reject({ kind: "unexpected", detail: "disk full" }));
  expect(saves()).toEqual([{ ...DEFAULT_PLAYBACK_ADJUSTMENTS, zoom: 125 }]);
  expect(dialog().querySelector('[role="alert"]')?.textContent).toMatch(
    /Couldn't save\. Nothing changed\..*disk full/,
  );
  expect(dialog().textContent).toContain("100%");

  await press(button("Retry"));
  expect(saves().at(-1)).toEqual({ ...DEFAULT_PLAYBACK_ADJUSTMENTS, zoom: 125 });
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  expect(dialog().textContent).toContain("125%");
});

it("offers no choices while a receiver plays the stream as sent", async () => {
  await menu(DEFAULT_PLAYBACK_ADJUSTMENTS);
  const receiver = { id: "tv", kind: "cast" as const, name: "Living Room TV" };
  await act(async () =>
    ipc.emit("output.changed", {
      ...local,
      offers: ["cast" as const],
      receivers: [receiver],
      output: { kind: "receiver", receiver, volume: null, media: null, failure: null },
    }),
  );
  expect(dialog().textContent).toBe(
    "Living Room TV plays the stream as sentPicture and sound settings apply on this computer only.",
  );
  expect(dialog().querySelector("button")).toBeNull();
});

it("does not retry a failed choice into another viewing profile", async () => {
  await menu(DEFAULT_PLAYBACK_ADJUSTMENTS);
  const refused = ipc.hold("preferences.update");
  await press(named("Zoom In"));
  await act(async () => refused.reject({ kind: "unexpected", detail: "disk full" }));
  expect(button("Retry")).toBeDefined();
  await act(async () => {
    selectProfileOwner({ id: "other", revision: 2 });
    hydratePlaybackAdjustments({
      ...defaultPreferences,
      playbackAdjustments: { ...DEFAULT_PLAYBACK_ADJUSTMENTS, zoom: 200 },
    });
  });
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  expect(dialog().textContent).toContain("200%");
  selectProfileOwner(null);
});

it("accepts a failed write that readback confirms landed", async () => {
  await menu(DEFAULT_PLAYBACK_ADJUSTMENTS);
  ipc.answer("preferences.get", () =>
    ipc.snapshot({
      ...defaultPreferences,
      playbackAdjustments: { ...DEFAULT_PLAYBACK_ADJUSTMENTS, zoom: 125 },
    }),
  );
  const refused = ipc.hold("preferences.update");
  await press(named("Zoom In"));
  await act(async () => refused.reject({ kind: "unexpected", detail: "reply failed" }));
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  expect(dialog().textContent).toContain("125%");
});

it("keeps focus at a step limit and moves vertically by row", async () => {
  await menu({ ...DEFAULT_PLAYBACK_ADJUSTMENTS, zoom: 275 });
  const plus = named("Zoom In");
  plus.focus();
  await press(plus);
  expect(plus.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(plus);
  expect(plus.closest('[role="group"]')?.getAttribute("tabindex")).toBe("-1");
  const sooner = named("Sound sooner");
  sooner.focus();
  await act(async () =>
    sooner.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
  );
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Off");
});

it("keeps the playing choice when a save and its readback fail without a cache", async () => {
  const client = await menu({ ...DEFAULT_PLAYBACK_ADJUSTMENTS, zoom: 200 });
  client.clear();
  const read = ipc.hold("preferences.get");
  const write = ipc.hold("preferences.update");
  await press(named("Zoom In"));
  await act(async () => {
    write.reject({ kind: "unexpected", detail: "disk full" });
    await Promise.resolve();
    read.reject({ kind: "unexpected", detail: "read failed" });
  });
  expect(dialog().textContent).toContain("200%");
  expect(dialog().querySelector('[role="alert"]')).not.toBeNull();
});

it("hydrates the new profile while an old profile save is pending", async () => {
  await menu(DEFAULT_PLAYBACK_ADJUSTMENTS);
  const write = ipc.hold("preferences.update");
  await press(named("Zoom In"));
  await act(async () => {
    selectProfileOwner({ id: "other", revision: 3 });
    hydratePlaybackAdjustments({
      ...defaultPreferences,
      playbackAdjustments: { ...DEFAULT_PLAYBACK_ADJUSTMENTS, zoom: 200 },
    });
    write.reject({ kind: "unexpected", detail: "old reply" });
  });
  expect(dialog().textContent).toContain("200%");
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  selectProfileOwner(null);
});

const resumeAudio = vi.fn<() => Promise<void>>();
const delayTargets: number[] = [];

/** Browser audio boundary: only resume completion is controlled, never the sound module. */
function soundDevice(packetAdvanceMs = 0) {
  const resume = resumeAudio.mockReset().mockResolvedValue();
  delayTargets.length = 0;

  const node = () => ({
    connect: () => {},
    disconnect: () => {},
    delayTime: {
      value: 0,
      setTargetAtTime: (seconds: number) => delayTargets.push(Math.round(seconds * 1000)),
    },
  });

  vi.stubGlobal(
    "AudioContext",
    class {
      state = "suspended";
      currentTime = 0;
      destination = { channelCount: 2, maxChannelCount: 2 };
      resume = resume;
      createGain = node;
      createDelay = node;
      createMediaElementSource = node;
    },
  );
  const element = document.createElement("video");
  const detach = attachSound(element, { packetAdvanceMs });
  const previousCleanup = cleanup;
  cleanup = () => {
    detach();
    previousCleanup();
    vi.unstubAllGlobals();
  };

  return { resume, element, detach };
}

it("ignores a rollback resume failure after another profile hydrates", async () => {
  await menu({ ...DEFAULT_PLAYBACK_ADJUSTMENTS, soundDelayMs: 50 });
  const { resume } = soundDevice();
  await act(async () => {});
  const write = ipc.hold("preferences.update");
  await press(named("Zoom In"));
  const rollback = Promise.withResolvers<void>();
  resume.mockReturnValueOnce(rollback.promise);
  await act(async () => write.reject({ kind: "unexpected", detail: "disk full" }));
  await act(async () => {
    selectProfileOwner({ id: "other", revision: 4 });
    hydratePlaybackAdjustments({
      ...defaultPreferences,
      playbackAdjustments: { ...DEFAULT_PLAYBACK_ADJUSTMENTS, zoom: 200 },
    });
    rollback.reject(new Error("old rollback failed"));
  });
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  expect(dialog().textContent).toContain("200%");
  expect(saves()).toHaveLength(1);
  selectProfileOwner(null);
});

it("ignores a rollback failure superseded by a newer choice", async () => {
  await menu({ ...DEFAULT_PLAYBACK_ADJUSTMENTS, soundDelayMs: 50 });
  const { resume } = soundDevice();
  await act(async () => {});
  const write = ipc.hold("preferences.update");
  await press(named("Zoom In"));
  const rollback = Promise.withResolvers<void>();
  resume.mockReturnValueOnce(rollback.promise);
  await act(async () => write.reject({ kind: "unexpected", detail: "disk full" }));
  await press(named("Zoom In"));
  await act(async () => rollback.reject(new Error("old rollback failed")));
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  expect(dialog().textContent).toContain("125%");
});

it("clears a lifecycle sound failure when playback resumes successfully", async () => {
  await menu({ ...DEFAULT_PLAYBACK_ADJUSTMENTS, soundDelayMs: 50 });
  const { resume, element } = soundDevice();
  await act(async () => {});
  resume.mockRejectedValueOnce(new Error("device asleep"));
  await act(async () => element.dispatchEvent(new Event("playing")));
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("device asleep");
  await act(async () => element.dispatchEvent(new Event("playing")));
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
});

it.each(["detached", "track-switch"])(
  "ignores a %s source's late lifecycle failure",
  async (change) => {
    await menu({ ...DEFAULT_PLAYBACK_ADJUSTMENTS, soundDelayMs: 50 });
    const { resume, element, detach } = soundDevice();
    await act(async () => {});
    const waking = Promise.withResolvers<void>();
    resume.mockReturnValueOnce(waking.promise);
    await act(async () => element.dispatchEvent(new Event("playing")));

    if (change === "detached") detach();
    else flushSound(element);
    await act(async () => waking.reject(new Error("obsolete source")));
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
  },
);

it("ignores a lifecycle completion after the profile switches, before hydration", async () => {
  await menu({ ...DEFAULT_PLAYBACK_ADJUSTMENTS, soundDelayMs: 50 });
  const { resume, element } = soundDevice();
  await act(async () => {});
  const waking = Promise.withResolvers<void>();
  resume.mockReturnValueOnce(waking.promise);
  await act(async () => element.dispatchEvent(new Event("playing")));
  selectProfileOwner({ id: "other", revision: 5 });
  await act(async () => waking.reject(new Error("old profile sound")));
  expect(dialog().querySelector('[role="alert"]')).toBeNull();
  selectProfileOwner(null);
});

it.each(["rollback", "playback", "hydration"])(
  "keeps a failed save retryable after %s sound recovers",
  async (failure) => {
    const saved = { ...DEFAULT_PLAYBACK_ADJUSTMENTS, soundDelayMs: 50 };
    const client = await menu(saved);
    const { resume, element } = soundDevice();
    await act(async () => {});
    const write = ipc.hold("preferences.update");
    await press(named("Zoom In"));

    if (failure === "rollback") resume.mockRejectedValueOnce(new Error("device asleep"));
    await act(async () => write.reject({ kind: "unexpected", detail: "disk full" }));

    if (failure === "playback") resume.mockRejectedValueOnce(new Error("device asleep"));

    if (failure === "hydration") {
      resume.mockRejectedValueOnce(new Error("device asleep"));
      await act(async () =>
        acceptPreferences(
          client,
          ipc.snapshot({ ...defaultPreferences, volume: 0.4, playbackAdjustments: saved }),
        ),
      );
    }

    await act(async () => element.dispatchEvent(new Event("playing")));
    await act(async () => element.dispatchEvent(new Event("playing")));
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("disk full");
    await press(button("Retry"));
    expect(saves().at(-1)?.zoom).toBe(125);
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
  },
);

it("trims DelayNode on ratechange and drops to 0 ms when switching to an unsupported stream", async () => {
  await menu(DEFAULT_PLAYBACK_ADJUSTMENTS, { soundAdvanceMs: 500 });
  const { element, detach } = soundDevice(1000);
  await act(async () => {});
  expect(delayTargets.at(-1)).toBe(500);

  element.playbackRate = 2;
  element.dispatchEvent(new Event("ratechange"));
  expect(delayTargets.at(-1)).toBe(0);

  detach();
  const detachHls = attachSound(element, { packetAdvanceMs: 0 });
  await act(async () => {});
  expect(delayTargets.at(-1)).toBe(0);
  detachHls();
});

it("routes an unrouted shifted element on ratechange when slowing down requires DelayNode trimming", async () => {
  await menu(DEFAULT_PLAYBACK_ADJUSTMENTS, { soundAdvanceMs: 1000 });
  const { element } = soundDevice(1000);
  await act(async () => {});
  expect(delayTargets).toHaveLength(0);

  element.playbackRate = 0.5;
  await act(async () => {
    element.dispatchEvent(new Event("ratechange"));
  });
  expect(delayTargets.at(-1)).toBe(1000);
});

it("compensates full packet advance when marked unsupported and scopes setters to each attachment", async () => {
  await menu(DEFAULT_PLAYBACK_ADJUSTMENTS, { soundAdvanceMs: 1000 });
  const { element, detach: first } = soundDevice(1000);
  await act(async () => {});
  expect(delayTargets).toHaveLength(0);

  // Marking the shifted stream unsupported (e.g. entering Multiview before reload settles) holds
  // the full 1000 ms packet advance so zero earlier sound leaks.
  first.setSupported(false);
  await act(async () => {});
  expect(delayTargets.at(-1)).toBe(1000);

  // A newer attachment on the shared element cannot be clobbered by the older attachment's setter.
  const second = attachSound(element, { packetAdvanceMs: 0 });
  await act(async () => {});
  expect(delayTargets.at(-1)).toBe(0);

  first.setPacketAdvance(1000);
  first.setSupported(true);
  await act(async () => {});
  expect(delayTargets.at(-1)).toBe(0);
  second();
});
