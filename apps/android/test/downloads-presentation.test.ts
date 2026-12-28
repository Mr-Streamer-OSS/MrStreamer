import { expect, it, vi } from "vitest";
import { libraryDownload, libraryDownloadRow } from "../src/downloads/library-presentation.ts";
import {
  isCopy,
  rowFacts,
  rowStatus,
  sheetChoices,
  trailingChoice,
} from "../src/downloads/presentation.ts";
import { adapterRegistry, type DownloadPresentationAdapter } from "../src/library/intents.ts";
import type { DownloadRow } from "../src/downloads/state.ts";

const GB = 1e9;

function row(id: string, changes: Partial<DownloadRow> = {}): DownloadRow {
  return {
    id,
    key: id,
    sourceId: "kade",
    title: id,
    sourceLabel: "Kade Stream",
    kind: "movie",
    mediaId: id,
    container: "mkv",
    state: "queued",
    bytes: 0,
    total: 2.8 * GB,
    reason: "",
    ...changes,
  };
}

it("says what reconciliation found after a restart, in red only for a failure", () => {
  const restarted = row("restarted", { state: "running", bytes: 0.14 * GB, reason: "changed" });
  expect(rowStatus(restarted, false)).toMatchObject({ failed: false });
  expect(rowStatus(restarted, false).text).toContain("started again");

  const stopped = row("stopped", { state: "failed", bytes: GB, reason: "interrupted" });
  expect(rowStatus(stopped, false)).toEqual({
    text: "The download couldn't go on from where it stopped.",
    failed: true,
    progress: null,
  });
  expect(trailingChoice(stopped)).toBe("retry");

  const blocked = row("blocked", { state: "running", bytes: GB, blocked: true });
  expect(rowStatus(blocked, false)).toEqual({
    text: "Waiting while Kade Stream plays",
    failed: false,
    progress: null,
  });
});

it("lists only a checked completion as a copy, and a missing file with its copies", () => {
  const arrived = row("arrived", { state: "running", bytes: 2.8 * GB });
  expect(isCopy(arrived)).toBe(false);
  expect(rowStatus(arrived, false).text).not.toContain("Downloaded");
  expect(trailingChoice(arrived)).toBe("pause");

  const missing = row("missing", { state: "failed", bytes: 2.8 * GB, reason: "missing" });
  expect(isCopy(missing)).toBe(true);
  expect(rowStatus(missing, false)).toMatchObject({ text: "File missing", failed: true });
  // Replace is its one action; Delete download stays in its sheet.
  expect(trailingChoice(missing)).toBe("replace");
  expect(sheetChoices(missing, [missing])).toEqual(["replace", "delete"]);

  const changed = row("changed", { state: "failed", bytes: 2.8 * GB, reason: "file-changed" });
  expect(isCopy(changed)).toBe(true);
  expect(rowStatus(changed, false)).toMatchObject({
    text: "File changed. Replace it to play.",
    failed: true,
  });
  expect(trailingChoice(changed)).toBe("replace");

  const kept = row("kept", { state: "complete", bytes: 2.8 * GB });
  expect(isCopy(kept)).toBe(true);
  expect(rowStatus(kept, true)).toMatchObject({
    text: "Provider removed, copy kept",
    failed: false,
  });
  expect(trailingChoice(kept)).toBe("play");
});

it("moves a row only among those waiting", () => {
  const rows = [
    row("running", { state: "running", bytes: GB }),
    row("first"),
    row("middle", { state: "paused", bytes: GB }),
    row("last"),
  ];

  const [running, first, middle, last] = rows as [
    DownloadRow,
    DownloadRow,
    DownloadRow,
    DownloadRow,
  ];

  expect(sheetChoices(running, rows)).toEqual(["pause", "cancel"]);
  expect(sheetChoices(first, rows)).toEqual(["pause", "down", "cancel"]);
  expect(sheetChoices(middle, rows)).toEqual(["resume", "up", "down", "cancel"]);
  expect(sheetChoices(last, rows)).toEqual(["pause", "up", "cancel"]);
  expect(sheetChoices(row("disk", { state: "failed", reason: "disk" }), rows)).toEqual([
    "retry",
    "remove",
  ]);
});

it("distinguishes saved episodes with facts and keeps legacy size-only rows readable", () => {
  expect(rowFacts(row("legacy", { total: 0 }))).toBe("");
  expect(rowFacts(row("legacy"))).toContain("GB");

  const facts = rowFacts(
    row("episode", {
      year: 2026,
      duration: 2700,
      season: 2,
      episode: 3,
      episodeName: "The crossing",
    }),
  );

  expect(facts).toContain("2026");
  expect(facts).toContain("S2 E3 · The crossing");
  expect(facts).toContain("45");
});

