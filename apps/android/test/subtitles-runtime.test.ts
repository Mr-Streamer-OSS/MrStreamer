import { expect, it, vi } from "vitest";
import { store } from "../src/platform/store.ts";
import type { PlayerState } from "../src/player/player.ts";

const MEDIA_ROOT = "/data/user/0/app.mrstreamer.player/no_backup/transfers";
const DOCUMENT_URI = "file:///data/user/0/app.mrstreamer.player/files/";
const mediaPath = (id: string) => `${MEDIA_ROOT}/${id}.media`;

const fixture = vi.hoisted(() => ({
  mediaSize: 100,
  mediaModified: 123,
  mediaReadable: true,
  checked: true,
  fail: true,
  sizeFail: true,
  files: new Map<string, string>(),
  changed: () => {},
  sourcePresent: true,
  copies: [] as {
    key: string;
    id?: string;
    kind?: "movie" | "episode";
    title?: string;
    year?: number | null;
    season?: number;
    episode?: number;
    path?: string;
  }[],
  times: new Map<string, number>(),
  clock: 0,
  listFail: false,
  deleteFail: false,
  size: vi.fn(async () => true),
  sidecar: vi.fn(async () => true),
}));

vi.mock("expo", () => ({
  requireNativeModule: () => {
    const pathFor = (id: string) =>
      fixture.copies.find((copy) => copy.id === id)?.path ?? `${MEDIA_ROOT}/${id}.media`;

    return {
      snapshot: () => JSON.stringify({ rows: fixture.copies }),
      filePath: async (id: string) => pathFor(id),
      path: async (id: string) => {
        if (!fixture.checked) throw new Error("changed");

        return pathFor(id);
      },
    };
  },
}));

/** Faithful to expo-file-system's Android JavaFile(uri) -> java.io.File(URI.create(uri)) contract. */
function parseNativeFileUri(uri: string): string {
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri))
    throw new Error("java.lang.IllegalArgumentException: URI is not absolute");

  if (/[\s#?[\]\\]/.test(uri) || /%(?![0-9a-fA-F]{2})/.test(uri))
    throw new Error(`java.lang.IllegalArgumentException: Illegal character in URI: ${uri}`);

  const parsed = new URL(uri);

  if (parsed.protocol !== "file:" || parsed.hostname !== "" || !parsed.pathname.startsWith("/"))
    throw new Error(`java.lang.IllegalArgumentException: URI is not hierarchical file: ${uri}`);

  return decodeURIComponent(parsed.pathname);
}

vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;
    exists = true;
    constructor(base: string | Directory, ...parts: string[]) {
      const prefix = (base instanceof Directory ? base.uri : base).replace(/\/+$/, "");
      this.uri = [prefix, ...parts].join("/");
    }
    create() {}
    list() {
      if (fixture.listFail) throw new Error("list");

      return [...fixture.files.keys()].map((name) => new File(this, name));
    }
  }

  class File {
    readonly uri: string;
    readonly name: string | undefined;
    constructor(rootOrUri: Directory | string, name?: string) {
      if (rootOrUri instanceof Directory) {
        this.uri = `${rootOrUri.uri.replace(/\/+$/, "")}/${name ?? ""}`;
        this.name = name;
      } else {
        this.uri = rootOrUri;
        this.name = undefined;
      }
    }
    private mediaTarget() {
      const path = parseNativeFileUri(this.uri);

      return fixture.copies.some(
        (copy) => copy.id !== undefined && (copy.path ?? mediaPath(copy.id)) === path,
      );
    }
    get size() {
      if (this.name !== undefined) return fixture.files.get(this.name)?.length ?? 0;

      try {
        if (!this.mediaTarget() || !fixture.mediaReadable) return 0;

        return fixture.mediaSize;
      } catch {
        return 0;
      }
    }
    get exists() {
      if (this.name === undefined) return this.mediaTarget() && fixture.mediaReadable;

      return fixture.files.has(this.name);
    }
    get modificationTime() {
      if (this.name === undefined) {
        if (!this.mediaTarget() || !fixture.mediaReadable)
          throw new Error("InvalidPermissionException");

        return fixture.mediaModified;
      }

      return fixture.times.get(this.name) ?? 0;
    }
    textSync() {
      return fixture.files.get(this.name!)!;
    }
    create() {}
    writeSync(value: string) {
      fixture.files.set(this.name!, value);
      fixture.times.set(this.name!, ++fixture.clock);
    }
    moveSync(to: File) {
      fixture.files.set(to.name!, this.textSync());
      fixture.times.set(to.name!, ++fixture.clock);
      this.delete();
    }
    delete() {
      if (fixture.deleteFail) throw new Error("delete");
      fixture.files.delete(this.name!);
    }
  }

  return {
    Paths: { document: new Directory(DOCUMENT_URI) },
    File,
    Directory,
  };
});

