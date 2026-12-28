import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DownloadIntent, MediaIdentity } from "../src/library/intents.ts";
import type { DownloadRow } from "../src/downloads/state.ts";

const mocks = vi.hoisted(() => ({
  rows: [] as DownloadRow[],
  roster: [{ id: "source", label: "Saved source" }],
  title: { title: "Saved title", year: 2024, posterUrl: "artwork" },
  containers: new Map<string, string>(),
  details: {
    kind: "movie",
    duration: 90,
    seasons: [] as {
      episodes: {
        id: string;
        subscriptionId: string;
        duration: number;
        season: number;
        number: number;
        title: string;
      }[];
    }[],
  },
  enqueue: vi.fn(async (_json: string) => "copy"),
  artwork: vi.fn(async () => {}),
  command: vi.fn(async (_id: string, _action: string) => {}),
  path: vi.fn(async (_id: string) => "/private/copy"),
  filePath: vi.fn(async (_id: string) => "/private/copy"),
  request: vi.fn(async () => "granted"),
  restore: vi.fn(async (): Promise<string> => JSON.stringify({ rows: [], free: 1 })),
  snapshot: vi.fn(async (): Promise<string> => ""),
  block: vi.fn(async (_source: string, _blocked: boolean) => {}),
  play: vi.fn(),
  push: vi.fn(),
  alert: vi.fn(),
  state: { kind: "idle", phase: "playing", intent: { kind: "movie", sourceId: "source" } },
  app: { currentState: "active" },
  listener: (_state: string) => {},
  remove: vi.fn(),
  unsubscribe: vi.fn(),
}));

vi.mock("expo", () => ({
  requireNativeModule: () => ({
    enqueue: mocks.enqueue,
    cacheArtwork: mocks.artwork,
    command: mocks.command,
    path: mocks.path,
    filePath: mocks.filePath,
    restore: mocks.restore,
    snapshot: mocks.snapshot,
    blockSource: mocks.block,
  }),
}));

vi.mock("expo-router", () => ({ router: { push: mocks.push } }));

vi.mock("react-native", () => ({
  Alert: { alert: mocks.alert },
  Platform: { OS: "android", Version: 34 },
  PermissionsAndroid: {
    request: mocks.request,
    PERMISSIONS: { POST_NOTIFICATIONS: "notifications" },
  },
  AppState: Object.assign(mocks.app, {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mocks.listener = listener;

      return { remove: mocks.remove };
    },
  }),
}));

vi.mock("../src/bootstrap/sources.ts", () => ({
  sources: { state: { get: () => ({ kind: "ready", sources: mocks.roster }) } },
}));

vi.mock("../src/library/runtime.ts", () => ({
  library: () => ({
    title: () => mocks.title,
    details: async () => ({ value: mocks.details, containers: mocks.containers }),
  }),
}));

vi.mock("../src/player/instance.ts", () => ({
  player: {
    state: { get: () => mocks.state, subscribe: () => mocks.unsubscribe },
    release: async () => [],
    play: mocks.play,
  },
}));

let stop: (() => void) | undefined;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.rows = [];
  mocks.roster = [{ id: "source", label: "Saved source" }];
  mocks.containers = new Map([
    ["movie", "mkv"],
    ["episode", "mp4"],
  ]);
  mocks.details = { kind: "movie", duration: 90, seasons: [] };
  mocks.app.currentState = "active";
  mocks.state.kind = "idle";
  mocks.enqueue.mockResolvedValue("copy");
  mocks.artwork.mockResolvedValue(undefined);
  mocks.command.mockResolvedValue(undefined);
  mocks.path.mockResolvedValue("/private/copy");
  mocks.filePath.mockResolvedValue("/private/copy");
  mocks.restore.mockImplementation(async () => JSON.stringify({ rows: mocks.rows, free: 1 }));
  mocks.snapshot.mockImplementation(async () => JSON.stringify({ rows: mocks.rows, free: 1 }));
  mocks.block.mockResolvedValue(undefined);
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
});

const movie: MediaIdentity = {
  kind: "movie",
  sourceId: "source",
  titleKey: "title",
  titleId: "movie",
  version: { id: "movie", subscriptionId: "source", tags: [], container: "avi" },
};