it("presents only the exact episode file and dispatches its state action", () => {
  const act = vi.fn();

  const media = {
    sourceId: "kade",
    titleKey: "series",
    titleId: "series",
    kind: "episode" as const,
    episodeId: "one",
    version: { subscriptionId: "kade", id: "series", tags: [], container: "mkv" },
  };

  const queued = row("one", { kind: "episode" });
  expect(libraryDownload([queued], { ...media, sourceId: "other" }, act)).toBeUndefined();
  expect(libraryDownload([queued], { ...media, episodeId: "two" }, act)).toBeUndefined();

  for (const [state, icon, action] of [
    ["queued", "empty", "pause"],
    ["running", "stop", "pause"],
    ["paused", "empty", "resume"],
    ["failed", "retry", "retry"],
    ["complete", "done", "open"],
  ] as const) {
    const saved = { ...queued, state };
    const shown = libraryDownload([saved], media, act);
    expect(shown?.icon).toBe(icon);
    shown?.activate();
    expect(act).toHaveBeenLastCalledWith(saved, action);
  }
});

it("goes through a ledger once, however many episodes ask for their row", () => {
  let read = 0;

  const saved = Array.from({ length: 500 }, (_, at) => {
    const id = String(at);

    return Object.defineProperty(row(id, { kind: "episode" }), "mediaId", {
      get() {
        read++;

        return id;
      },
    });
  });

  const media = (episodeId: string) => ({
    sourceId: "kade",
    titleKey: "series",
    titleId: "series",
    kind: "episode" as const,
    episodeId,
    version: { subscriptionId: "kade", id: "series", tags: [] },
  });

  for (let at = 400; at < 500; at++)
    expect(libraryDownloadRow(saved, media(String(at)))).toBe(saved[at]);
  expect(libraryDownloadRow(saved, media("absent"))).toBeUndefined();
  expect(read).toBe(saved.length);

  // The next ledger is another list, so nothing of the last one is answered from it.
  expect(libraryDownloadRow(saved.slice(0, 450), media("449"))).toBe(saved[449]);
  expect(libraryDownloadRow(saved.slice(0, 450), media("450"))).toBeUndefined();
});

it("tells a movie, another provider's file and each container apart, and takes the first of any", () => {
  const saved = [
    row("movie", { mediaId: "7" }),
    row("elsewhere", { mediaId: "7", kind: "episode", sourceId: "other" }),
    row("mkv", { mediaId: "7", kind: "episode" }),
    row("mp4", { mediaId: "7", kind: "episode", container: "mp4" }),
    row("later", { mediaId: "7", kind: "episode", container: "mp4" }),
  ];

  const found = (container: string | null) =>
    libraryDownloadRow(saved, {
      sourceId: "kade",
      titleKey: "series",
      titleId: "series",
      kind: "episode",
      episodeId: "7",
      version: { subscriptionId: "kade", id: "series", tags: [], container },
    })?.id;

  expect(found("mp4")).toBe("mp4");
  expect(found("mkv")).toBe("mkv");
  expect(found("avi")).toBeUndefined();
  expect(found(null)).toBe("mkv");
});

it("tells providers apart whose ids hold a colon", () => {
  const saved = [
    row("shorter", { sourceId: "a", mediaId: "b:7" }),
    row("longer", { sourceId: "a:b", mediaId: "7" }),
  ];

  const found = (sourceId: string, titleId: string) =>
    libraryDownloadRow(saved, {
      sourceId,
      titleKey: "movie",
      titleId,
      kind: "movie",
      version: { subscriptionId: sourceId, id: titleId, tags: [] },
    })?.id;

  expect(found("a:b", "7")).toBe("longer");
  expect(found("a", "b:7")).toBe("shorter");
});

it("keeps the successor presentation adapter when an older registration cleans up", () => {
  const registry = adapterRegistry<DownloadPresentationAdapter>();
  const adapter = { read: () => undefined, snapshot: () => "", subscribe: () => () => {} };
  const first = registry.register(adapter);
  const successor = { ...adapter };
  const second = registry.register(successor);
  first();
  expect(registry.state.get()).toBe(successor);
  second();
  expect(registry.state.get()).toBeUndefined();
});

it("retries a failed removal as removal rather than downloading again", () => {
  const saved = row("one", { state: "failed", reason: "remove" });
  const act = vi.fn();
  libraryDownload(
    [saved],
    {
      sourceId: saved.sourceId,
      titleKey: "movie",
      titleId: saved.mediaId,
      kind: "movie",
      version: {
        subscriptionId: saved.sourceId,
        id: saved.mediaId,
        tags: [],
        container: saved.container,
      },
    },
    act,
  )?.activate();
  expect(act).toHaveBeenCalledWith(saved, "remove");
});
