// @vitest-environment happy-dom
// Recordings' row for a schedule that started late or missed its time: how late it says, the
// hatched minutes and the row's start count from when capture was owed, the time a schedule saved
// partway through its programme was saved, else its padded start. A complete one's bar is full.
// A refused Stop or Delete says why in its row; a Stop taken whose end isn't written down yet says
// that, and that it is retried, until main saves it. Captured time and gaps count as they were,
// added up before rounding to whole minutes, and gaps under a minute say so.
import { ipc, SUBSCRIPTION } from "./support.ts";
import { onlineManager, QueryClient } from "@tanstack/react-query";
import { desktopQueryClient } from "../../src/renderer/src/lib/query-client.ts";
import { act, createElement } from "react";
import { queryView } from "./mount.ts";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Recording } from "@mrstreamer/contracts/recordings";
import { RulePanel } from "../../src/renderer/src/features/recordings/SchedulePanel.tsx";
import { RecordingsPage } from "../../src/renderer/src/features/recordings/RecordingsPage.tsx";
import { syncRecordings } from "../../src/renderer/src/features/recordings/recordings.ts";

/** Today at `time` in this computer's zone. */
const at = (time: string) => new Date(`2026-10-30T${time}:00`).getTime();

/**
 * The noon programme's row, as recorded once a connection was free at 12:25 and saved as
 * `scheduled`; `over` changes it.
 */
async function rowOf(scheduled: Recording["scheduled"], over: Partial<Recording> = {}) {
  ipc.reset();
  ipc.always("recordings.list", [
    {
      id: "r1",
      channel: { subscriptionId: SUBSCRIPTION, id: "11" },
      channelName: "Eurosport 1",
      title: "Noon News",
      start: at("12:25"),
      stop: at("13:00"),
      ...(scheduled && { scheduled }),
      ended: at("13:00"),
      bytes: 188_000,
      status: { kind: "complete" },
      ...over,
    },
  ]);
  const view = queryView(new QueryClient());
  onTestFinished(() => view.unmount());
  await view.render(createElement(RecordingsPage));

  const row = await vi.waitFor(() => {
    const found = document.querySelector("section[aria-label=Recorded] li");

    if (!found) throw new Error("No row");

    return found;
  });

  const meter = row.querySelector("[role=meter]");

  return {
    text: row.textContent ?? "",
    captured: meter?.getAttribute("aria-valuenow"),
    planned: meter?.getAttribute("aria-valuemax"),
  };
}

it("shows restart guidance when recording rules cannot be read", async () => {
  ipc.reset();
  ipc.always("recordings.list", []);
  ipc.always("recordings.schedules", []);
  ipc.refuse("recordings.rules", {
    kind: "unexpected",
    detail: "Recording rules could not be read.",
  });
  const view = queryView(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  onTestFinished(() => view.unmount());
  await view.render(createElement(RecordingsPage));

  const alert = await vi.waitFor(() => {
    const found = document.querySelector("[role=alert]");

    if (!found?.textContent?.includes("Recording rules could not be read."))
      throw new Error("No rule read failure");

    return found;
  });

  expect(alert.textContent).toContain("Restart Mr. Streamer to reload recording rules.");
  expect(alert.querySelector("button:not([hidden])")).toBeNull();
  expect(document.querySelector("button[data-view=recordings]")).not.toBeNull();
});

it("recovers an ordinary recording read through Retry", async () => {
  ipc.reset();
  ipc.always("recordings.schedules", []);
  ipc.always("recordings.rules", []);
  ipc.refuse("recordings.list", { kind: "unexpected", detail: "Recordings could not be read." });
  const view = queryView(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  onTestFinished(() => view.unmount());
  await view.render(createElement(RecordingsPage));

  const retry = await vi.waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>("[role=alert] button:not([hidden])");

    if (found?.textContent !== "Retry") throw new Error("No recording read Retry");

    return found;
  });

  ipc.always("recordings.list", []);
  await act(async () => retry.click());
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")).toBeNull());
  expect(document.body.textContent).toContain(
    "Nothing recorded yet. Record a channel from Live TV.",
  );
});