vi.mock("../src/bootstrap/sources.ts", () => ({
  sources: {
    state: {
      subscribe(run: () => void) {
        fixture.changed = run;
      },
      get: () => ({ kind: "ready", sources: fixture.sourcePresent ? [{ id: "source" }] : [] }),
    },
    onDemand: () => ({
      onDemandCatalogue() {
        throw new Error("Unexpected provider read");
      },
    }),
  },
}));

vi.mock("../src/library/runtime.ts", async () => {
  const { fixture: libraryFixture } = await import("./library-fixture.ts");
  const real = libraryFixture();
  await real.model.refresh();
  const title = real.model.search("series", "Movie").titles[0]!;
  await real.model.details(title);

  return {
    startedLibrary: () => {
      if (fixture.fail) throw new Error("read");

      return real.model;
    },
  };
});

vi.mock("../src/guide/secrets.ts", () => ({ sealedLinks: { read: async () => "fixture-key" } }));

vi.mock("../src/player/native.ts", () => ({
  nativePlayer: () => ({ setSidecar: fixture.sidecar, setSubtitleSize: fixture.size }),
}));

vi.mock("../src/player/preferences.ts", () => ({ mediaPersistence: { read: () => ({}) } }));

vi.mock("../src/platform/preferences.ts", () => ({
  preferences: () => ({
    write: () => true,
    read() {
      if (fixture.sizeFail) throw new Error("read");

      return 1.3;
    },
  }),
}));

it("resolves Watch's production episode intent through startSubtitles and retries a failed title read", async () => {
  const { startSubtitles } = await import("../src/subtitles/runtime.ts");

  const state = store<PlayerState>({ kind: "idle" });
  const player = { state, media: { text: vi.fn(async () => true) } };
  const model = startSubtitles(player);
  state.set({
    kind: "playing",
    attempt: "one",
    intent: {
      kind: "title",
      sourceId: "source",
      media: "episode",
      id: "second",
      container: "mp4",
      title: "Episode name",
    },
    phase: "paused",
    positionMs: 0,
    durationMs: null,
    bufferedMs: 0,
    live: false,
    seekable: true,
    speed: 1,
    failure: null,
    tracks: [],
  });
  await vi.waitFor(() => expect(model.state.get().error).toBe("read"));
  fixture.fail = false;
  await model.retry();
  expect(model.state.get().title).toEqual({
    key: JSON.stringify(["source", "episode", "second", "mp4"]),
    query: { kind: "episode", title: "Movie 0 (EN)", tmdbId: 10, season: 2, episode: 1 },
  });

  const retained = {
    subtitle: {
      service: "subdl",
      language: "en",
      release: "Fixture",
      cues: [{ start: 0, end: 2, text: "Hello" }],
    },
    timing: { offset: 0, speed: 1 },
  };

  const key = model.state.get().title!.key;

  for (let i = 100; i >= 0; i--) {
    const name = encodeURIComponent(JSON.stringify(["other", "movie", String(i), "mp4"])) + ".json";
    fixture.times.set(name, i + 1);
    fixture.files.set(
      encodeURIComponent(JSON.stringify(["other", "movie", String(i), "mp4"])) + ".json",
      JSON.stringify(retained),
    );
  }

  fixture.clock = 200;
  fixture.files.set(encodeURIComponent(key) + ".json", JSON.stringify(retained));
  await model.retry();
  fixture.copies = [{ key: JSON.stringify(["other", "movie", "0", "mp4"]) }];
  expect(await model.shift(1)).toBe(true);
  await vi.waitFor(() => expect(fixture.files.size).toBe(100));
  expect(
    fixture.files.has(encodeURIComponent(JSON.stringify(["other", "movie", "0", "mp4"])) + ".json"),
  ).toBe(true);

  for (const id of ["1", "2"])
    expect(
      fixture.files.has(
        encodeURIComponent(JSON.stringify(["other", "movie", id, "mp4"])) + ".json",
      ),
    ).toBe(false);
  expect(
    fixture.files.has(encodeURIComponent(JSON.stringify(["other", "movie", "3", "mp4"])) + ".json"),
  ).toBe(true);
  fixture.copies = [{ key }];
  fixture.sourcePresent = false;
  await fixture.changed();
  expect(fixture.files.has(encodeURIComponent(key) + ".json")).toBe(true);
  fixture.copies = [];
  // A failed listing/deletion must not escape the source store or lose the removal.
  fixture.sourcePresent = true;
  await fixture.changed();
  fixture.sourcePresent = false;
  fixture.listFail = true;
  await expect(Promise.resolve().then(fixture.changed)).resolves.toBeUndefined();
  fixture.listFail = false;
  fixture.files.set("%bad.json", "bad");
  fixture.deleteFail = true;
  await expect(Promise.resolve().then(fixture.changed)).resolves.toBeUndefined();
  fixture.deleteFail = false;

  await fixture.changed();
  expect(fixture.files.has(encodeURIComponent(key) + ".json")).toBe(false);
  expect(model.state.get().saved?.subtitle?.cues[0]?.text).toBe("Hello");
  expect(fixture.sidecar).toHaveBeenCalledTimes(2);
  const writes = fixture.files.size;
  expect(await model.shift(1)).toBe(false);
  expect(fixture.files.size).toBe(writes);

  // Opening a kept copy after provider removal also restores its ownership on a fresh read.
  const copyKey = JSON.stringify(["source", "movie", "kept-copy", "mp4"]);
  const copyPath = mediaPath("copy");
  fixture.copies = [{ key: copyKey, id: "copy", kind: "movie", title: "Film" }];
  fixture.files.set(
    encodeURIComponent(copyKey) + ".json",
    JSON.stringify({ ...retained, fileBinding: JSON.stringify(["copy", copyPath, 100, 123]) }),
  );
  const current = state.get();

  if (current.kind !== "playing") throw new Error("not playing");
  state.set({
    ...current,
    attempt: "copy",
    intent: { kind: "file", path: copyPath, title: "Film" },
  });
  await vi.waitFor(() => expect(model.state.get().title?.key).toBe(copyKey));
  expect(await model.shift(1)).toBe(true);
});

