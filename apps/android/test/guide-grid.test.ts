import { mount, ui } from "./guide-grid-fixture.ts";
import { act, createElement as h } from "react";
import { expect, it, onTestFinished, vi } from "vitest";
import { setLanguage } from "@mrstreamer/core/i18n";
import { guideFixture } from "./guide-fixture.ts";
import { GuideGrid, t } from "../src/guide/grid.tsx";
import { createGuide, localDay } from "../src/guide/guide.ts";

it("reads at most 24 visible channels and two pages, and opens the channel Schedule", async () => {
  ui.schedule.mockImplementation(async (_key, _day, cursor) => ({
    programmes: [],
    cursor: cursor ? "more" : "second",
  }));
  const screen = await mount(h(GuideGrid));

  try {
    await screen.click("Show visible");
    const keys = new Set(ui.schedule.mock.calls.map((c) => c[0]));
    expect(keys.size).toBe(24);
    expect(ui.schedule.mock.calls.filter((c) => c[0] === "source:0")).toHaveLength(2);
    expect(screen.container.textContent).toContain("More in Schedule");
    await screen.click("Schedule for Channel 0");
    expect(ui.push).toHaveBeenLastCalledWith(
      expect.stringContaining("/guide/schedule?source=source&channel=0&day="),
    );
  } finally {
    await screen.close();
  }
});

it("reads its rows only in the foreground, keeping those shown", async () => {
  const now = Date.now();
  ui.schedule.mockClear().mockResolvedValue({
    programmes: [{ start: now - 600_000, stop: now + 600_000, title: "News", detail: "d" }],
    cursor: null,
  });
  ui.setAwake(false);
  const screen = await mount(h(GuideGrid));

  try {
    expect(ui.schedule).not.toHaveBeenCalled();
    await act(async () => ui.setAwake(true));
    expect(ui.schedule).toHaveBeenCalled();
    expect(screen.container.textContent).toContain("News");
    const reads = ui.schedule.mock.calls.length;
    await act(async () => ui.setAwake(false));
    expect(ui.schedule).toHaveBeenCalledTimes(reads);
    expect(screen.container.textContent).toContain("News");
  } finally {
    ui.setAwake(true);
    await screen.close();
  }
});

it.each(["first page", "second page", "failure"] as const)(
  "shows nothing of a row's %s that comes in the background before a render follows it",
  async (settle) => {
    const page = { programmes: [], cursor: "second" };
    const held = Promise.withResolvers<{ programmes: []; cursor: string | null }>();
    ui.schedule
      .mockReset()
      .mockImplementation((_key, _day, cursor) =>
        settle === "second page" && !cursor ? Promise.resolve(page) : held.promise,
      );
    const screen = await mount(h(GuideGrid));

    try {
      const reads = ui.schedule.mock.calls.length;
      expect(reads).toBeGreaterThan(0);
      const before = screen.container.textContent;
      await act(async () => {
        // What a read finds before React hears of it.
        ui.awake = false;

        if (settle === "failure") held.reject(new Error("disk"));
        else held.resolve({ programmes: [], cursor: "second" });

        for (let n = 0; n < 10; n++) await Promise.resolve();
      });
      await act(async () => ui.setAwake(false));
      expect(screen.container.textContent).toBe(before);
      expect(ui.schedule).toHaveBeenCalledTimes(reads);
    } finally {
      ui.setAwake(true);
      await screen.close();
    }
  },
);

it("shows nothing of a read a change to the guide overtook before a render follows it", async () => {
  const held = Promise.withResolvers<{ programmes: []; cursor: null }>();
  ui.schedule.mockReset().mockReturnValue(held.promise);
  const screen = await mount(h(GuideGrid));

  try {
    expect(ui.schedule).toHaveBeenCalled();
    const before = screen.container.textContent;
    await act(async () => {
      ui.revision++;
      // As the guide answers a read whose guide was replaced.
      held.resolve({ programmes: [], cursor: null });
    });
    expect(screen.container.textContent).toBe(before);
  } finally {
    ui.revision = 0;
    await screen.close();
  }
});

