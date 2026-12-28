import { expect, it, vi } from "vitest";
import { resolveLanguage, setLanguage } from "@mrstreamer/core/i18n";
import { offlineNext, offlineNextNotice } from "../src/downloads/offline-next.ts";
import { seriesBusy, seriesDownloads, seriesFiles } from "../src/downloads/series.ts";
import type { DownloadRow } from "../src/downloads/state.ts";
import { fixture } from "./library-fixture.ts";

const row: DownloadRow = {
  id: "one",
  key: "one",
  sourceId: "source",
  sourceLabel: "Source",
  title: "Series",
  kind: "episode",
  mediaId: "first",
  container: "mp4",
  state: "complete",
  bytes: 8,
  total: 8,
  reason: "",
  seriesId: "series",
  order: ["first", "second", "third"],
};

it("continues only to the checked immediate copy, never skipping or streaming a gap", async () => {
  let rows: DownloadRow[] = [];
  const path = vi.fn(async () => "/saved/second");
  const port = { snapshot: async () => JSON.stringify({ rows, free: 1 }), path };
  expect(await offlineNext(port, row)).toEqual({ kind: "not-saved" });
  rows = [{ ...row, id: "third", mediaId: "third" }];
  expect(await offlineNext(port, row)).toEqual({ kind: "not-saved" });
  const second = { ...row, id: "second", mediaId: "second" };

  for (const state of ["queued", "running", "paused"] as const) {
    rows = [{ ...second, state }];
    expect(await offlineNext(port, row)).toMatchObject({ kind: "downloading" });
  }

  expect(path).not.toHaveBeenCalled();
  rows = [second];
  expect(await offlineNext(port, row)).toEqual({
    kind: "ready",
    path: "/saved/second",
    row: second,
  });
  path.mockImplementation(async () => {
    rows = [{ ...second, state: "failed", reason: "file-changed" }];
    throw new Error("changed");
  });
  expect(await offlineNext(port, row)).toMatchObject({ kind: "changed" });
  rows = [{ ...second, state: "failed", reason: "missing" }];
  expect(await offlineNext(port, row)).toMatchObject({ kind: "missing" });
  expect(
    await offlineNext(
      {
        ...port,
        snapshot: async () => {
          throw new Error("read");
        },
      },
      row,
    ),
  ).toEqual({ kind: "read" });
});

async function files() {
  const f = fixture();
  await f.model.refresh();
  const title = f.model.made("series").list("all")[0]!;
  const details = await f.model.details(title);

  if (details.value?.kind !== "series") throw new Error("series");

  return seriesFiles(details.value, title, details.containers, "Source", { kind: "series" });
}

/** A series controller over a native port with no rows yet, whose admissions `admit` answers. */
const controllerFor = (admit: () => Promise<string>, refresh = async () => {}) =>
  seriesDownloads(
    {
      review: async () => JSON.stringify({ token: "review", snapshot: { rows: [], free: 1 } }),
      admit,
      endReview: async () => {},
    },
    async () => true,
    refresh,
  );

it("freezes exact counts and iOS order including Specials, then cancels only unqueued work", async () => {
  const all = await files();
  expect(all.map((f) => f.mediaId)).toEqual(["first", "second", "special"]);
  let release: (value: string) => void = () => {};

  const admit = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        release = resolve;
      }),
  );

  const controller = controllerFor(admit);

  const plan = await controller.plan(all);
  expect(plan).toMatchObject({ held: 0, add: 3, retry: 0, missing: 0 });
  const result = controller.start(plan, false, () => null);
  await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));
  controller.stop();
  release("added");
  expect(await result).toMatchObject({ added: 1, failed: [], unqueued: 2, stopped: "cancelled" });
  expect(admit).toHaveBeenCalledTimes(1);
});

it("counts durable skips and failed additions separately, and stops at changed login", async () => {
  const all = await files();

  const admit = vi
    .fn()
    .mockResolvedValueOnce("skipped")
    .mockRejectedValueOnce(new Error("disk"))
    .mockResolvedValueOnce("login");

  const controller = controllerFor(admit);

  const plan = await controller.plan(all);
  expect(await controller.start(plan, false, () => null)).toMatchObject({
    added: 0,
    skipped: 1,
    failed: [all[1]],
    unqueued: 1,
    stopped: "login",
  });
});

it("says why offline Next stopped, never calling a copy still downloading missing", () => {
  const next = { ...row, id: "second", mediaId: "second", season: 1, episode: 2 };
  const downloading = { ...next, state: "running" as const, bytes: 420e6, total: 1e9 };
  expect(offlineNextNotice({ kind: "ready", row: next, path: "/saved" })).toBeNull();
  expect(offlineNextNotice({ kind: "last" })).toBeNull();
  expect(offlineNextNotice({ kind: "downloading", row: downloading })).toEqual({
    lead: "S1 E2 is still downloading",
    status: null,
    detail: "42% · 420 MB of 1 GB",
    action: { kind: "downloads" },
  });
  const missing = { ...next, state: "failed" as const, reason: "missing" };
  expect(offlineNextNotice({ kind: "missing", row: missing })).toEqual({
    lead: "S1 E2",
    status: "File missing",
    detail: "Replace it to go on.",
    action: { kind: "replace", row: missing },
  });
  expect(offlineNextNotice({ kind: "not-saved" }, "S1 E5")).toMatchObject({
    lead: "S1 E5 isn't on this device",
    detail: "Download it to go on.",
    action: { kind: "downloads" },
  });
  setLanguage(resolveLanguage("nl-NL", []));

  try {
    expect(offlineNextNotice({ kind: "downloading", row: downloading })).toMatchObject({
      lead: "S1 E2 wordt nog gedownload",
      action: { kind: "downloads" },
    });
    expect(offlineNextNotice({ kind: "changed", row: missing })).toMatchObject({
      status: "Bestand veranderd",
      detail: "Vervang hem om verder te kijken.",
      action: { kind: "replace" },
    });
  } finally {
    setLanguage(resolveLanguage("en-US", []));
  }
});