async function start(screen = false) {
  const { downloads } = await import("../src/downloads/runtime.ts");
  const owner = downloads();
  stop = owner.start(screen);
  await vi.waitFor(() => expect(owner.state.get().loading).toBe(false));
  const { libraryIntents, libraryDownloads } = await import("../src/library/intents.ts");

  const download = (media: MediaIdentity) =>
    libraryIntents.state.get().download?.({ action: "download", media } satisfies DownloadIntent);

  return { owner, download, presentation: libraryDownloads };
}

it("enqueues saved movie and episode facts and asks permission only on the first explicit download", async () => {
  const { owner, download } = await start();
  expect(mocks.request).not.toHaveBeenCalled();
  mocks.artwork.mockRejectedValue(new Error("optional artwork"));
  download(movie);
  await vi.waitFor(() => expect(mocks.enqueue).toHaveBeenCalledOnce());
  expect(JSON.parse(mocks.enqueue.mock.calls[0]![0])).toEqual({
    key: JSON.stringify(["source", "movie", "movie", "mkv"]),
    sourceId: "source",
    sourceLabel: "Saved source",
    kind: "movie",
    mediaId: "movie",
    container: "mkv",
    title: "Saved title",
    year: 2024,
    duration: 90,
  });
  await vi.waitFor(() => expect(mocks.artwork).toHaveBeenCalledOnce());
  await owner.refresh();
  expect(owner.state.get().error).toBeNull();
  mocks.details = {
    kind: "series",
    duration: 90,
    seasons: [
      {
        episodes: [
          {
            id: "episode",
            subscriptionId: "other",
            duration: 1,
            season: 9,
            number: 9,
            title: "Wrong",
          },
          {
            id: "episode",
            subscriptionId: "source",
            duration: 42,
            season: 2,
            number: 3,
            title: "Episode",
          },
        ],
      },
    ],
  };
  download({ ...movie, kind: "episode", episodeId: "episode" });
  await vi.waitFor(() => expect(mocks.enqueue).toHaveBeenCalledTimes(2));
  expect(JSON.parse(mocks.enqueue.mock.calls[1]![0])).toEqual({
    key: JSON.stringify(["source", "episode", "episode", "mp4"]),
    sourceId: "source",
    sourceLabel: "Saved source",
    kind: "episode",
    mediaId: "episode",
    container: "mp4",
    title: "Saved title",
    year: 2024,
    duration: 42,
    season: 2,
    episode: 3,
    episodeName: "Episode",
  });
  expect(mocks.request).toHaveBeenCalledExactlyOnceWith("notifications");
});

it("keeps missing source and container failures tap-local and retries the original intent", async () => {
  const { owner, download, presentation } = await start();
  mocks.roster = [];
  download(movie);
  await vi.waitFor(() => expect(presentation.state.get()?.read(movie)?.icon).toBe("retry"));
  expect(mocks.enqueue).not.toHaveBeenCalled();
  expect(mocks.request).not.toHaveBeenCalled();
  mocks.roster = [{ id: "source", label: "Saved source" }];
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(mocks.enqueue).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(owner.state.get().error).toBeNull());
  mocks.containers.clear();
  const missing = { ...movie, titleId: "missing", version: { ...movie.version, container: "" } };
  download(missing);
  await vi.waitFor(() => expect(presentation.state.get()?.read(missing)?.icon).toBe("retry"));
  expect(presentation.state.get()?.read(movie)?.icon).not.toBe("retry");
  expect(mocks.enqueue).toHaveBeenCalledOnce();
});