it("retries recordings while retaining restart guidance for unreadable rules", async () => {
  ipc.reset();
  ipc.always("recordings.schedules", []);
  ipc.refuse("recordings.rules", {
    kind: "unexpected",
    detail: "Recording rules could not be read.",
  });
  ipc.refuse("recordings.list", { kind: "unexpected", detail: "Recordings could not be read." });
  const view = queryView(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  onTestFinished(() => view.unmount());
  await view.render(createElement(RecordingsPage));

  const retry = await vi.waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>("[role=alert] button:not([hidden])");
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "Restart Mr. Streamer to reload recording rules.",
    );

    if (found?.textContent !== "Retry") throw new Error("No recording read Retry");

    return found;
  });

  ipc.always("recordings.list", []);
  await act(async () => retry.click());
  await vi.waitFor(() => {
    const alert = document.querySelector("[role=alert]");
    expect(alert?.textContent).toContain("Recording rules could not be read.");
    expect(alert?.textContent).toContain("Restart Mr. Streamer to reload recording rules.");
    expect(alert?.querySelector("button:not([hidden])")).toBeNull();
  });
});

it("keeps Recordings reachable for a following rule with no scheduled match", async () => {
  ipc.reset();
  ipc.always("recordings.list", []);
  ipc.always("recordings.schedules", []);
  ipc.always("recordings.rules", [
    {
      id: "rule1",
      plan: {
        title: "Earth Tonight",
        channels: [{ subscriptionId: SUBSCRIPTION, id: "11" }],
        padding: { before: 0, after: 0 },
      },
    },
  ]);
  const view = queryView(new QueryClient());
  onTestFinished(() => view.unmount());
  await view.render(createElement(RecordingsPage));
  await vi.waitFor(() =>
    expect(document.querySelector("section[aria-label=Rules] li")).not.toBeNull(),
  );
  expect(document.querySelector("button[data-view=recordings]")).not.toBeNull();
});

it("shows Recordings again when an empty rule inventory later refuses a read", async () => {
  ipc.reset();
  ipc.always("recordings.list", []);
  ipc.always("recordings.schedules", []);
  ipc.always("recordings.rules", []);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = queryView(client);
  onTestFinished(syncRecordings(client));
  onTestFinished(() => view.unmount());
  await view.render(createElement(RecordingsPage));
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain(
      "Nothing recorded yet. Record a channel from Live TV.",
    ),
  );
  expect(document.querySelector("button[data-view=recordings]")).toBeNull();

  ipc.refuse("recordings.rules", {
    kind: "unexpected",
    detail: "Recording rules could not be read.",
  });
  await act(async () => ipc.emit("recordings.schedulesChanged", []));
  await vi.waitFor(() => {
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "Recording rules could not be read.",
    );
    expect(document.querySelector("button[data-view=recordings]")).not.toBeNull();
  });
});

it("counts a schedule saved partway through its programme late from when it was saved", async () => {
  const row = await rowOf({ schedule: "s1", from: at("12:00"), owed: at("12:20"), late: "busy" });
  expect(row.text).toContain("Started 5 min late. Every connection was in use.");
  expect(row.text).toContain("12:20");
  expect(row).toMatchObject({ captured: "35", planned: "40" });
});

it("counts one saved before its programme late from its padded start", async () => {
  const row = await rowOf({ schedule: "s1", from: at("12:00"), late: "busy" });
  expect(row.text).toContain("Started 25 min late. Every connection was in use.");
  expect(row).toMatchObject({ captured: "35", planned: "60" });
});

it("misses a schedule saved partway through its programme from when it was saved", async () => {
  const row = await rowOf(
    { schedule: "s1", from: at("12:00"), owed: at("12:20"), late: "busy" },
    { start: at("12:00"), ended: null, bytes: 0, status: { kind: "missed", why: "busy" } },
  );

  expect(row.text).toContain("12:20");
  expect(row).toMatchObject({ captured: "0", planned: "40" });
});

it("fills the bar of a complete recording shorter than a minute", async () => {
  const row = await rowOf(undefined, { start: at("12:25"), stop: at("12:25") + 30_000 });
  expect(row).toMatchObject({ captured: "1", planned: "1" });
});

// Owed from 12:00 for ten minutes and forty seconds, and begun at 12:02:30.
const late = { schedule: "s1", from: at("12:00"), late: "busy" } as const;
const times = { start: at("12:02") + 30_000, stop: at("12:10") + 40_000 };

it("counts a late recording's minutes in whole minutes from when it was owed", async () => {
  // Cut off at 12:07:50: two missed, five captured, of ten.
  const row = await rowOf(late, {
    ...times,
    ended: at("12:07") + 50_000,
    status: { kind: "partial", cut: "stream" },
  });

  expect(row).toMatchObject({ captured: "5", planned: "10" });
  expect(row.text).toContain("5 of 10 min");
});