it("keeps the local time window when changing day across DST, and Now resets it", async () => {
  setLanguage({ locale: "en-US", formats: "nl-NL" });
  vi.stubEnv("TZ", "Europe/Brussels");
  vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 9, 24, 12).getTime());
  ui.schedule.mockClear().mockResolvedValue({ programmes: [], cursor: null });
  const screen = await mount(h(GuideGrid));

  try {
    expect(screen.container.textContent).not.toContain("13:00");
    await screen.click("Later");
    expect(screen.container.textContent).toContain("13:00");
    expect(screen.container.textContent).toContain("12:30");
    await act(async () => ui.swipe(-80, 5));
    expect(screen.container.textContent).toContain("13:30");
    await act(async () => ui.swipe(-5, 80));
    expect(screen.container.textContent).toContain("13:00");
    await screen.click("Next day");
    const day = ui.schedule.mock.calls.at(-1)?.[1];
    expect(day).toEqual(localDay(Date.now(), 1));
    expect(day.until - day.from).toBe(25 * 3600000);
    expect(screen.container.textContent).toContain("13:00");
    await screen.click("Now");
    expect(ui.schedule.mock.calls.at(-1)?.[1]).toEqual(localDay(Date.now()));
  } finally {
    await screen.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setLanguage({ locale: "en-US", formats: "en-US" });
  }
});

it("translates guide browsing and search copy into Dutch", () => {
  try {
    setLanguage({ locale: "nl-NL", formats: "nl-NL" });

    for (const key of [
      "Guide",
      "Earlier",
      "Programmes",
      "Some channels still loading…",
      "Now",
      "More in Schedule",
      "Nothing in this window",
      "No programme information",
      "Search programmes",
      "Searching.",
      "Some programmes not searched.",
      "Guides",
      "Retry",
    ] as const)
      expect(t(key)).not.toBe(key);
    expect(t("Later")).toBe("Later");
    expect(t("Schedule for {channel}", { channel: "News" })).toBe("Zendschema voor News");
    expect(t('Nothing named "{query}"', { query: "news" })).toBe('Niets met de naam "news"');
  } finally {
    setLanguage({ locale: "en-US", formats: "en-US" });
  }
});

/** Stops the clock at noon: a day's last hour has no room for the programmes these tests list. */
function noon() {
  const at = new Date(2026, 9, 24, 12).getTime();
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);
  onTestFinished(() => clock.mockRestore());

  return at;
}

it("keeps first-page programmes if the second read fails and offers Schedule and Retry", async () => {
  const now = noon();
  ui.schedule.mockImplementation(async (_key, _day, cursor) => {
    if (cursor) throw new Error("disk");

    return {
      programmes: [{ start: now - 60000, stop: now + 3600000, title: "News", detail: "token" }],
      cursor: "second",
    };
  });
  const screen = await mount(h(GuideGrid));

  try {
    expect(screen.container.textContent).toContain("News");
    expect(screen.container.textContent).toContain("Couldn't update schedule");
    expect(screen.container.textContent).toContain("More in Schedule");
    ui.schedule.mockResolvedValue({ programmes: [], cursor: null });
    const calls = ui.schedule.mock.calls.length;
    await screen.click("Retry");
    expect(ui.schedule.mock.calls.length).toBeGreaterThan(calls);
    expect(screen.container.textContent).toContain("News");
    expect(screen.container.textContent).toContain("Couldn't update schedule");
  } finally {
    await screen.close();
  }
});

it("browses programmes through the real guide fixture and passes its revocable detail token", async () => {
  const now = Date.now();
  const { native, control } = guideFixture();

  const owner = createGuide(
    () => native,
    () => now,
    () => undefined,
  );

  control.activations.set("source", {
    lease: "offline",
    generation: { id: "db", fetchedAt: now, until: now + 86400000 },
  });
  await owner.restore(["source"]);
  const channel = { id: "0", key: "source:0", title: "Channel 0" };
  owner.setPart({
    subscriptionId: "source",
    byId: new Map([["0", channel]]),
    guideIds: new Map([["0", ["news.tv"]]]),
  });

  const programme = {
    start: now - 60000,
    stop: now + 3600000,
    title: "Fixture News",
    description: "Details",
  };

  control.query = async () => ({
    kind: "ok",
    value: { guideId: "news.tv", rows: [programme], more: false },
  });
  ui.schedule.mockImplementation(owner.schedule);
  const screen = await mount(h(GuideGrid));

  try {
    const cell = [...screen.container.querySelectorAll("button")].find((button) =>
      button.getAttribute("aria-label")?.includes(", Fixture News, Now"),
    );

    expect(cell).toBeDefined();
    await act(async () => cell!.click());
    const href = ui.push.mock.calls.at(-1)?.[0] as string;
    const token = new URL(href, "https://fixture.test").searchParams.get("detail");
    expect(token).toBeTruthy();
    expect(await owner.programme(token!)).toEqual(programme);
  } finally {
    await screen.close();
    await owner.forget("source");
  }
});