it("changes a library row's token with what it shows, not with bytes, free space or other rows", async () => {
  const copy: DownloadRow = {
    id: "copy",
    key: JSON.stringify(["source", "movie", "movie", "avi"]),
    sourceId: "source",
    sourceLabel: "Saved source",
    title: "Saved title",
    kind: "movie",
    mediaId: "movie",
    container: "avi",
    state: "running",
    bytes: 30,
    total: 100,
    reason: "",
  };

  mocks.rows = [copy];
  const { owner, presentation } = await start();
  const adapter = presentation.state.get()!;
  const drawn = vi.fn();
  const unsubscribe = adapter.subscribe(drawn);

  const token = async (rows: DownloadRow[], free = 1) => {
    mocks.snapshot.mockResolvedValueOnce(JSON.stringify({ rows, free }));
    drawn.mockClear();
    await owner.refresh();
    expect(drawn).toHaveBeenCalled();

    return adapter.snapshot(movie);
  };

  const first = adapter.snapshot(movie);
  expect(await token([{ ...copy, bytes: 49 }])).toBe(first);
  expect(await token([{ ...copy, bytes: 49 }], 2)).toBe(first);
  expect(await token([{ ...copy, id: "other", mediaId: "other" }, copy])).toBe(first);

  const changed = [
    await token([{ ...copy, bytes: 50 }]),
    await token([{ ...copy, id: "replacement" }]),
    await token([{ ...copy, state: "paused" }]),
    await token([{ ...copy, state: "failed", reason: "disk" }]),
    await token([{ ...copy, state: "failed", reason: "missing" }]),
    await token([{ ...copy, state: "complete", bytes: 100 }]),
    await token([]),
  ];

  // Each failed tap offers its own Try again, so a second one is drawn too.
  mocks.enqueue.mockRejectedValue(new Error("write"));

  for (const tries of [1, 2]) {
    (await import("../src/library/intents.ts")).libraryIntents.state
      .get()
      .download?.({ action: "download", media: movie });
    await vi.waitFor(() => expect(mocks.enqueue).toHaveBeenCalledTimes(tries));
    await vi.waitFor(() => expect(changed).not.toContain(adapter.snapshot(movie)));
    changed.push(adapter.snapshot(movie));
  }

  expect(new Set([first, ...changed]).size).toBe(1 + changed.length);
  unsubscribe();
});

it("polls visible and queued work only while active and tears down the last lease", async () => {
  vi.useFakeTimers();
  const { owner } = await start();
  mocks.snapshot.mockClear();
  await vi.advanceTimersByTimeAsync(1500);
  expect(mocks.snapshot).not.toHaveBeenCalled();
  const screen = owner.start(true);
  await vi.advanceTimersByTimeAsync(1500);
  expect(mocks.snapshot).toHaveBeenCalledOnce();
  screen();
  mocks.rows = [
    {
      id: "copy",
      key: "key",
      sourceId: "source",
      sourceLabel: "Source",
      title: "Title",
      kind: "movie",
      mediaId: "movie",
      container: "mkv",
      state: "queued",
      bytes: 0,
      total: 0,
      reason: "",
    },
  ];
  await owner.refresh();
  mocks.snapshot.mockClear();
  await vi.advanceTimersByTimeAsync(1500);
  expect(mocks.snapshot).toHaveBeenCalledOnce();
  mocks.app.currentState = "background";
  await vi.advanceTimersByTimeAsync(3000);
  expect(mocks.snapshot).toHaveBeenCalledOnce();
  mocks.app.currentState = "active";
  mocks.listener("active");
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.snapshot).toHaveBeenCalledTimes(2);
  stop?.();
  stop = undefined;
  await vi.advanceTimersByTimeAsync(3000);
  expect(mocks.snapshot).toHaveBeenCalledTimes(2);
  expect(mocks.remove).toHaveBeenCalledOnce();
  expect(mocks.unsubscribe).toHaveBeenCalledOnce();
});