it("counts a complete late recording's minutes from when it began", async () => {
  const row = await rowOf(late, { ...times, ended: times.stop });
  expect(row).toMatchObject({ captured: "8", planned: "10" });
});

it("rounds a complete late recording's captured time down, not its planned minutes less late", async () => {
  // Begun at 12:02:50 and stopped at 12:10:10: 7 min 20 s captured.
  const short = await rowOf(late, {
    start: at("12:02") + 50_000,
    stop: at("12:10") + 10_000,
    ended: at("12:10") + 10_000,
  });

  expect(short).toMatchObject({ captured: "7", planned: "10" });
});

it("counts the minutes a gap missed out of what was captured, and says when and why", async () => {
  const row = await rowOf(undefined, {
    start: at("12:00"),
    status: { kind: "partial", cut: "stream" },
    gaps: [{ from: at("12:20"), to: at("12:35"), why: "stream" }],
  });

  expect(row.text).toMatch(/12:20\D* to 12:35\D* missed\. The stream stopped\./);
  expect(row).toMatchObject({ captured: "45", planned: "60" });
});

const seconds = (time: string, s: number) => at(time) + s * 1000;

it("adds up captured time and short gaps before rounding them to whole minutes", async () => {
  // 171 s captured around gaps of 40.158 s and 27.438 s that each cross a minute, then cut off.
  const row = await rowOf(undefined, {
    start: at("12:00"),
    stop: at("12:26"),
    ended: seconds("12:00", 238.596),
    status: { kind: "partial", cut: "stream" },
    gaps: [
      { from: seconds("12:00", 50), to: seconds("12:01", 30.158), why: "stream" },
      { from: seconds("12:02", 50), to: seconds("12:03", 17.438), why: "stream" },
    ],
  });

  expect(row.text).toContain("1 min missed in between. The stream stopped.");
  expect(row).toMatchObject({ captured: "2", planned: "26" });
});

it.each([
  ["within one minute", seconds("12:20", 10), seconds("12:20", 50)],
  ["across a minute", seconds("12:20", 40), seconds("12:21", 20)],
])("says a 40 s gap %s missed less than a minute, and why", async (_, from, to) => {
  const row = await rowOf(undefined, {
    start: at("12:00"),
    status: { kind: "partial", cut: "stream" },
    gaps: [{ from, to, why: "stream" }],
  });

  expect(row.text).toMatch(/Less than a minute missed at 12:20\D*\. The stream stopped\./);
  expect(row.text).not.toMatch(/12:2\d\D* to 12:2\d/);
  expect(row).toMatchObject({ captured: "59", planned: "60" });
});

it("leaves out gaps an older version saved that missed no time", async () => {
  const row = await rowOf(undefined, {
    start: at("12:00"),
    status: { kind: "partial", cut: "stream" },
    gaps: [
      { from: at("12:20"), to: at("12:22"), why: "stream" },
      { from: at("12:40"), to: at("12:40"), why: "away" },
      { from: at("12:50"), to: seconds("12:48", 30), why: "away" },
    ],
  });

  expect(row.text).toMatch(/12:20\D* to 12:22\D* missed\. The stream stopped\./);
  expect(row).toMatchObject({ captured: "58", planned: "60" });
});

it("says gaps that missed less than a minute together did so", async () => {
  const row = await rowOf(undefined, {
    start: at("12:00"),
    status: { kind: "partial", cut: "stream" },
    gaps: [
      { from: seconds("12:10", 50), to: seconds("12:11", 10), why: "stream" },
      { from: seconds("12:30", 50), to: seconds("12:31", 15), why: "away" },
    ],
  });

  expect(row.text).toContain(
    "Less than a minute missed in between. Mr. Streamer wasn't open, or the computer slept.",
  );
});