it("keeps failed size reads visible until a successful retry", async () => {
  const { readSubtitleTextSize, subtitleTextSizeError, subtitleTextSize } =
    await import("../src/subtitles/runtime.ts");

  expect(readSubtitleTextSize()).toBe(false);
  expect(subtitleTextSizeError.get()).toBe(true);
  fixture.sizeFail = false;
  expect(readSubtitleTextSize()).toBe(true);
  expect(subtitleTextSizeError.get()).toBe(false);
  expect(subtitleTextSize.get()).toBe(1.3);
  expect(fixture.size).toHaveBeenCalledWith(1.3);
  fixture.sizeFail = true;
  expect(readSubtitleTextSize()).toBe(false);
  const { setSubtitleTextSize } = await import("../src/subtitles/runtime.ts");
  expect(setSubtitleTextSize(1)).toBe(true);
  expect(subtitleTextSizeError.get()).toBe(false);
});

it("plays a fresh downloaded movie without external subtitles after restart, online or without its provider", async () => {
  const copyId = "550e8400-e29b-41d4-a716-446655440000";
  const copyPath = mediaPath(copyId);
  const key = JSON.stringify(["source", "movie", "90000", "mkv"]);

  for (const sourcePresent of [true, false]) {
    vi.resetModules();
    fixture.files.clear();
    fixture.mediaSize = 2048;
    fixture.mediaModified = 1_766_081_234_000;
    fixture.mediaReadable = true;
    fixture.checked = true;
    fixture.sourcePresent = sourcePresent;
    fixture.sidecar.mockClear();
    fixture.copies = [
      {
        key,
        id: copyId,
        kind: "movie",
        title: "TEST | Two sound tracks and subtitles",
        year: null,
      },
    ];

    const { startSubtitles, retainedFileSubtitle } = await import("../src/subtitles/runtime.ts");
    const state = store<PlayerState>({ kind: "idle" });
    const model = startSubtitles({ state, media: { text: vi.fn(async () => true) } });

    try {
      state.set({
        kind: "playing",
        attempt: sourcePresent ? "online" : "offline",
        intent: {
          kind: "file",
          path: copyPath,
          title: "TEST | Two sound tracks and subtitles",
        },
        phase: "playing",
        positionMs: 0,
        durationMs: 60_000,
        bufferedMs: 60_000,
        live: false,
        seekable: true,
        speed: 1,
        failure: null,
        tracks: [],
      });

      const expectedBinding = JSON.stringify([
        copyId,
        copyPath,
        fixture.mediaSize,
        fixture.mediaModified,
      ]);

      await vi.waitFor(() => expect(model.state.get().title?.fileBinding).toBe(expectedBinding));
      expect(model.state.get().title).toEqual({
        key,
        fileBinding: expectedBinding,
        query: { kind: "movie", title: "TEST | Two sound tracks and subtitles" },
      });
      expect(model.state.get().error).toBeNull();
      expect(model.state.get().saved).toBeNull();
      expect(fixture.sidecar).not.toHaveBeenCalled();
      expect(await retainedFileSubtitle({ id: copyId, key }, copyPath)).toBeNull();
    } finally {
      state.set({ kind: "idle" });
      fixture.sourcePresent = true;
    }
  }
});