it("retries source holds independently of idle polling and does not reacquire after startup stops", async () => {
  vi.useFakeTimers();
  mocks.state.kind = "playing";
  mocks.block.mockRejectedValueOnce(new Error("hold failed"));
  await start();
  await vi.advanceTimersByTimeAsync(1500);
  expect(mocks.block).toHaveBeenCalledTimes(2);
  expect(mocks.snapshot).not.toHaveBeenCalled();
  stop?.();
  stop = undefined;
  await vi.advanceTimersByTimeAsync(0);
  const gate = Promise.withResolvers<string>();
  mocks.restore.mockReturnValueOnce(gate.promise);
  // A fresh owner models startup finishing after its last consumer disappeared.
  vi.resetModules();
  const { downloads } = await import("../src/downloads/runtime.ts");
  const owner = downloads();
  const cleanup = owner.start();
  cleanup();
  mocks.block.mockClear();
  gate.resolve(JSON.stringify({ rows: [], free: 1 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(owner.state.get().loading).toBe(false);
  expect(mocks.block).not.toHaveBeenCalledWith("source", true);
});

it("runs Details pause, resume, retry and failed-removal commands without deadlocking the download queue", async () => {
  const base: DownloadRow = {
    id: "copy",
    key: JSON.stringify(["source", "movie", "movie", "avi"]),
    sourceId: "source",
    sourceLabel: "Saved source",
    title: "Saved title",
    kind: "movie",
    mediaId: "movie",
    container: "avi",
    state: "running",
    bytes: 4,
    total: 8,
    reason: "",
  };

  mocks.rows = [{ ...base }];
  const { owner, presentation } = await start();

  mocks.command.mockImplementation(async (_id, action) => {
    if (action === "pause") mocks.rows = [{ ...base, state: "paused" }];
    else if (action === "resume" || action === "retry")
      mocks.rows = [{ ...base, state: "queued", reason: "" }];
    else if (action === "remove") mocks.rows = [];
  });

  // Pause a running copy from Details
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(mocks.command).toHaveBeenCalledWith("copy", "pause"));
  await vi.waitFor(() => expect(presentation.state.get()?.read(movie)?.label).toBe("Resume"));

  // Resume the paused copy from Details
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(mocks.command).toHaveBeenCalledWith("copy", "resume"));
  await vi.waitFor(() => expect(owner.state.get().rows[0]?.state).toBe("queued"));

  // Retry a failed copy from Details, including tap-local retry after a write failure
  mocks.rows = [{ ...base, state: "failed", reason: "network" }];
  await owner.refresh();
  mocks.command.mockRejectedValueOnce(new Error("write"));
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(presentation.state.get()?.read(movie)?.label).toBe("Try again"));
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(owner.state.get().rows[0]?.state).toBe("queued"));
  expect(owner.state.get().error).toBeNull();

  // Retry a failed removal from Details
  mocks.rows = [{ ...base, state: "failed", reason: "remove" }];
  await owner.refresh();
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(mocks.command).toHaveBeenCalledWith("copy", "remove"));
  await vi.waitFor(() => expect(owner.state.get().rows).toEqual([]));

  // Later queue operations and offline playback remain unblocked
  mocks.rows = [{ ...base, state: "complete", bytes: 8 }];
  await owner.refresh();
  await owner.playCopy(owner.state.get().rows[0]!);
  expect(mocks.play).toHaveBeenCalledWith({
    kind: "file",
    path: "/private/copy",
    title: "Saved title",
  });
});

it("clears stale Details command errors after recovery elsewhere and never replays a superseded removal", async () => {
  const base: DownloadRow = {
    id: "copy",
    key: JSON.stringify(["source", "movie", "movie", "avi"]),
    sourceId: "source",
    sourceLabel: "Saved source",
    title: "Saved title",
    kind: "movie",
    mediaId: "movie",
    container: "avi",
    state: "failed",
    bytes: 4,
    total: 8,
    reason: "remove",
  };

  mocks.rows = [{ ...base }];
  const { owner, presentation } = await start();

  // Fail removal retry from Details
  mocks.command.mockRejectedValueOnce(new Error("write"));
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(presentation.state.get()?.read(movie)?.label).toBe("Try again"));
  const staleRetry = presentation.state.get()?.read(movie)?.activate;
  expect(mocks.command).toHaveBeenCalledExactlyOnceWith("copy", "remove");

  // Recover the copy to complete via Downloads screen (no media identity passed)
  mocks.command.mockImplementationOnce(async () => {
    mocks.rows = [{ ...base, state: "complete", bytes: 8, reason: "" }];
  });
  await owner.command(base, "retry");
  expect(presentation.state.get()?.read(movie)?.label).toBe("Play offline");
  expect(presentation.state.get()?.read(movie)?.text).toBe("Downloaded");

  // Replaying the captured stale retry or owner.retry() must not delete the recovered copy
  mocks.command.mockClear();
  staleRetry?.();
  await owner.retry();
  expect(mocks.command).not.toHaveBeenCalled();
  expect(owner.state.get().rows[0]?.state).toBe("complete");

  // A failed pause on Details is also cleared when Downloads pauses and later resumes the row
  mocks.rows = [{ ...base, state: "running", reason: "" }];
  await owner.refresh();
  mocks.command.mockRejectedValueOnce(new Error("write"));
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(presentation.state.get()?.read(movie)?.label).toBe("Try again"));

  mocks.command.mockImplementationOnce(async () => {
    mocks.rows = [{ ...base, state: "paused", reason: "" }];
  });
  await owner.command(owner.state.get().rows[0]!, "pause");
  expect(presentation.state.get()?.read(movie)?.label).toBe("Resume");

  mocks.command.mockImplementationOnce(async () => {
    mocks.rows = [{ ...base, state: "running", reason: "" }];
  });
  await owner.command(owner.state.get().rows[0]!, "resume");
  expect(presentation.state.get()?.read(movie)?.label).toBe("Pause");
});