it("keeps a paused recording in Now with Stop, its bar missing the time it waits", async () => {
  ipc.reset();
  // Begun 30 minutes ago, a second over so whole minutes come out even, paused 10 minutes ago.
  const start = Date.now() - 30 * 60_000 - 1000;
  ipc.always("recordings.list", [
    {
      id: "r1",
      channel: { subscriptionId: SUBSCRIPTION, id: "11" },
      channelName: "Eurosport 1",
      title: "Noon News",
      start,
      stop: start + 60 * 60_000,
      ended: null,
      bytes: 188_000,
      status: { kind: "paused", why: "stream" },
      gaps: [{ from: start + 20 * 60_000, to: null, why: "stream" }],
    },
  ]);
  const view = queryView(new QueryClient());
  onTestFinished(() => view.unmount());
  await view.render(createElement(RecordingsPage));

  const row = await vi.waitFor(() => {
    const found = document.querySelector("section[aria-label=Now] li");

    if (!found) throw new Error("No row");

    return found;
  });

  expect(row.textContent).toMatch(/Paused.*Paused at [^.]+\. The stream stopped\. Trying again\./);
  expect(row.querySelector("[aria-label='Stop recording Noon News']")).not.toBeNull();
  const meter = row.querySelector("[role=meter]");
  expect(meter?.getAttribute("aria-valuenow")).toBe("20");
  expect(meter?.getAttribute("aria-valuemax")).toBe("60");
});

it("says a late schedule's recording isn't saved yet, as well as how late it started", async () => {
  const row = await rowOf({ schedule: "s1", from: at("12:00"), late: "busy" }, { unsaved: true });
  expect(row.text).toContain("Started 25 min late. Every connection was in use.");
  expect(row.text).toContain("Not saved yet. Trying again.");
});

/** The page over `list`, following main's events, once its rows are there. */
async function pageOf(list: Recording[]) {
  ipc.reset();
  ipc.always("recordings.list", list);
  ipc.always("recordings.storage", {
    folder: "/home/viewer/Videos",
    used: 188_000,
    free: 312_000_000_000,
    keepFree: 5 * 1024 ** 3,
    space: null,
  });
  const client = desktopQueryClient();
  const view = queryView(client);
  onTestFinished(syncRecordings(client));
  onTestFinished(() => view.unmount());
  await view.render(createElement(RecordingsPage));
  await vi.waitFor(() => {
    if (!document.querySelector("section li")) throw new Error("No row");
  });
}

/** The text of the first row in `section`. */
const rowText = (section: "Now" | "Recorded") =>
  document.querySelector(`section[aria-label=${section}] li`)?.textContent ?? "";

const click = (label: string) =>
  act(async () => document.querySelector<HTMLElement>(`[aria-label='${label}']`)!.click());

const live: Recording = {
  id: "r1",
  channel: { subscriptionId: SUBSCRIPTION, id: "11" },
  channelName: "Eurosport 1",
  title: "Noon News",
  start: Date.now() - 10 * 60_000,
  stop: Date.now() + 50 * 60_000,
  ended: null,
  bytes: 188_000,
  status: { kind: "recording" },
};

const refused = { kind: "unexpected", detail: "Recordings could not be saved." } as const;

it("sends Stop once while offline and doesn't repeat it on reconnect", async () => {
  await pageOf([{ ...live, status: { kind: "paused", why: "stream" } }]);
  const previous = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(previous));
  ipc.always("recordings.stop", null);
  window.dispatchEvent(new Event("offline"));
  expect(onlineManager.isOnline()).toBe(false);
  await click("Stop recording Noon News");
  expect(ipc.argsOf("recordings.stop")).toEqual([{ id: live.id }]);
  const reads = ipc.argsOf("recordings.storage").length;
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  expect(onlineManager.isOnline()).toBe(true);
  expect(ipc.argsOf("recordings.storage")).toHaveLength(reads + 1);
  expect(ipc.argsOf("recordings.stop")).toHaveLength(1);
});

it("says a Stop it couldn't write down yet is stopped and retried, until it is saved", async () => {
  await pageOf([live]);
  const stop = ipc.hold("recordings.stop");
  await click("Stop recording Noon News");
  // Main keeps the Stop, lists its end as not saved, then answers that it couldn't save it.
  const stopped = { ...live, ended: Date.now(), status: { kind: "stopped" } } as const;
  await act(async () => ipc.emit("recordings.changed", [{ ...stopped, unsaved: true }]));
  await act(async () => stop.reject(refused));
  await vi.waitFor(() => expect(rowText("Recorded")).toContain("Not saved yet. Trying again."));
  expect(rowText("Recorded")).not.toContain("could not be saved");
  // Its next check saves it.
  await act(async () => ipc.emit("recordings.changed", [stopped]));
  await vi.waitFor(() => expect(rowText("Recorded")).not.toContain("Not saved yet"));
  expect(rowText("Recorded")).toContain("You stopped it");
  expect(rowText("Recorded")).not.toContain("could not be saved");
});