it.each([
  ["none", [], null, "Guide unavailable"],
  ["available", [], null, "No programme information"],
  [
    "available",
    [{ start: 1, stop: 2, title: "Old", detail: "old" }],
    null,
    "Nothing in this window",
  ],
  ["available", [], "more", "More in Schedule"],
] as const)("maps %s rows to %s", async (availability, programmes, cursor, message) => {
  ui.status.availability = availability;
  ui.schedule.mockResolvedValue({ programmes, cursor });
  const screen = await mount(h(GuideGrid));

  try {
    expect(
      [...screen.container.querySelectorAll("section span")].some(
        (span) => span.textContent === message,
      ),
    ).toBe(true);
  } finally {
    await screen.close();
    ui.status.availability = "available";
  }
});

it.each(["stale", "unavailable"])("shows the %s guide banner", async (kind) => {
  ui.status.stale = kind === "stale";
  ui.status.availability = kind === "unavailable" ? "none" : "available";
  ui.schedule.mockResolvedValue({ programmes: [], cursor: null });
  const screen = await mount(h(GuideGrid));

  try {
    expect(screen.container.textContent).toContain(
      kind === "stale" ? "Guide may be out of date" : "Provider settings",
    );
  } finally {
    await screen.close();
    ui.status.stale = false;
    ui.status.availability = "available";
  }
});

it("uses an available external guide for an M3U row", async () => {
  const { guide } = await import("../src/guide/runtime.ts");

  const status = vi.spyOn(guide, "status").mockImplementation((id) => ({
    availability: id === "xml" ? "available" : "none",
    activity: "idle",
    fetchedAt: null,
    stale: false,
    error: null,
  }));

  ui.links = [{ id: "xml" }];
  ui.schedule.mockResolvedValue({ programmes: [], cursor: null });
  const screen = await mount(h(GuideGrid));

  try {
    expect(screen.container.textContent).toContain("No programme information");
    expect(screen.container.textContent).not.toContain("Guide unavailable");
  } finally {
    await screen.close();
    status.mockRestore();
    ui.links = [];
  }
});

it("keeps the page cursor on an empty refused second page", async () => {
  const now = noon();
  ui.schedule.mockImplementation(async (_key, _day, cursor) =>
    cursor
      ? { programmes: [], cursor: null }
      : {
          programmes: [{ start: now, stop: now + 3600000, title: "Retained", detail: "d" }],
          cursor: "next",
        },
  );
  const screen = await mount(h(GuideGrid));

  try {
    expect(screen.container.textContent).toContain("Retained");
    expect(screen.container.textContent).toContain("Couldn't update schedule");
    expect(screen.container.textContent).toContain("More in Schedule");
  } finally {
    await screen.close();
  }
});

it.each([
  { width: 900, height: 412, fontScale: 1, scrollHeader: false },
  { width: 400, height: 900, fontScale: 2, scrollHeader: false },
  { width: 900, height: 412, fontScale: 3.2, scrollHeader: true },
])("mounts accessible cells at $width dp and $fontScale text", async (dimensions) => {
  ui.dimensions = dimensions;
  const now = Date.now();
  ui.schedule.mockResolvedValue({
    programmes: [{ start: now, stop: now + 3600000, title: "Accessible", detail: "d" }],
    cursor: null,
  });
  const screen = await mount(h(GuideGrid));

  try {
    // On a short screen the day controls must scroll away to make room for the channels.
    const day = screen.container.querySelector('[aria-label="Next day"]');
    expect(day).not.toBeNull();
    expect(day?.closest("section") !== null).toBe(dimensions.scrollHeader);
    expect(screen.container.innerHTML).toContain(
      dimensions.fontScale >= 2
        ? "&quot;flexDirection&quot;:&quot;column&quot;"
        : "&quot;width&quot;:168",
    );
    expect(
      [...screen.container.querySelectorAll("button")].some((b) =>
        b.getAttribute("aria-label")?.includes(", Accessible"),
      ),
    ).toBe(true);
  } finally {
    await screen.close();
    ui.dimensions = { width: 400, fontScale: 1 };
  }
});