it("refreshes missing or changed copies from Details Play offline without deadlocking the download queue", async () => {
  const complete: DownloadRow = {
    id: "copy",
    key: JSON.stringify(["source", "movie", "movie", "avi"]),
    sourceId: "source",
    sourceLabel: "Saved source",
    title: "Saved title",
    kind: "movie",
    mediaId: "movie",
    container: "avi",
    state: "complete",
    bytes: 8,
    total: 8,
    reason: "",
  };

  for (const reason of ["missing", "file-changed"] as const) {
    mocks.rows = [{ ...complete }];
    mocks.play.mockClear();
    mocks.push.mockClear();
    mocks.path.mockClear();
    const { owner, presentation } = await start();

    mocks.path.mockImplementationOnce(async () => {
      mocks.rows = [{ ...complete, state: "failed", reason }];
      throw new Error("missing");
    });

    presentation.state.get()?.read(movie)?.activate();
    await vi.waitFor(() => expect(owner.state.get().rows[0]?.reason).toBe(reason));
    expect(presentation.state.get()?.read(movie)?.label).toBe("Replace");
    expect(mocks.play).not.toHaveBeenCalled();
    expect(mocks.push).not.toHaveBeenCalled();

    // Queue remains usable for later refreshes and actions
    mocks.rows = [{ ...complete }];
    await owner.refresh();
    expect(owner.state.get().rows[0]?.state).toBe("complete");

    // Happy-path Play offline from Details still opens playback
    presentation.state.get()?.read(movie)?.activate();
    await vi.waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/offline/play"));
    expect(mocks.play).toHaveBeenCalledWith({
      kind: "file",
      path: "/private/copy",
      title: "Saved title",
    });

    stop?.();
    stop = undefined;
    vi.resetModules();
  }
});

it("surfaces a localized failure on Details Play offline when refresh cannot establish a replacement state", async () => {
  const complete: DownloadRow = {
    id: "copy",
    key: JSON.stringify(["source", "movie", "movie", "avi"]),
    sourceId: "source",
    sourceLabel: "Saved source",
    title: "Saved title",
    kind: "movie",
    mediaId: "movie",
    container: "avi",
    state: "complete",
    bytes: 8,
    total: 8,
    reason: "",
  };

  mocks.rows = [{ ...complete }];
  const { owner, presentation } = await start();

  // Case 1: ledger read fails during refresh, leaving the row still complete
  mocks.path.mockRejectedValueOnce(new Error("read"));
  mocks.snapshot.mockRejectedValueOnce(new Error("read"));
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() =>
    expect(presentation.state.get()?.read(movie)).toMatchObject({
      text: "Couldn't read downloads.",
      label: "Try again",
      icon: "retry",
    }),
  );
  expect(mocks.play).not.toHaveBeenCalled();
  expect(mocks.push).not.toHaveBeenCalled();

  // Retrying once readable plays offline and clears the error
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/offline/play"));
  expect(presentation.state.get()?.read(movie)?.label).toBe("Play offline");

  // Case 2: native.path cannot save the missing-file update, so snapshot still returns complete
  mocks.play.mockClear();
  mocks.push.mockClear();
  mocks.path.mockRejectedValueOnce(new Error("disk"));
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() =>
    expect(presentation.state.get()?.read(movie)).toMatchObject({
      text: "Couldn't save that change.",
      label: "Try again",
      icon: "retry",
    }),
  );

  // Retrying once storage allows saving transitions the row to File missing / Replace
  mocks.path.mockImplementationOnce(async () => {
    mocks.rows = [{ ...complete, state: "failed", reason: "missing" }];
    throw new Error("missing");
  });
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(owner.state.get().rows[0]?.reason).toBe("missing"));
  expect(presentation.state.get()?.read(movie)).toMatchObject({
    text: "File missing",
    label: "Replace",
  });
});