it("drops a Stop's save error once the list shows the Stop taken, if the error came first", async () => {
  await pageOf([live]);
  ipc.refuse("recordings.stop", refused);
  await click("Stop recording Noon News");
  await vi.waitFor(() => expect(rowText("Now")).toContain("Recordings could not be saved."));

  const stopped = {
    ...live,
    ended: Date.now(),
    status: { kind: "stopped" },
    unsaved: true,
  } as const;

  await act(async () => ipc.emit("recordings.changed", [stopped]));
  await vi.waitFor(() => expect(rowText("Recorded")).toContain("Not saved yet. Trying again."));
  expect(rowText("Recorded")).not.toContain("could not be saved");
});

it("keeps saying why a Stop was refused while the recording goes on", async () => {
  await pageOf([live]);
  ipc.refuse("recordings.stop", refused);
  await click("Stop recording Noon News");
  await vi.waitFor(() => expect(rowText("Now")).toContain("Recordings could not be saved."));
});

it("keeps saying why a Delete was refused", async () => {
  await pageOf([{ ...live, ended: Date.now(), status: { kind: "complete" } }]);
  ipc.refuse("recordings.remove", refused);
  await click("More for Noon News");

  const remove = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(
      (item) => item.textContent === "Delete",
    );

    if (!found) throw new Error("No Delete");

    return found;
  });

  await act(async () => remove.click());
  await vi.waitFor(() => expect(rowText("Recorded")).toContain("Recordings could not be saved."));
});

it.each(["recordings.schedulesChanged", "recordings.changed"] as const)(
  "refreshes an unchanged open rule forecast from %s, retaining the last result between reads",
  async (event) => {
    ipc.reset();
    const channel = { subscriptionId: SUBSCRIPTION, id: "11" };

    const plan = {
      title: "Noon News",
      channels: [channel],
      priority: 1,
      padding: { before: 0, after: 0 },
    };

    const match = {
      identity: "noon",
      channelName: "Eurosport 1",
      plan: {
        kind: "programme" as const,
        channel,
        title: plan.title,
        start: at("12:00"),
        stop: at("13:00"),
        padding: plan.padding,
      },
    };

    ipc.always("recordings.previewRule", {
      matches: [
        { ...match, capacity: { kind: "missed", start: null, holders: [{ kind: "watch" }] } },
      ],
      limited: false,
      unproven: 0,
    });
    ipc.always("recordings.rules", [{ id: "rule1", plan }]);

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });

    const view = queryView(client);
    const stop = syncRecordings(client);
    onTestFinished(() => {
      stop();
      view.unmount();
    });
    const panel = createElement(RulePanel, { rule: { id: "rule1", plan }, onDone: () => {} });
    await view.render(panel);
    await vi.waitFor(() =>
      expect(document.querySelector('[data-capacity="missed"]')?.textContent).toContain(
        "playing in this window",
      ),
    );
    const original = ipc.argsOf("recordings.previewRule")[0];
    expect(original).toEqual({ plan: { ...plan, mode: "every" }, id: "rule1" });

    const forecasts = () =>
      ipc.argsOf("recordings.previewRule").filter(({ plan }) => plan.mode === "every");

    const refreshed = ipc.hold("recordings.previewRule", ({ plan }) => plan.mode === "every");
    await act(async () => ipc.emit(event, []));
    await vi.waitFor(() => expect(forecasts()).toHaveLength(2));
    expect(document.querySelector('[data-capacity="missed"]')).not.toBeNull();
    await act(async () =>
      refreshed.resolve({
        matches: [{ ...match, capacity: { kind: "available", start: at("12:00"), holders: [] } }],
        limited: false,
        unproven: 0,
      }),
    );
    await vi.waitFor(() =>
      expect(document.querySelector('[data-capacity="available"]')?.textContent).toContain(
        "Connection free",
      ),
    );
    expect(forecasts()[1]).toEqual(original);
    await view.render(null);
    await view.render(panel);
    expect(document.querySelector('[data-capacity="available"]')).not.toBeNull();
    expect(forecasts()).toHaveLength(2);

    if (event === "recordings.changed") {
      await act(async () => ipc.emit(event, []));
      expect(forecasts()).toHaveLength(2);
    }

    await act(async () =>
      ipc.emit("output.changed", {
        offers: [],
        airplayRoutes: null,
        scanning: true,
        receivers: [],
        output: { kind: "local" },
      }),
    );
    expect(forecasts()).toHaveLength(2);
  },
);