it("restores and persists subtitles only for the same checked transfer and intact file", async () => {
  vi.resetModules();
  fixture.files.clear();
  fixture.mediaSize = 100;
  fixture.mediaModified = 123;
  fixture.mediaReadable = true;
  fixture.checked = true;
  fixture.sourcePresent = true;
  fixture.sidecar.mockClear();

  const moviePath = `${MEDIA_ROOT}/copy #1 %20.media`;
  const episodePath = mediaPath("episode-copy");
  const key = JSON.stringify(["source", "movie", "kept-copy", "mp4"]);
  const episodeKey = JSON.stringify(["source", "episode", "kept-episode", "mkv"]);

  fixture.copies = [
    { key, id: "copy", kind: "movie", title: "Film", path: moviePath },
    {
      key: episodeKey,
      id: "episode-copy",
      kind: "episode",
      title: "Series",
      season: 1,
      episode: 2,
      path: episodePath,
    },
  ];

  const record = {
    fileBinding: JSON.stringify(["copy", moviePath, 100, 123]),
    subtitle: {
      service: "subdl",
      language: "nl",
      release: "Fixture",
      cues: [{ start: 0, end: 2, text: "Hallo" }],
    },
    timing: { offset: 0, speed: 1 },
  };

  const episodeRecord = {
    fileBinding: JSON.stringify(["episode-copy", episodePath, 100, 123]),
    subtitle: {
      service: "subdl",
      language: "en",
      release: "Episode fixture",
      cues: [{ start: 0, end: 2, text: "Hello" }],
    },
    timing: { offset: 0, speed: 1 },
  };

  const name = encodeURIComponent(key) + ".json";
  const episodeName = encodeURIComponent(episodeKey) + ".json";
  fixture.files.set(name, JSON.stringify(record));
  fixture.files.set(episodeName, JSON.stringify(episodeRecord));
  const { startSubtitles, retainedFileSubtitle } = await import("../src/subtitles/runtime.ts");
  const state = store<PlayerState>({ kind: "idle" });
  const model = startSubtitles({ state, media: { text: vi.fn(async () => true) } });

  const playing = {
    kind: "playing",
    attempt: "bound",
    intent: { kind: "file", path: moviePath, title: "Film" },
    phase: "paused",
    positionMs: 0,
    durationMs: null,
    bufferedMs: 0,
    live: false,
    seekable: true,
    speed: 1,
    failure: null,
    tracks: [],
  } as const;

  state.set(playing);
  await vi.waitFor(() => expect(model.state.get().saved?.subtitle?.language).toBe("nl"));
  expect(fixture.sidecar).toHaveBeenCalledTimes(1);
  expect(await model.shift(1)).toBe(true);
  const persisted = JSON.parse(fixture.files.get(name)!);
  expect(persisted.fileBinding).toBe(record.fileBinding);
  expect(persisted.timing.offset).toBe(1);
  expect((await retainedFileSubtitle({ id: "copy", key }, moviePath))?.timing.offset).toBe(1);
  fixture.mediaModified = 999;
  expect(await model.shift(1)).toBe(false);
  expect(fixture.files.get(name)).toBe(JSON.stringify(persisted));
  fixture.mediaModified = 123;

  // An episode copy with a matching retained subtitle also restores after restart.
  state.set({
    ...playing,
    attempt: "bound-episode",
    intent: { kind: "file", path: episodePath, title: "Series" },
  });
  await vi.waitFor(() => expect(model.state.get().saved?.subtitle?.language).toBe("en"));
  expect(model.state.get().title).toEqual({
    key: episodeKey,
    fileBinding: episodeRecord.fileBinding,
    query: { kind: "episode", title: "Series", season: 1, episode: 2 },
  });
  expect(
    (await retainedFileSubtitle({ id: "episode-copy", key: episodeKey }, episodePath))?.subtitle
      ?.language,
  ).toBe("en");
  expect(fixture.sidecar).toHaveBeenCalledTimes(3);

  state.set({ ...playing, attempt: "reopen" });
  await vi.waitFor(() => expect(fixture.sidecar).toHaveBeenCalledTimes(4));

  for (const change of [
    "legacy",
    "transfer",
    "size",
    "modified",
    "unchecked",
    "unreadable",
    "zero-mtime",
    "damaged-json",
    "damaged-schema",
  ] as const) {
    const raw =
      change === "legacy"
        ? JSON.stringify({ ...record, fileBinding: undefined })
        : change === "damaged-json"
          ? "{broken"
          : change === "damaged-schema"
            ? JSON.stringify({ ...record, subtitle: "not-an-object" })
            : JSON.stringify(record);

    fixture.files.set(name, raw);
    const id = change === "transfer" ? "new-copy" : "copy";
    fixture.copies = [{ key, id, kind: "movie", title: "Film", path: moviePath }];
    fixture.mediaSize = change === "size" ? 101 : 100;
    fixture.mediaModified = change === "modified" ? 456 : change === "zero-mtime" ? 0 : 123;
    fixture.mediaReadable = change !== "unreadable";
    fixture.checked = change !== "unchecked";
    const calls = fixture.sidecar.mock.calls.length;

    const expectError =
      change === "unchecked" ||
      change === "unreadable" ||
      change === "zero-mtime" ||
      change === "damaged-json" ||
      change === "damaged-schema";

    state.set({ ...playing, attempt: change });
    await vi.waitFor(() =>
      expect(expectError ? model.state.get().error : model.state.get().title?.fileBinding).toBe(
        expectError
          ? "read"
          : JSON.stringify([id, moviePath, fixture.mediaSize, fixture.mediaModified]),
      ),
    );
    expect(model.state.get().saved).toBeNull();
    expect(fixture.sidecar).toHaveBeenCalledTimes(calls);
    expect(await model.shift(1)).toBe(false);
    expect(fixture.files.get(name)).toBe(raw);

    const read = retainedFileSubtitle({ id, key }, moviePath);

    if (expectError) await expect(read).rejects.toThrow();
    else expect(await read).toBeNull();
    expect(fixture.files.get(name)).toBe(raw);

    if (expectError) {
      fixture.checked = true;
      fixture.mediaReadable = true;
      fixture.mediaModified = 123;
      fixture.files.set(name, JSON.stringify(record));
      await model.retry();
      expect(model.state.get().error).toBeNull();
      expect(model.state.get().saved?.subtitle?.language).toBe("nl");
    }
  }

  fixture.checked = true;
  fixture.mediaReadable = true;
  fixture.mediaSize = 100;
  fixture.mediaModified = 123;
  fixture.copies = [{ key, id: "copy", kind: "movie", title: "Film", path: moviePath }];
  fixture.files.set(name, JSON.stringify({ ...record, fileBinding: undefined }));
  state.set({ ...playing, attempt: "choose-new" });
  await vi.waitFor(() => expect(model.state.get().title?.fileBinding).toBe(record.fileBinding));
  const service = await import("../src/subtitles/service.ts");

  const search = vi.spyOn(service, "subdlSearch").mockResolvedValue({
    candidates: [
      {
        language: "nl",
        release: "Fixture",
        hearingImpaired: false,
        format: "WebVTT",
        url: "https://fixture.invalid/subtitle",
      },
    ],
    unsupported: [],
  });

  const download = vi.spyOn(service, "subdlDownload").mockResolvedValue({
    service: "subdl",
    language: "nl",
    release: "Fixture",
    cues: [{ start: 0, end: 2, text: "Hallo" }],
  });

  try {
    await model.find();
    expect(await model.choose(model.state.get().results[0]!.id)).toBe(true);
    expect(JSON.parse(fixture.files.get(name)!).fileBinding).toBe(record.fileBinding);
    expect((await retainedFileSubtitle({ id: "copy", key }, moviePath))?.subtitle?.language).toBe(
      "nl",
    );
    state.set({
      ...playing,
      attempt: "stream",
      intent: {
        kind: "title",
        sourceId: "source",
        media: "movie",
        id: "kept-copy",
        container: "mp4",
        title: "Film",
      },
    });
    await vi.waitFor(() => expect(model.state.get().title?.fileBinding).toBeUndefined());
    expect(await model.shift(1)).toBe(true);
    expect(JSON.parse(fixture.files.get(name)!).fileBinding).toBeUndefined();
    expect(await retainedFileSubtitle({ id: "copy", key }, moviePath)).toBeNull();
  } finally {
    search.mockRestore();
    download.mockRestore();
    state.set({ kind: "idle" });
  }
});