it("prefers an intact next copy over an old failed container and names paused work truthfully", async () => {
  const old = { ...row, id: "old", mediaId: "second", state: "failed" as const, reason: "missing" };
  const intact = { ...row, id: "new", mediaId: "second", container: "mkv" };

  const port = {
    snapshot: async () => JSON.stringify({ rows: [old, intact], free: 1 }),
    path: async () => "/new",
  };

  expect(await offlineNext(port, row)).toMatchObject({ kind: "ready", row: intact });
  expect(
    offlineNextNotice({ kind: "downloading", row: { ...intact, state: "paused" } })?.lead,
  ).toContain("paused");
});

it("checks every complete container for the same immediate episode", async () => {
  let rows: DownloadRow[] = [
    { ...row, id: "stale", mediaId: "second" },
    { ...row, id: "intact", mediaId: "second", container: "mkv" },
  ];

  const port = {
    snapshot: async () => JSON.stringify({ rows, free: 1 }),
    path: async (id: string) => {
      if (id === "stale") {
        rows = rows.map((r) => (r.id === id ? { ...r, state: "failed", reason: "missing" } : r));
        throw new Error("missing");
      }

      return "/intact";
    },
  };

  expect(await offlineNext(port, row)).toMatchObject({ kind: "ready", path: "/intact" });
});

it("uses the selected version container and retains episode duration for bulk", async () => {
  const f = fixture();
  await f.model.refresh();
  const title = f.model.made("series").list("all")[0]!;
  const details = await f.model.details(title);

  if (details.value?.kind !== "series") throw new Error("series");

  const files = seriesFiles(details.value, { ...title, container: "mkv" }, new Map(), "Source", {
    kind: "series",
  });

  expect(files).toHaveLength(3);
  expect(files.every((file) => file.container === "mkv")).toBe(true);
  expect(files[0]!.duration).toBe(
    details.value.seasons.flatMap((s) => s.episodes).find((e) => e.id === files[0]!.mediaId)
      ?.duration,
  );
});

it("names each episode's file in the same few steps however long the series is", async () => {
  const f = fixture();
  await f.model.refresh();
  const title = f.model.made("series").list("all")[0]!;
  const { value } = await f.model.details(title);

  if (value?.kind !== "series") throw new Error("series");
  const season = value.seasons[0]!;
  let read = 0;

  /** The fixture series with `count` episodes, and how often naming its files read an id. */
  const named = (count: number) => {
    const episodes = Array.from({ length: count }, (_, at) => {
      const id = String(at);

      return Object.defineProperty(
        { ...season.episodes[0]!, title: `Episode ${id}`, duration: at, number: at },
        "id",
        {
          get() {
            read++;

            return id;
          },
        },
      );
    });

    read = 0;

    const files = seriesFiles(
      { ...value, seasons: [{ ...season, episodes }] },
      { ...title, container: "mkv" },
      new Map([["3", "mp4"]]),
      "Source",
      { kind: "series" },
    );

    const reads = read;

    expect(
      files.map((file) => [file.mediaId, file.episodeName, file.duration, file.container]),
    ).toEqual(episodes.map((_, at) => [String(at), `Episode ${at}`, at, at === 3 ? "mp4" : "mkv"]));

    return reads / count;
  };

  expect(named(400)).toBe(named(100));
});

it.each([
  ["it finishes", ["added", "skipped", "retried"], { stopped: null, unqueued: 0 }],
  ["an episode fails", ["added", "refused", "added"], { stopped: null, unqueued: 0 }],
  ["it is cancelled", ["added", "cancel"], { stopped: "cancelled", unqueued: 1 }],
  ["the login changes", ["added", "login"], { stopped: "login", unqueued: 2 }],
] as const)("reads the ledger once after a bulk download, when %s", async (_, answers, result) => {
  const all = await files();
  const left: string[] = [...answers];
  const seen: unknown[] = [];

  const controller = controllerFor(
    async () => {
      const answer = left.shift()!;

      if (answer !== "cancel") return answer;
      controller.stop();

      return "added";
    },
    async () => {
      // The row still says it is adding, so its count is right once it no longer does.
      seen.push([left.length, controller.state.get()?.running]);
    },
  );

  const plan = await controller.plan(all);
  expect(await controller.start(plan, false, () => null)).toMatchObject(result);
  expect(seen).toEqual([[0, true]]);
  expect(controller.state.get()?.running).toBe(false);
});

it("lets another bulk download start after the ledger couldn't be read at the end of one", async () => {
  const all = await files();
  const endReview = vi.fn(async () => {});

  const controller = seriesDownloads(
    {
      review: async () => JSON.stringify({ token: "review", snapshot: { rows: [], free: 1 } }),
      admit: async () => "added",
      endReview,
    },
    async () => true,
    async () => {
      throw new Error("read");
    },
  );

  const plan = await controller.plan(all);
  await expect(controller.start(plan, false, () => null)).rejects.toThrow("read");
  expect(endReview).toHaveBeenCalledExactlyOnceWith("review");
  expect(controller.state.get()).toMatchObject({ running: false, done: 3 });
  expect(seriesBusy.get()).toBe(false);
});