it("invalidates a failed removal retry across Downloads retry even when the post-retry snapshot fails", async () => {
  const base: DownloadRow = {
    id: "copy",
    key: JSON.stringify(["source", "movie", "movie", "avi"]),
    sourceId: "source",
    sourceLabel: "Saved source",
    title: "Saved title",
    kind: "movie",
    mediaId: "movie",
    container: "avi",
    state: "failed",
    bytes: 4,
    total: 8,
    reason: "remove",
  };

  mocks.rows = [{ ...base }];
  const { owner, presentation } = await start();

  // Fail removal retry from Details
  mocks.command.mockRejectedValueOnce(new Error("write"));
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(presentation.state.get()?.read(movie)?.label).toBe("Try again"));
  const staleDetailsRetry = presentation.state.get()?.read(movie)?.activate;

  // Downloads retry succeeds in native storage, but the follow-up snapshot read fails
  mocks.command.mockImplementationOnce(async () => {
    mocks.rows = [{ ...base, state: "complete", bytes: 8, reason: "" }];
  });
  mocks.snapshot.mockRejectedValueOnce(new Error("read"));
  await owner.command(base, "retry");
  expect(owner.state.get().error).toBe("read");

  // Tapping Downloads' Try again banner or the captured Details retry must refresh, never remove
  mocks.command.mockClear();
  staleDetailsRetry?.();
  await owner.retry();
  expect(mocks.command).not.toHaveBeenCalled();
  expect(owner.state.get().rows[0]?.state).toBe("complete");
  expect(owner.state.get().error).toBeNull();
  expect(presentation.state.get()?.read(movie)?.label).toBe("Play offline");

  // Out-of-band native recovery after a failed removal + failed poll must also never delete
  mocks.rows = [{ ...base }];
  await owner.refresh();
  mocks.command.mockRejectedValueOnce(new Error("write"));
  await owner.command(base, "remove");
  mocks.rows = [{ ...base, state: "complete", bytes: 8, reason: "" }];
  mocks.snapshot.mockRejectedValueOnce(new Error("read"));
  await owner.refresh();
  expect(owner.state.get().rows[0]?.state).toBe("failed");

  mocks.command.mockClear();
  await owner.retry();
  expect(mocks.command).not.toHaveBeenCalled();
  expect(owner.state.get().rows[0]?.state).toBe("complete");
});

it("keeps a failed Downloads delete from replacing Play offline on Details and re-translates Details errors on language change", async () => {
  const { setLanguage } = await import("@mrstreamer/mobile/language");

  const complete: DownloadRow = {
    id: "copy",
    key: JSON.stringify(["source", "movie", "movie", "avi"]),
    sourceId: "source",
    sourceLabel: "Saved source",
    title: "Saved title",
    kind: "movie",
    mediaId: "movie",
    container: "avi",
    state: "complete",
    bytes: 8,
    total: 8,
    reason: "",
  };

  mocks.rows = [{ ...complete }];
  const { owner, presentation } = await start();

  // A failed Delete initiated from Downloads must not turn Details' Play offline into Delete retry
  mocks.command.mockRejectedValueOnce(new Error("write"));
  await owner.command(complete, "remove");
  expect(owner.state.get().error).toBe("write");
  expect(presentation.state.get()?.read(movie)).toMatchObject({
    text: "Downloaded",
    label: "Play offline",
    icon: "done",
  });

  mocks.command.mockClear();
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/offline/play"));
  expect(mocks.command).not.toHaveBeenCalled();

  // A Details-originated error translates dynamically when the app language changes
  mocks.path.mockRejectedValueOnce(new Error("read"));
  mocks.snapshot.mockRejectedValueOnce(new Error("read"));
  presentation.state.get()?.read(movie)?.activate();
  await vi.waitFor(() =>
    expect(presentation.state.get()?.read(movie)?.text).toBe("Couldn't read downloads."),
  );

  try {
    setLanguage({ locale: "nl-NL", formats: "nl-NL" });
    expect(presentation.state.get()?.read(movie)).toMatchObject({
      text: "Downloads konden niet worden gelezen.",
      label: "Opnieuw proberen",
    });
  } finally {
    setLanguage({ locale: "en-US", formats: "en-US" });
  }
});