it.each(["loading", "failed", "unknown"])(
  "distinguishes a %s catalogue from an empty day",
  async (kind) => {
    const { sources } = await import("../src/bootstrap/sources.ts");
    const { catalogueFailures } = await import("../src/guide/runtime.ts");

    if (kind !== "unknown")
      sources.state.set({
        kind: "ready",
        sources: [{ id: "pending", label: "Provider", kind: "m3u", channels: { kind: "loading" } }],
      });

    if (kind === "failed") catalogueFailures.set(new Set(["pending"]));
    ui.params.country = "Gone";
    const screen = await mount(h(GuideGrid));

    try {
      expect(screen.container.textContent).toContain(
        kind === "loading"
          ? "Some channels still loading…"
          : kind === "failed"
            ? "Couldn't load channels"
            : "Gone isn't listed any more.",
      );
      expect(screen.container.textContent).not.toContain("No programme information");

      if (kind === "failed") {
        await screen.click("Try again");
        expect(ui.retryChannels).toHaveBeenCalled();
      }
    } finally {
      await screen.close();
      ui.params.country = "";
      sources.state.set({ kind: "ready", sources: [] });
      catalogueFailures.set(new Set());
    }
  },
);

it("keeps an open tablet detail and its Back handler when folded to phone width", async () => {
  const { Beside } = await import("../src/guide/grid.tsx");
  const close = vi.fn();
  ui.dimensions = { width: 900, fontScale: 1 };

  const node = h(Beside, {
    detail: h("p", {}, "Selected programme"),
    onClose: close,
    children: h("p", {}, "Grid"),
  });

  const screen = await mount(node);

  try {
    expect(screen.container.textContent).toContain("Selected programme");
    ui.dimensions = { width: 400, fontScale: 1 };
    await screen.render(
      h(Beside, {
        detail: h("p", {}, "Selected programme"),
        onClose: close,
        children: h("p", {}, "Grid"),
      }),
    );
    expect(screen.container.textContent).toContain("Selected programme");
    expect(ui.accessibilityFocus).toHaveBeenCalledWith(expect.anything(), "focus");
    await screen.click("Back");
    expect(close).toHaveBeenCalledOnce();
    expect(ui.backHandler()).toBe(true);
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    await screen.close();
    ui.dimensions = { width: 400, fontScale: 1 };
  }
});

it("retains a moved window on same-day remount but expires past pinned days", async () => {
  const at = new Date(2026, 9, 24, 12).getTime();
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);
  ui.schedule.mockResolvedValue({ programmes: [], cursor: null });
  const first = await mount(h(GuideGrid));
  await first.click("Later");
  await act(async () => ui.scroll(320));
  await first.close();
  const sameDay = await mount(h(GuideGrid), false);
  expect(sameDay.container.textContent).toContain("12:30");
  expect(ui.scrollToOffset).toHaveBeenLastCalledWith({ offset: 320, animated: false });
  await sameDay.close();
  clock.mockReturnValue(localDay(at, 1).from + 12 * 3600000);
  const second = await mount(h(GuideGrid), false);

  try {
    expect(ui.schedule.mock.calls.at(-1)?.[1]).toEqual(localDay(Date.now()));
  } finally {
    await second.click("Now");
    await second.close();
    clock.mockRestore();
  }
});

it("resets navigation context when the provider set changes", async () => {
  const { sources } = await import("../src/bootstrap/sources.ts");
  const at = new Date(2026, 9, 24, 12).getTime();
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);
  const screen = await mount(h(GuideGrid));

  try {
    await screen.click("Next day");
    await screen.click("Later");
    await act(async () => ui.scroll(480));
    await act(async () =>
      sources.state.set({
        kind: "ready",
        sources: [
          { id: "replacement", label: "Provider", kind: "m3u", channels: { kind: "loading" } },
        ],
      }),
    );
    await screen.click("Show visible");
    expect(ui.schedule.mock.calls.at(-1)?.[1]).toEqual(localDay(at));
    expect(screen.container.textContent).not.toContain("13:00");
    expect(ui.scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false });
  } finally {
    await screen.close();
    sources.state.set({ kind: "ready", sources: [] });
    clock.mockRestore();
  }
});

it("ignores a bound swipe while following now", async () => {
  setLanguage({ locale: "en-US", formats: "nl-NL" });
  vi.useFakeTimers();
  const at = new Date(2026, 9, 24, 0).getTime();
  vi.setSystemTime(at);
  const screen = await mount(h(GuideGrid));

  try {
    await act(async () => ui.swipe(80, 0));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 3600000);
    });
    expect(
      [...screen.container.querySelectorAll("span")].some((node) => node.textContent === "02:00"),
    ).toBe(true);
  } finally {
    await screen.close();
    vi.useRealTimers();
    setLanguage({ locale: "en-US", formats: "en-US" });
  }
});

it("moves Earlier and Previous day back across DST and disables both day edges", async () => {
  vi.stubEnv("TZ", "Europe/Brussels");
  setLanguage({ locale: "en-US", formats: "nl-NL" });
  const clock = vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 9, 25, 12).getTime());
  const screen = await mount(h(GuideGrid));

  const button = (label: string) =>
    [...screen.container.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === label,
    )!;

  try {
    await screen.click("Later");
    await screen.click("Previous day");
    expect(ui.schedule.mock.calls.at(-1)?.[1]).toEqual(localDay(Date.now(), -1));
    await screen.click("Earlier");
    expect(
      [...screen.container.querySelectorAll("span")].some((n) => n.textContent === "12:00"),
    ).toBe(true);

    for (let i = 0; i < 50; i++) await screen.click("Earlier");
    expect(button("Earlier").disabled).toBe(true);
    expect(button("Later").disabled).toBe(false);

    for (let i = 0; i < 50; i++) await screen.click("Later");
    expect(button("Later").disabled).toBe(true);
    expect(button("Earlier").disabled).toBe(false);
  } finally {
    await screen.close();
    clock.mockRestore();
    vi.unstubAllEnvs();
    setLanguage({ locale: "en-US", formats: "en-US" });
  }
});

it("routes grid browsing without playback", async () => {
  const now = Date.now();
  ui.play.mockClear();
  ui.schedule.mockResolvedValue({
    programmes: [{ start: now, stop: now + 60000, title: "Browse only", detail: "browse" }],
    cursor: "more",
  });
  const screen = await mount(h(GuideGrid));

  try {
    const cell = [...screen.container.querySelectorAll("button")].find((b) =>
      b.getAttribute("aria-label")?.includes(", Browse only,"),
    )!;

    await screen.click(cell.getAttribute("aria-label")!);
    expect(ui.push).toHaveBeenLastCalledWith(
      expect.stringContaining("/guide/programme?source=source&channel=0&start="),
    );
    await screen.click("Schedule for Channel 0");
    expect(ui.push).toHaveBeenLastCalledWith(
      `/guide/schedule?source=source&channel=0&day=${localDay(now).from}`,
    );
    await screen.click("Next day");
    await screen.click("More in Schedule");
    expect(ui.push).toHaveBeenLastCalledWith(
      `/guide/schedule?source=source&channel=0&day=${localDay(now, 1).from}`,
    );
    await screen.click("Search programmes");
    expect(ui.push).toHaveBeenLastCalledWith("/guide/search");
    expect(ui.play).not.toHaveBeenCalled();
  } finally {
    await screen.close();
  }
});

it("opens Provider settings from the unavailable banner", async () => {
  ui.status.availability = "none";
  const screen = await mount(h(GuideGrid));

  try {
    await screen.click("Provider settings");
    expect(ui.openShared).toHaveBeenLastCalledWith("settings");
  } finally {
    await screen.close();
    ui.status.availability = "available";
  }
});

it.each([
  [400, 1, 88, 60],
  [900, 1, 74, 30],
  [400, 2, 117.33333333333333, 80],
])("starts and restores Now at %s dp and %s text", async (width, fontScale, left, cellWidth) => {
  const now = new Date(2026, 9, 24, 12, 7).getTime();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  ui.dimensions = { width, fontScale };
  const { sources } = await import("../src/bootstrap/sources.ts");
  sources.state.set({
    kind: "ready",
    sources: [
      {
        id: `window-${width}-${fontScale}`,
        label: "Window",
        kind: "m3u",
        channels: { kind: "ready", rows: [] },
      },
    ],
  });
  ui.schedule.mockResolvedValue({
    programmes: [{ start: now, stop: now + 15 * 60000, title: "Window probe", detail: "probe" }],
    cursor: null,
  });
  const screen = await mount(h(GuideGrid), false);

  const cell = () =>
    [...screen.container.querySelectorAll("button")].find((b) =>
      b.getAttribute("aria-label")?.includes("Window probe"),
    );

  const geometry = () => {
    expect(JSON.parse(cell()!.getAttribute("data-style")!)).toMatchObject({
      left: expect.closeTo(left),
      width: expect.closeTo(cellWidth),
    });
  };

  try {
    geometry();
    await screen.click("Later");
    expect(cell()?.getAttribute("data-style")).not.toContain(`"left":${left},`);
    await screen.click("Now");
    geometry();
  } finally {
    await screen.close();
    sources.state.set({ kind: "ready", sources: [] });
    clock.mockRestore();
    ui.dimensions = { width: 400, fontScale: 1 };
  }
});

it("keeps Guide day controls, channel names, status notes and ruler unclipped at large text", async () => {
  ui.dimensions = { width: 412, fontScale: 3.2 };
  ui.schedule.mockResolvedValue({ programmes: [], cursor: null });
  const now = new Date(2026, 11, 18, 20, 10).getTime();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);

  try {
    setLanguage({ locale: "nl-NL", formats: "nl-NL" });
    const screen = await mount(h(GuideGrid));

    try {
      // Previous day, heading and Next day stay grouped inside one header row even on weekday dates.
      await screen.click("Volgende dag");
      await screen.click("Volgende dag");
      const heading = screen.container.querySelector('[role="header"]');

      const dayControls = [...(heading?.parentElement?.querySelectorAll("button") ?? [])].map((b) =>
        b.getAttribute("aria-label"),
      );

      expect(dayControls).toEqual(["Vorige dag", "Volgende dag"]);

      const channelButton = [...screen.container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === "Zendschema voor Channel 0",
      );

      expect(channelButton?.querySelector("span")?.getAttribute("data-lines")).toBe("2");

      // Empty/failed rows drop fixed height and line limits so long Dutch notes never clip.
      const note = [...screen.container.querySelectorAll("section span")].find(
        (s) => s.textContent === "Geen programma-informatie",
      );

      expect(note?.getAttribute("data-lines")).toBeNull();

      const stripStyle = JSON.parse(
        note?.parentElement?.parentElement?.getAttribute("data-style") ?? "{}",
      ) as { height?: number; minHeight?: number };

      expect(stripStyle.height).toBeUndefined();
      expect(stripStyle.minHeight).toBeGreaterThanOrEqual(140);

      await screen.click("Nu");

      const nowTime = [...screen.container.querySelectorAll("span")].find(
        (s) => s.textContent === "20:10",
      );

      expect(nowTime?.getAttribute("data-lines")).toBe("1");
    } finally {
      await screen.close();
    }

    // Aligns Guide's large-text switch at 1.5x with Schedule and the rest of the app.
    ui.dimensions = { width: 412, fontScale: 1.5 };
    ui.schedule.mockResolvedValue({ programmes: [], cursor: "more" });
    const moreScreen = await mount(h(GuideGrid));

    try {
      expect(moreScreen.container.innerHTML).toContain(
        "&quot;flexDirection&quot;:&quot;column&quot;",
      );

      const moreButton = [...moreScreen.container.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === "Meer in het zendschema",
      );

      expect(moreButton?.querySelector("span")?.getAttribute("data-lines")).toBeNull();
    } finally {
      await moreScreen.close();
    }
  } finally {
    clock.mockRestore();
    setLanguage({ locale: "en-US", formats: "en-US" });
    ui.dimensions = { width: 400, fontScale: 1 };
  }
});

it("keeps Schedule day navigation and programme rows readable across medium and maximum text in English and Dutch", async () => {
  const { ScheduleScreen } = await import("../src/guide/schedule-screen.tsx");
  const now = new Date(2026, 11, 18, 20, 10).getTime();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);

  const programmes = [
    {
      start: new Date(2026, 11, 18, 14, 0).getTime(),
      stop: new Date(2026, 11, 18, 14, 15).getTime(),
      title: "Earth Journal",
      detail: "d1",
    },
    {
      start: new Date(2026, 11, 18, 20, 0).getTime(),
      stop: new Date(2026, 11, 18, 20, 15).getTime(),
      title: "Earth Kids",
      detail: "d2",
    },
  ];

  ui.scheduleView = {
    programmes,
    loading: false,
    failed: false,
    busy: false,
    more: vi.fn(),
    retry: vi.fn(),
    status: null,
  };

  try {
    // Medium text (1.3x) widens the side-by-side time lane past 72dp so "12:00 PM" stays unbroken.
    ui.dimensions = { width: 412, fontScale: 1.3 };
    ui.params.day = undefined;
    const medium = await mount(h(ScheduleScreen), false);

    try {
      const row = [...medium.container.querySelectorAll("button")].find((b) =>
        b.getAttribute("aria-label")?.includes("Earth Journal"),
      );

      const timeStyles = JSON.parse(
        row?.querySelector("span")?.getAttribute("data-style") ?? "[]",
      ) as {
        width?: number;
      }[];

      const laneWidth = timeStyles.find((part) => part?.width !== undefined)?.width;
      expect(laneWidth).toBeGreaterThan(72);
    } finally {
      await medium.close();
    }

    // Maximum text (3.2x) stacks programme times above titles and keeps day controls reachable.
    for (const [locale, dayWord, prevLabel, nextLabel, moreLabel] of [
      ["en-US", "Today", "Previous day", "Next day", "Show more"],
      ["nl-NL", "Vandaag", "Vorige dag", "Volgende dag", "Meer tonen"],
    ] as const) {
      setLanguage({ locale, formats: locale });
      ui.dimensions = { width: 412, fontScale: 3.2 };
      ui.params.day = undefined;
      const large = await mount(h(ScheduleScreen), false);

      try {
        const header = large.container.querySelector('[role="header"]');
        expect(header?.textContent).toBe(dayWord);

        const dayControls = [
          ...(header?.parentElement?.parentElement?.querySelectorAll("button") ?? []),
        ].map((b) => b.getAttribute("aria-label"));

        expect(dayControls).toEqual([prevLabel, nextLabel]);

        for (const title of ["Earth Journal", "Earth Kids"]) {
          const row = [...large.container.querySelectorAll("button")].find((b) =>
            b.getAttribute("aria-label")?.includes(title),
          );

          const rowStyle = JSON.parse(row?.getAttribute("data-style") ?? "{}") as {
            flexDirection?: string;
          };

          expect(rowStyle.flexDirection).toBe("column");
          expect(row?.querySelector("span")?.getAttribute("data-style")).not.toContain(
            '"width":72',
          );
        }

        expect(
          [...large.container.querySelectorAll("button")].some(
            (b) => b.getAttribute("aria-label") === moreLabel,
          ),
        ).toBe(true);

        // Navigating to Tomorrow exposes Today/Vandaag and returns cleanly.
        await large.click(nextLabel);
        await large.render(h(ScheduleScreen));

        const todayButton = [...large.container.querySelectorAll("button")].find(
          (b) => b.getAttribute("aria-label") === dayWord,
        );

        expect(todayButton).toBeDefined();
        await large.click(dayWord);
        await large.render(h(ScheduleScreen));
        expect(large.container.querySelector('[role="header"]')?.textContent).toBe(dayWord);
      } finally {
        await large.close();
      }
    }
  } finally {
    clock.mockRestore();
    setLanguage({ locale: "en-US", formats: "en-US" });
    ui.dimensions = { width: 400, fontScale: 1 };
    ui.params.day = undefined;
    ui.scheduleView = {
      programmes: [],
      loading: false,
      failed: false,
      busy: false,
      more: null,
      retry: vi.fn(),
      status: null,
    };
  }
});
