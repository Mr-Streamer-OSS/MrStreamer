import { mkdir, rm } from "node:fs/promises";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import * as Effect from "effect/Effect";
import { setLanguage } from "@mrstreamer/core/i18n";
import { CollectionCurrent } from "../src/main/services/collections.ts";
import { CollectionsStore } from "../src/main/platform/collections-store.ts";
import { Failed } from "@mrstreamer/core/failure";
import { ProfileSessions } from "../src/main/services/profiles.ts";
import { describe, expect, it, vi, onTestFinished } from "vitest";
import { mainLayer } from "../src/main/runtime.ts";
import { OnDemand } from "../src/main/services/ondemand.ts";
import { Subscriptions } from "../src/main/services/subscription.ts";
import { VerifiedFiles } from "../src/main/platform/verified-files.ts";
import { profileDirectory } from "../src/main/platform/profile-store.ts";
import { Settings } from "../src/main/services/preferences.ts";
import type { FakeProvider } from "./fake-provider.ts";
import { demoLogin, fakeProvider, promised, runtimeFor, tempDir, testConfig } from "./support.ts";
import { defined } from "@mrstreamer/core/defined";
import { ViewingRecord } from "@mrstreamer/core/viewing/service";
import type { WorkerRequest } from "../src/main/ondemand/protocol.ts";
import type { OnDemandStatus } from "@mrstreamer/contracts/ondemand";

/** The app's services on `dir`, a new data folder unless given one, as a start of the app has them. */
async function started(dir?: string) {
  const runtime = runtimeFor(mainLayer(testConfig(dir ?? (await tempDir()))));

  return {
    runtime,
    subscriptions: await promised(runtime, Subscriptions),
    titles: await promised(runtime, OnDemand),
    files: await promised(runtime, VerifiedFiles),
    settings: await promised(runtime, Settings),
  };
}

/** What each of `providers` was asked so far: its lists, title details and files. */
const asked = (...providers: FakeProvider[]) =>
  providers.flatMap((provider) => [
    provider.titleListRequests(),
    provider.detailRequests(),
    provider.fileRequests(),
  ]);

describe("current movie and series filters", { timeout: 20000 }, () => {
  it("ranks the whole filtered search before its page cap, counts both totals, and keeps companion versions", async () => {
    const provider = await fakeProvider({ titles: 1 });
    const other = await fakeProvider({ titles: 1, second: true });
    const seed = provider.titles.movies[0]!;

    const rows = Array.from({ length: 650 }, (_, index) => ({
      ...seed,
      id: 70000 + index,
      name: `Story ${index} HD (EN)`,
      tmdb: String(100000 + index),
      added: 1,
      adult: false,
    }));

    provider.serveTitles((all) => ({ ...all, movies: rows, series: [] }));
    other.serveTitles((all) => ({
      ...all,
      movies: rows.map((row, index) => ({
        ...row,
        name: index % 100 === 0 ? `Story ${index} 4K (FR)` : `Story ${index} HD (FR)`,
      })),
      series: [],
    }));
    const { subscriptions, titles } = await started();
    const first = await subscriptions.add(demoLogin(provider));
    const second = await subscriptions.add(demoLogin(other));
    await titles.refresh(first.id);
    await titles.refresh(second.id);

    const broad = await titles.searchKind("movie", "story", { quality: "hd", language: "fr" });
    expect(broad).toMatchObject({ total: 643, unfiltered: 650 });
    expect(broad.titles.map((title) => title.id)).toEqual(
      rows
        .filter((_, index) => index % 100 !== 0)
        .slice(0, 300)
        .map((row) => String(row.id)),
    );
    expect(broad.titles.every((title) => title.subscriptionId === second.id)).toBe(true);

    const sparse = await titles.searchKind("movie", "story", { quality: "4k", language: "fr" });
    expect(sparse).toMatchObject({ total: 7, unfiltered: 650 });
    expect(sparse.titles.map((title) => title.id)).toEqual([
      "70000",
      "70100",
      "70200",
      "70300",
      "70400",
      "70500",
      "70600",
    ]);
    expect(sparse.titles.every((title) => title.subscriptionId === second.id)).toBe(true);
    expect(sparse.titles.every((title) => title.versions.length === 2)).toBe(true);
    expect(sparse.titles[0]?.versions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ subscriptionId: first.id, id: "70000" }),
        expect.objectContaining({ subscriptionId: second.id, id: "70000" }),
      ]),
    );
    expect(await titles.searchKind("movie", "story", { quality: "sd" })).toEqual({
      titles: [],
      total: 0,
      unfiltered: 650,
    });
    expect(await titles.searchKind("movie", "missing", { quality: "hd" })).toEqual({
      titles: [],
      total: 0,
      unfiltered: 0,
    });
    expect([provider.detailRequests(), other.detailRequests()]).toEqual([0, 0]);
  });

  it("keeps complete choices for colliding provider IDs and variants, and drops a replaced file's observations", async () => {
    const provider = await fakeProvider({ titles: 1 });
    const other = await fakeProvider({ titles: 1, second: true });
    const seed = provider.titles.movies[0]!;

    let movies = [
      { ...seed, id: 70001, name: "Shared 4K (NL)", tmdb: "4567" },
      { ...seed, id: 70002, name: "Shared FHD (EN)", tmdb: "4567" },
      { ...seed, id: 70003, name: "No metadata", tmdb: "" },
      { ...seed, id: 70011, name: "Adult SD (PL)", tmdb: "", adult: true },
      { ...seed, id: 70005, name: "Category adult SD (FR)", tmdb: "", categoryId: "505" },
    ];

    provider.serveTitles((all) => ({ ...all, movies, series: [] }));
    other.serveTitles((all) => ({
      ...all,
      movies: [{ ...seed, id: 70001, name: "Shared HD (DE)", tmdb: "4567" }],
      series: [],
    }));
    const { runtime, subscriptions, titles, files, settings } = await started();

    try {
      const first = await subscriptions.add(demoLogin(provider));
      const second = await subscriptions.add(demoLogin(other));
      await titles.refresh(first.id);
      await titles.refresh(second.id);

      const choices = {
        genres: [],
        unknownRuntime: 2,
        qualities: ["4k", "full-hd", "hd", "unknown"],
        languages: ["de", "en", "nl", "unknown"],
        verified: [],
        files: 0,
      };

      expect(await titles.filterOptions("movie")).toEqual(choices);
      expect(await titles.filterOptions("series")).toEqual({
        genres: [],
        unknownRuntime: 0,
        qualities: [],
        languages: [],
        verified: [],
        files: 0,
      });
      const [source] = await subscriptions.saved();

      if (!source) throw new Error("Expected saved subscription");
      const file = await titles.file({ kind: "movie", subscriptionId: first.id, id: "70001" });
      await files.remember(source.key, source.fileRevision, {
        kind: "movie",
        id: "70001",
        fileKey: "observed-file",
        listingKey: file.listingKey,
        audio: ["en", null],
        subtitles: ["nl"],
      });

      const observed = {
        ...choices,
        verified: [
          { kind: "audio", language: "en" },
          { kind: "audio", language: "unknown" },
          { kind: "subtitles", language: "nl" },
        ],
        files: 1,
      };

      expect(await titles.filterOptions("movie")).toEqual(observed);
      // Hints of titles for adults only once the viewer shows them, and they filter that row.
      const listedBefore = asked(provider);
      await settings.update({ adultTitles: true });
      expect(await titles.filterOptions("movie")).toEqual({
        ...observed,
        unknownRuntime: 4,
        qualities: ["4k", "full-hd", "hd", "sd", "unknown"],
        languages: ["de", "en", "fr", "nl", "pl", "unknown"],
      });
      expect(
        await titles.collection({
          kind: "movie",
          id: "adult",
          offset: 0,
          limit: 20,
          filters: { quality: "sd", language: "pl" },
        }),
      ).toMatchObject({ total: 1, titles: [{ id: "70011" }] });
      expect(asked(provider)).toEqual(listedBefore);
      await settings.update({ adultTitles: false });
      expect(await titles.filterOptions("movie")).toEqual(observed);
      expect(
        await titles.searchKind("movie", "shared", { quality: "hd", language: "de" }),
      ).toMatchObject({
        total: 1,
        titles: [
          {
            subscriptionId: second.id,
            id: "70001",
            versions: expect.arrayContaining([
              expect.objectContaining({ subscriptionId: first.id, id: "70001" }),
            ]),
          },
        ],
      });
      movies = movies.map((movie) => (movie.id === 70001 ? { ...movie, container: "mp4" } : movie));
      await titles.refresh(first.id);
      expect(await titles.filterOptions("movie")).toEqual(choices);
      const before = asked(provider, other);
      expect(await titles.filterOptions("movie")).toEqual(choices);
      expect(await titles.filterOptions("series")).toEqual({
        genres: [],
        unknownRuntime: 0,
        qualities: [],
        languages: [],
        verified: [],
        files: 0,
      });
      expect(asked(provider, other)).toEqual(before);
    } finally {
      await runtime.dispose();
    }
  });

  it("offers empty choices while lists load or fail, then preserves the accepted lists after a failed refresh", async () => {
    const provider = await fakeProvider({ titles: 1 });
    const seed = provider.titles.movies[0]!;
    provider.serveTitles((all) => ({
      ...all,
      movies: [{ ...seed, name: "Loading HD (EN)", tmdb: "" }],
      series: [],
    }));
    const { runtime, subscriptions, titles } = await started();

    try {
      const saved = await subscriptions.add(demoLogin(provider));

      const empty = {
        genres: [],
        unknownRuntime: 0,
        qualities: [],
        languages: [],
        verified: [],
        files: 0,
      };

      expect(await titles.filterOptions("movie")).toEqual(empty);
      const held = provider.hold("titles");
      const refresh = titles.refresh(saved.id);
      await held.arrived;

      try {
        expect(await titles.filterOptions("movie")).toEqual(empty);
        expect(await titles.filterOptions("series")).toEqual(empty);
      } finally {
        held.release();
      }

      await refresh;

      const loaded = {
        genres: [],
        unknownRuntime: 1,
        qualities: ["hd"],
        languages: ["en"],
        verified: [],
        files: 0,
      };

      expect(await titles.filterOptions("movie")).toEqual(loaded);
      provider.failTitles(503);
      await expect(titles.refresh(saved.id)).rejects.toThrow();
      expect(await titles.filterOptions("movie")).toEqual(loaded);
      expect(await titles.filterOptions("series")).toEqual(empty);
    } finally {
      await runtime.dispose();
    }
  });

  it("uses the refreshed series name for episode hints when its details reopen", async () => {
    const provider = await fakeProvider({ titles: 2 });
    const seed = provider.titles.series[0]!;
    let series = [{ ...seed, name: "Hint sample 4K (NL)" }];
    provider.serveTitles((all) => ({ ...all, movies: [], series }));
    const { runtime, subscriptions, titles } = await started();

    try {
      const saved = await subscriptions.add(demoLogin(provider));
      const target = { subscriptionId: saved.id, id: String(seed.id) };
      await titles.refresh(saved.id);
      await titles.details("series", target);
      expect(await titles.filterOptions("series")).toMatchObject({
        qualities: ["4k"],
        languages: ["nl"],
      });
      series = [{ ...seed, name: "Hint sample HD (EN)" }];
      await titles.refresh(saved.id);
      await titles.details("series", target);
      const before = asked(provider);
      expect(await titles.filterOptions("series")).toMatchObject({
        qualities: ["hd"],
        languages: ["en"],
      });
      expect(await titles.searchKind("series", "hint", { language: "nl" })).toMatchObject({
        total: 0,
      });
      expect(
        await titles.searchKind("series", "hint", { quality: "hd", language: "en" }),
      ).toMatchObject({
        total: 1,
      });
      expect(asked(provider)).toEqual(before);
    } finally {
      await runtime.dispose();
    }
  });
  it("filters all 4K versions while retaining every menu alternative and excluding matching HD files", async () => {
    const provider = await fakeProvider({ titles: 1 });
    const seed = provider.titles.movies[0]!;
    provider.serveTitles((all) => ({
      ...all,
      series: [],
      movies: [
        { ...seed, id: 71001, name: "Harbour 4K (EN)", tmdb: "4567", adult: false },
        { ...seed, id: 71002, name: "Harbour 4K (NL)", tmdb: "4567", adult: false },
        { ...seed, id: 71003, name: "Harbour HD (NL)", tmdb: "4567", adult: false },
      ],
    }));
    const { subscriptions, titles, files } = await started();
    const saved = await subscriptions.add(demoLogin(provider));
    await titles.refresh(saved.id);
    const [source] = await subscriptions.saved();

    if (!source) throw new Error("Expected saved subscription");

    for (const [id, audio] of [
      ["71001", ["en"]],
      ["71002", ["nl"]],
      ["71003", ["nl", "de"]],
    ] as const) {
      const file = await titles.file({ kind: "movie", subscriptionId: saved.id, id });
      await files.remember(source.key, source.fileRevision, {
        kind: "movie",
        id,
        fileKey: id,
        listingKey: file.listingKey,
        audio: [...audio],
        subtitles: [],
      });
    }

    const before = asked(provider);

    const collection = (filters?: Parameters<typeof titles.collection>[0]["filters"]) =>
      titles.collection({
        kind: "movie",
        id: "4k",
        offset: 0,
        limit: 20,
        ...defined({ filters }),
      });

    expect((await collection()).titles[0]?.id).toBe("71001");
    const dutch = await collection({ language: "nl", verified: { kind: "audio", language: "nl" } });
    expect(dutch).toMatchObject({
      total: 1,
      unfiltered: 1,
      titles: [
        {
          id: "71002",
          versions: expect.arrayContaining([
            expect.objectContaining({ id: "71001" }),
            expect.objectContaining({ id: "71002" }),
            expect.objectContaining({ id: "71003" }),
          ]),
        },
      ],
    });
    expect(await collection({ language: "nl", quality: "hd" })).toMatchObject({
      total: 0,
      titles: [],
    });
    expect(
      await collection({ language: "nl", verified: { kind: "audio", language: "de" } }),
    ).toMatchObject({ total: 0, titles: [] });
    expect(asked(provider)).toEqual(before);
  });

  it("filters one actual version, remembers read tracks across restart and rejects removed files without fetching", async () => {
    const dir = await tempDir();
    const provider = await fakeProvider({ titles: 2 });
    const seed = provider.titles.movies[0]!;

    let movies = [
      { ...seed, id: 70001, name: "Filter sample 4K (NL)", tmdb: "4567", adult: false },
      { ...seed, id: 70002, name: "Filter sample HD (EN)", tmdb: "4567", adult: false },
    ];

    provider.serveTitles((all) => ({ ...all, movies, series: [] }));
    let app = await started(dir);
    const subscription = await app.subscriptions.add(demoLogin(provider));
    expect((await app.titles.filterOptions("movie")).qualities).toEqual([]);
    expect(provider.titleListRequests()).toBe(0);
    await app.titles.refresh(subscription.id);
    const [source] = await app.subscriptions.saved();

    if (!source) throw new Error("Expected saved subscription");
    await app.files.remember(source.key, source.fileRevision, {
      kind: "movie",
      id: "70001",
      fileKey: "exact-file",
      listingKey: (await app.titles.file({ kind: "movie", subscriptionId: source.id, id: "70001" }))
        .listingKey,
      audio: ["en"],
      subtitles: ["nl"],
    });
    const before = asked(provider);
    expect(
      await app.titles.collection({
        kind: "movie",
        id: "all",
        offset: 0,
        limit: 20,
        filters: { quality: "4k", language: "en", verified: { kind: "audio", language: "en" } },
      }),
    ).toMatchObject({ total: 0, unfiltered: 1, titles: [] });

    const matched = await app.titles.searchKind("movie", "sample", {
      quality: "4k",
      language: "nl",
      verified: { kind: "audio", language: "en" },
    });

    expect(matched).toMatchObject({
      total: 1,
      unfiltered: 1,
      titles: [
        {
          id: "70001",
          versions: expect.arrayContaining([
            expect.objectContaining({ subscriptionId: source.id, id: "70002", tags: ["EN", "HD"] }),
          ]),
        },
      ],
    });
    expect(await app.titles.filterOptions("movie")).toMatchObject({
      files: 1,
      verified: expect.arrayContaining([
        { kind: "audio", language: "en" },
        { kind: "subtitles", language: "nl" },
      ]),
    });
    expect(await app.titles.filterOptions("series")).toMatchObject({ files: 0, verified: [] });
    expect(asked(provider)).toEqual(before);
    await app.runtime.dispose();
    app = await started(dir);
    expect(
      (
        await app.titles.searchKind("movie", "sample", {
          verified: { kind: "audio", language: "en" },
        })
      ).titles[0]?.id,
    ).toBe("70001");
    movies = movies.slice(1);
    await app.titles.refresh(source.id);
    expect(await app.titles.filterOptions("movie")).toMatchObject({ files: 0, verified: [] });
    expect(
      (
        await app.titles.searchKind("movie", "sample", {
          verified: { kind: "audio", language: "en" },
        })
      ).total,
    ).toBe(0);
    expect(
      (
        await app.titles.searchKind("movie", "sample", {
          verified: { kind: "audio", language: "unknown" },
        })
      ).total,
    ).toBe(0);
    await app.runtime.dispose();
  });

  it("counts only observed episode track languages and revalidates remembered facts only against current opened series details", async () => {
    const dir = await tempDir();
    const provider = await fakeProvider({ titles: 2 });
    let series = [provider.titles.series[0]!];
    provider.serveTitles((all) => ({ ...all, movies: [], series }));
    let app = await started(dir);
    const subscription = await app.subscriptions.add(demoLogin(provider));
    await app.titles.refresh(subscription.id);
    const [source] = await app.subscriptions.saved();

    if (!source) throw new Error("Expected saved subscription");

    const details = await app.titles.details("series", {
      subscriptionId: source.id,
      id: String(series[0]!.id),
    });

    if (details.kind !== "series") throw new Error("Expected series details");
    const first = details.seasons[0]!.episodes[0]!;

    const file = await app.titles.file({
      kind: "episode",
      subscriptionId: source.id,
      id: first.id,
      seriesId: first.seriesId,
      season: first.season,
      episode: first.number,
    });

    await app.files.remember(source.key, source.fileRevision, {
      kind: "episode",
      id: first.id,
      seriesId: first.seriesId,
      fileKey: "episode-source",
      listingKey: file.listingKey,
      audio: ["en", null],
      subtitles: ["nl"],
    });
    const before = asked(provider);

    const observed = async () => {
      const [title] = await app.titles.titles("series", [
        { subscriptionId: source.id, id: first.seriesId },
      ]);

      return title?.versions.find(
        (version) => version.subscriptionId === source.id && version.id === first.seriesId,
      )?.observed;
    };

    const tracks = { files: 1, audio: ["en", null], subtitles: ["nl"] };
    expect(await observed()).toEqual(tracks);
    expect(await app.titles.filterOptions("series")).toMatchObject({
      files: 1,
      verified: [
        { kind: "audio", language: "en" },
        { kind: "audio", language: "unknown" },
        { kind: "subtitles", language: "nl" },
      ],
    });
    expect(
      (
        await app.titles.searchKind("series", "formats", {
          verified: { kind: "audio", language: "en" },
        })
      ).total,
    ).toBe(1);
    expect(
      (
        await app.titles.searchKind("series", "formats", {
          verified: { kind: "audio", language: "unknown" },
        })
      ).total,
    ).toBe(1);
    expect(
      (
        await app.titles.searchKind("series", "formats", {
          verified: { kind: "subtitles", language: "unknown" },
        })
      ).total,
    ).toBe(0);
    expect(asked(provider)).toEqual(before);
    await app.runtime.dispose();
    app = await started(dir);
    expect(await observed()).toBeUndefined();
    expect(await app.titles.filterOptions("series")).toMatchObject({ files: 0, verified: [] });
    await app.titles.details("series", { subscriptionId: source.id, id: first.seriesId });
    expect(await app.titles.filterOptions("series")).toMatchObject({ files: 1 });
    expect(await observed()).toEqual(tracks);
    series = series.map((listed) => ({
      ...listed,
      seasons: listed.seasons.map((episodes) =>
        episodes.filter((episode) => String(episode.id) !== first.id),
      ),
    }));
    await app.titles.refresh(source.id);
    expect(await observed()).toBeUndefined();
    expect(await app.titles.filterOptions("series")).toMatchObject({ files: 0, verified: [] });
    await app.titles.details("series", { subscriptionId: source.id, id: first.seriesId });
    expect(await observed()).toBeUndefined();
    expect(
      (
        await app.titles.searchKind("series", "formats", {
          verified: { kind: "audio", language: "en" },
        })
      ).total,
    ).toBe(0);
    await app.runtime.dispose();
  });
});

it("uses only current loaded movie runtime while filtering without requesting details or files", async () => {
  const provider = await fakeProvider({ titles: 1 });
  const app = await started();
  const source = await app.subscriptions.add(demoLogin(provider));
  await app.titles.refresh(source.id);

  const query = {
    kind: "movie" as const,
    id: "all" as const,
    offset: 0,
    limit: 48,
    filters: { runtime: { min: 6000, max: 6000 } },
  };

  const before = asked(provider);
  expect((await app.titles.collection(query)).total).toBe(0);
  expect(asked(provider)).toEqual(before);
  const all = await app.titles.collection({ ...query, filters: {} });
  const first = all.titles[0]!;
  await app.titles.details("movie", { subscriptionId: source.id, id: first.id });
  const loaded = asked(provider);
  expect((await app.titles.collection(query)).titles.map((title) => title.id)).toEqual([first.id]);
  expect(asked(provider)).toEqual(loaded);
  await app.titles.refresh(source.id);
  expect((await app.titles.collection(query)).total).toBe(0);
});

it("filters watched movies using only the admitted profile record", async () => {
  const provider = await fakeProvider({ titles: 1 });
  const app = await started();
  const source = await app.subscriptions.add(demoLogin(provider));
  await app.titles.refresh(source.id);
  const sessions = await app.runtime.runPromise(ProfileSessions);
  const admission = await app.runtime.runPromise(sessions.admit);
  const onDemand = await app.runtime.runPromise(OnDemand);
  const query = { kind: "movie" as const, id: "all" as const, offset: 0, limit: 48 };
  const all = await app.titles.collection(query);
  const first = all.titles[0]!;
  await app.runtime.runPromise(
    admission.run(
      admission.services.viewing.recordProgress(
        "watch-movie",
        { kind: "movie", subscriptionId: source.id, id: first.id },
        5999,
        6000,
        Date.now(),
      ),
    ),
  );
  const before = asked(provider);

  const watched = await app.runtime.runPromise(
    admission.run(
      Effect.provideService(
        onDemand.collection({ ...query, filters: { watched: "watched" } }),
        CollectionsStore,
        {
          read: Effect.fail(new Failed({ error: { kind: "unexpected", detail: "Store refused" } })),
          change: () => Effect.void,
          erase: () => Effect.void,
        },
      ),
    ),
  );

  expect(watched.titles.map((title) => title.id)).toEqual([first.id]);

  const unwatched = await app.runtime.runPromise(
    admission.run(onDemand.collection({ ...query, filters: { watched: "unwatched" } })),
  );

  expect(unwatched.titles.some((title) => title.id === first.id)).toBe(false);
  expect(asked(provider)).toEqual(before);
});

it("counts a movie as in progress only after the public started threshold", async () => {
  const provider = await fakeProvider({ titles: 1 });
  const app = await started();
  const source = await app.subscriptions.add(demoLogin(provider));
  await app.titles.refresh(source.id);
  const sessions = await app.runtime.runPromise(ProfileSessions);
  const admission = await app.runtime.runPromise(sessions.admit);
  const onDemand = await app.runtime.runPromise(OnDemand);

  const query = {
    kind: "movie" as const,
    id: "all" as const,
    offset: 0,
    limit: 48,
    filters: { watched: "in-progress" as const },
  };

  const first = (await app.titles.collection({ ...query, filters: {} })).titles[0]!;

  for (const [position, total] of [
    [5, 0],
    [120, 1],
  ] as const) {
    await app.runtime.runPromise(
      admission.run(
        admission.services.viewing.recordProgress(
          `sample-${position}`,
          { kind: "movie", subscriptionId: source.id, id: first.id },
          position,
          6000,
          Date.now(),
        ),
      ),
    );
    expect((await app.runtime.runPromise(admission.run(onDemand.collection(query)))).total).toBe(
      total,
    );
  }
});

it("includes manual episode marks only on currently loaded exact series files", async () => {
  const provider = await fakeProvider({ titles: 1 });
  const app = await started();
  const source = await app.subscriptions.add(demoLogin(provider));
  await app.titles.refresh(source.id);
  const seriesId = String(provider.titles.series[0]!.id);
  const details = await app.titles.details("series", { subscriptionId: source.id, id: seriesId });

  if (details.kind !== "series") throw new Error("Expected series");
  const first = details.seasons[0]!.episodes[0]!;
  const sessions = await app.runtime.runPromise(ProfileSessions);
  const admission = await app.runtime.runPromise(sessions.admit);
  const onDemand = await app.runtime.runPromise(OnDemand);
  await app.runtime.runPromise(
    admission.run(
      admission.services.viewing.markEpisode(
        "mark",
        {
          kind: "episode",
          subscriptionId: source.id,
          id: first.id,
          seriesId: first.seriesId,
          season: first.season,
          episode: first.number,
        },
        true,
      ),
    ),
  );
  const before = asked(provider);
  expect(
    (
      await app.runtime.runPromise(
        admission.run(
          onDemand.collection({
            kind: "series",
            id: "all",
            offset: 0,
            limit: 48,
            filters: { watched: "watched" },
          }),
        ),
      )
    ).titles.map((title) => title.id),
  ).toContain(seriesId);
  expect(asked(provider)).toEqual(before);
});

it("lets a newer alternate episode play override its mark without counting unloaded marks", async () => {
  const provider = await fakeProvider({ titles: 1 });
  provider.serveTitles((all) => ({
    ...all,
    series: all.series.map((series) => ({
      ...series,
      seasons: series.seasons.map((episodes, index) =>
        index === 0
          ? [
              { ...episodes[0]!, number: 1 },
              { ...episodes[0]!, id: 987654, number: 1 },
            ]
          : episodes,
      ),
    })),
  }));
  const app = await started();

  try {
    const source = await app.subscriptions.add(demoLogin(provider));
    await app.titles.refresh(source.id);
    const seriesId = String(provider.titles.series[0]!.id);
    const sessions = await app.runtime.runPromise(ProfileSessions);
    const admission = await app.runtime.runPromise(sessions.admit);
    const onDemand = await app.runtime.runPromise(OnDemand);

    const title = {
      kind: "episode" as const,
      subscriptionId: source.id,
      id: String(provider.titles.series[0]!.seasons[0]![0]!.id),
      seriesId,
      season: 1,
      episode: 1,
    };

    const run = <A>(effect: import("effect/Effect").Effect<A, unknown>) =>
      app.runtime.runPromise(admission.run(effect));

    await run(admission.services.viewing.markEpisode("mark", title, true));
    await app.titles.refresh(source.id);
    const query = { kind: "series" as const, id: "all" as const, offset: 0, limit: 48 };
    expect(
      (await run(onDemand.collection({ ...query, filters: { watched: "watched" } }))).total,
    ).toBe(0);
    await app.titles.details("series", { subscriptionId: source.id, id: seriesId });
    expect(
      (await run(onDemand.collection({ ...query, filters: { watched: "watched" } }))).total,
    ).toBe(1);
    await run(
      admission.services.viewing.recordProgress(
        "alternate",
        { ...title, id: "987654" },
        600,
        2700,
        Date.now() + 1000,
      ),
    );
    expect(
      (await run(onDemand.collection({ ...query, filters: { watched: "watched" } }))).total,
    ).toBe(0);
    expect(
      (await run(onDemand.collection({ ...query, filters: { watched: "in-progress" } }))).total,
    ).toBe(1);
  } finally {
    await app.runtime.dispose();
  }
});

it("applies standing exact film marks to discovery and saved smart matches, then restores progress on Undo or replay", async () => {
  const provider = await fakeProvider({ titles: 1 });
  const other = await fakeProvider({ titles: 1 });

  for (const each of [provider, other])
    each.serveTitles((all) => ({ ...all, movies: [all.movies[0]!], series: [] }));
  const app = await started();
  const source = await app.subscriptions.add(demoLogin(provider));
  const second = await app.subscriptions.add(demoLogin(other));
  await app.titles.refresh(source.id);
  await app.titles.refresh(second.id);
  const sessions = await app.runtime.runPromise(ProfileSessions);
  const admission = await app.runtime.runPromise(sessions.admit);

  const run = <A>(effect: Effect.Effect<A, unknown>) =>
    app.runtime.runPromise(
      admission.run(
        effect.pipe(Effect.provideService(CollectionCurrent, { check: admission.current })),
      ),
    );

  const record = admission.services.viewing;
  const collections = admission.services.collections;
  const onDemand = await app.runtime.runPromise(OnDemand);
  const query = { kind: "movie" as const, id: "all" as const, offset: 0, limit: 48 };
  const first = (await app.titles.collection(query)).titles[0]!;
  const movie = { subscriptionId: source.id, id: first.id };
  const scope = { kind: "film" as const, versions: [movie] };
  await run(
    collections.change({
      kind: "create",
      id: "watched",
      name: "Watched",
      rules: {
        kind: "movie",
        filters: { watched: "watched", sourceIds: [source.id] },
      },
    }),
  );

  const total = async (watched: "watched" | "unwatched" | "in-progress", sourceId = source.id) =>
    (await run(onDemand.collection({ ...query, filters: { watched, sourceIds: [sourceId] } })))
      .total;

  const smart = async () => (await run(collections.page("watched", 0, 48))).total;
  expect(await smart()).toBe(0);
  const marked = await run(record.markTitles("watched", scope, true));
  expect(await total("watched")).toBe(1);
  expect(await total("unwatched")).toBe(0);
  expect(await total("watched", second.id)).toBe(0);
  expect(await smart()).toBe(1);
  await run(record.undoMarks("undo", marked.made));
  expect(await total("watched")).toBe(0);
  expect(await smart()).toBe(0);
  await run(record.recordProgress("finished", { kind: "movie", ...movie }, 5999, 6000, 1));
  const unmarked = await run(record.markTitles("unwatched", scope, false));
  expect(await total("watched")).toBe(0);
  expect(await total("unwatched")).toBe(1);
  expect(await smart()).toBe(0);
  await run(record.undoMarks("undo-unwatched", unmarked.made));
  expect(await total("watched")).toBe(1);
  expect(await smart()).toBe(1);
  await run(record.markTitles("watched-again", scope, true));
  await run(
    record.recordProgress("replay", { kind: "movie", ...movie }, 180, 6000, Date.now() + 10000),
  );
  expect(await total("watched")).toBe(0);
  expect(await total("in-progress")).toBe(1);
  expect(await smart()).toBe(0);
});

it("shares standing film state within a subscription while keeping quality/language conjunction exact in discovery and smart collections", async () => {
  const provider = await fakeProvider({ titles: 1 });
  const seed = provider.titles.movies[0]!;
  provider.serveTitles((all) => ({
    ...all,
    movies: [
      { ...seed, id: 70001, name: "Shared HD (EN)", tmdb: "4567" },
      { ...seed, id: 70002, name: "Shared 4K (FR)", tmdb: "4567" },
    ],
    series: [],
  }));
  const app = await started();
  const source = await app.subscriptions.add(demoLogin(provider));
  await app.titles.refresh(source.id);
  const sessions = await app.runtime.runPromise(ProfileSessions);
  const admission = await app.runtime.runPromise(sessions.admit);
  const onDemand = await app.runtime.runPromise(OnDemand);
  const collections = admission.services.collections;
  const record = admission.services.viewing;

  const run = <A>(effect: import("effect/Effect").Effect<A, unknown>) =>
    app.runtime.runPromise(
      admission.run(
        effect.pipe(Effect.provideService(CollectionCurrent, { check: admission.current })),
      ),
    );

  const hd = { subscriptionId: source.id, id: "70001" };
  const uhd = { subscriptionId: source.id, id: "70002" };

  const filters = {
    watched: "watched" as const,
    quality: "4k" as const,
    language: "fr",
    sourceIds: [source.id],
  };

  const query = { kind: "movie" as const, id: "all" as const, offset: 0, limit: 48 };
  await run(
    collections.change({
      kind: "create",
      id: "watched-sibling",
      name: "Watched sibling",
      rules: { kind: "movie", filters },
    }),
  );
  const total = async () => (await run(onDemand.collection({ ...query, filters }))).total;
  const smart = async () => (await run(collections.page("watched-sibling", 0, 48))).total;
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
  await run(record.markTitles("both", { kind: "film", versions: [hd, uhd] }, true));
  expect(await total()).toBe(1);
  expect(await smart()).toBe(1);
  vi.setSystemTime(Date.now() + 60000);
  await run(record.recordProgress("replay-hd", { kind: "movie", ...hd }, 180, 6000, Date.now()));
  expect(await total()).toBe(0);
  expect(await smart()).toBe(0);
  expect(
    (
      await run(
        onDemand.collection({
          ...query,
          filters: { watched: "in-progress", quality: "4k", language: "fr" },
        }),
      )
    ).total,
  ).toBe(0);
  expect(
    (
      await run(
        onDemand.collection({
          ...query,
          filters: { watched: "in-progress", quality: "hd", language: "en" },
        }),
      )
    ).total,
  ).toBe(1);
  vi.setSystemTime(Date.now() + 60000);
  await run(record.markTitles("clear-sibling", { kind: "film", versions: [uhd] }, false));
  vi.setSystemTime(Date.now() + 60000);
  await run(record.markTitles("both-again", { kind: "film", versions: [hd, uhd] }, true));
  expect(await total()).toBe(1);
  // A later revision wins even when the clock has not advanced since marking both versions.
  await run(record.markTitles("history-unwatched", { kind: "film", versions: [uhd] }, false));
  expect(await total()).toBe(0);
  expect(await smart()).toBe(0);
  expect(
    (await run(onDemand.collection({ ...query, filters: { quality: "4k", language: "en" } })))
      .total,
  ).toBe(0);
});

it("keeps healthy filterOptions usable on a cold verified_files failure, reports localized verified errors, and recovers in the same run", async () => {
  const provider = await fakeProvider({ titles: 1 });
  const seed = provider.titles.movies[0]!;
  provider.serveTitles((all) => ({
    ...all,
    movies: [{ ...seed, id: 70001, name: "Verified Probe HD (EN)", tmdb: "" }],
    series: [],
  }));
  const dir = await tempDir();

  // Seed an incompatible verified_files schema BEFORE launch so VerifiedFiles fails to prepare at startup.
  const brokenDb = new DatabaseSync(join(dir, "mrstreamer.db"));

  try {
    brokenDb.exec("create table verified_files (bad integer)");
  } finally {
    brokenDb.close();
  }

  const app = await started(dir);
  onTestFinished(() => setLanguage({ locale: "en-US", formats: "en-US" }));

  try {
    const saved = await app.subscriptions.add(demoLogin(provider));
    await app.titles.refresh(saved.id);

    // filterOptions keeps healthy quality/language options while flagging only verifiedError with a localized message.
    expect(await app.titles.filterOptions("movie")).toEqual({
      genres: [],
      unknownRuntime: 1,
      qualities: ["hd"],
      languages: ["en"],
      verified: [],
      files: 0,
      verifiedError: { kind: "unexpected", detail: "Verified tracks couldn't be read." },
    });

    // Verified filters fail with the localized message (no raw SQLite text).
    await expect(
      app.titles.collection({
        kind: "movie",
        id: "all",
        offset: 0,
        limit: 20,
        filters: { verified: { kind: "audio", language: "en" } },
      }),
    ).rejects.toMatchObject({
      error: { kind: "unexpected", detail: "Verified tracks couldn't be read." },
    });

    await expect(
      app.titles.searchKind("movie", "verified", {
        verified: { kind: "audio", language: "en" },
      }),
    ).rejects.toMatchObject({
      error: { kind: "unexpected", detail: "Verified tracks couldn't be read." },
    });

    // Non-verified filters remain fully functional.
    expect(
      await app.titles.collection({
        kind: "movie",
        id: "all",
        offset: 0,
        limit: 20,
        filters: { quality: "hd" },
      }),
    ).toMatchObject({ total: 1 });

    // Repairing the table allows retrying in the SAME run without restarting.
    const repairDb = new DatabaseSync(join(dir, "mrstreamer.db"));

    try {
      repairDb.exec("drop table verified_files");
    } finally {
      repairDb.close();
    }

    const recovered = await app.titles.filterOptions("movie");
    expect(recovered.verifiedError).toBeUndefined();
    expect(recovered.qualities).toEqual(["hd"]);

    const [source] = await app.subscriptions.saved();
    const file = await app.titles.file({ kind: "movie", subscriptionId: saved.id, id: "70001" });
    await app.files.remember(source!.key, source!.fileRevision, {
      kind: "movie",
      id: "70001",
      fileKey: "probe-1",
      listingKey: file.listingKey,
      audio: ["en"],
      subtitles: [],
    });

    expect(await app.titles.filterOptions("movie")).toMatchObject({
      verified: [{ kind: "audio", language: "en" }],
      files: 1,
    });
    expect(
      await app.titles.collection({
        kind: "movie",
        id: "all",
        offset: 0,
        limit: 20,
        filters: { verified: { kind: "audio", language: "en" } },
      }),
    ).toMatchObject({ total: 1 });

    // Dropping verified_files after healthy startup is not silently recreated on read, and localizes in the active language.
    const dropDb = new DatabaseSync(join(dir, "mrstreamer.db"));

    try {
      dropDb.exec("drop table verified_files");
    } finally {
      dropDb.close();
    }

    setLanguage({ locale: "fr-FR", formats: "fr-FR" });
    expect((await app.titles.filterOptions("movie")).verifiedError).toEqual({
      kind: "unexpected",
      detail: "Impossible de lire les pistes vérifiées.",
    });
  } finally {
    await app.runtime.dispose();
  }
});

it("reopens mrstreamer.db in the same run when a cold launch database open failed", async () => {
  const dir = await tempDir();
  // Block mrstreamer.db with a directory so Database fails to open at launch.
  const dbPath = join(dir, "mrstreamer.db");
  await mkdir(dbPath, { recursive: true });
  const app = await started(dir);

  try {
    await expect(app.files.read("account", "stamp")).rejects.toMatchObject({
      error: { kind: "unexpected", detail: "Verified tracks couldn't be read." },
    });

    await rm(dbPath, { recursive: true, force: true });
    expect(await app.files.read("account", "stamp")).toEqual([]);
  } finally {
    await app.runtime.dispose();
  }
});

/**
 * The app with every request to its catalogue worker noted, which can lose the lists it never
 * saved between two of them.
 */
async function recorded() {
  const dataDir = await tempDir();
  const config = testConfig(dataDir);
  const requests: WorkerRequest[] = [];
  let answers = Infinity;

  let restoring: {
    readonly after: string;
    readonly restore: () => Promise<OnDemandStatus>;
  } | null = null;

  const runtime = runtimeFor(
    mainLayer({
      ...config,
      profiles: {
        consent: { read: Effect.succeed(true), write: () => Effect.void },
        stopInteractive: () => Effect.void,
      },
      catalogueWorker: (setup) => {
        const worker = config.catalogueWorker(setup);
        const send = worker.postMessage.bind(worker);
        const emit = worker.emit.bind(worker);
        let deliver: (() => void) | null = null;

        worker.postMessage = (value: WorkerRequest, transfers) => {
          requests.push(value);
          send(value, transfers);
        };

        // The answer that loses the lists arrives once the worker is gone and can save nothing.
        worker.emit = (event: string | symbol, ...args: unknown[]) => {
          if (event === "message" && "id" in (args[0] as object)) {
            const { id } = args[0] as { readonly id: number };

            if (--answers === 0) {
              // Node drops these listeners before "exit".
              const listeners = worker.listeners("message");
              deliver = () => listeners.forEach((listen) => listen.call(worker, args[0]));
              void worker.terminate();

              return true;
            }

            const { after, restore } = restoring ?? {};

            // The lists are back before this answer is read, so what asks next finds them.
            if (restore && requests.some((each) => each.id === id && each.method === after)) {
              restoring = null;
              void restore().then(() => emit(event, ...args));

              return true;
            }
          }

          if (event === "exit" && deliver) {
            for (const request of requests)
              if ("owners" in request.args)
                for (const { dir } of request.args.owners)
                  rmSync(join(dir, "ondemand.json.gz"), { force: true });
            deliver();
          }

          return emit(event, ...args);
        };

        return worker;
      },
    }),
  );

  return {
    dataDir,
    runtime,
    requests,
    subscriptions: await promised(runtime, Subscriptions),
    titles: await promised(runtime, OnDemand),
    settings: await promised(runtime, Settings),
    onDemand: await runtime.runPromise(OnDemand),
    sessions: await runtime.runPromise(ProfileSessions),
    /** Whether any request so far was for every title of a kind at once. */
    askedFullList: () =>
      requests.some(
        ({ method, args }) => method === "collection" && args.limit === Number.MAX_SAFE_INTEGER,
      ),
    /**
     * Runs `query` again, losing the unsaved lists right before the last thing it asks for, or
     * before it asks for `method`, whose answer then waits for `restore`.
     */
    losingLists: async <A>(
      query: () => Promise<A>,
      lost?: { readonly method: string; readonly restore: () => Promise<OnDemandStatus> },
    ) => {
      requests.length = 0;
      await query();
      const at = lost ? requests.findIndex(({ method }) => method === lost.method) : -1;
      answers = lost ? at : requests.length - 1;
      restoring = lost ? { after: lost.method, restore: lost.restore } : null;

      return query();
    },
  };
}

describe("watched series filter", () => {
  const query = { kind: "series" as const, id: "all" as const, offset: 0, limit: 48 };
  const states = ["watched", "in-progress", "unwatched"] as const;

  /** A series by its name, its TMDB id and whether the provider marks it for adults. */
  interface Listed {
    readonly name: string;
    readonly tmdb?: string;
    readonly adult?: true;
  }

  /** The app on providers that each list their own `names`: see `listing`. */
  const watching = (...names: readonly (readonly string[])[]) =>
    listing(...names.map((listed) => listed.map((name) => ({ name }))));

  /** The app on providers that each list their own `rows` under the same provider ids from 80001. */
  async function listing(...rows: readonly (readonly Listed[])[]) {
    const app = await recorded();
    const { subscriptions, titles } = app;
    const sources: string[] = [];

    for (const [at, listed] of rows.entries()) {
      const provider = await fakeProvider({ titles: 1, second: at > 0 });
      const seed = provider.titles.series[0]!;
      const episode = seed.seasons[0]![0]!;
      provider.serveTitles((all) => ({
        ...all,
        movies: [],
        series: listed.map((row, index) => ({
          ...seed,
          id: 80001 + index,
          tmdb: "",
          adult: false,
          ...row,
          seasons: [
            [1, 2].map((number) => ({ ...episode, id: 810000 + index * 10 + number, number })),
          ],
        })),
      }));
      const { id } = await subscriptions.add(demoLogin(provider));
      await titles.refresh(id);
      sources.push(id);
    }

    const file = (source: string, series: number, number: number) => ({
      kind: "episode" as const,
      subscriptionId: source,
      id: String(810000 + (series - 80001) * 10 + number),
      seriesId: String(series),
      season: 1,
      episode: number,
    });

    const open = (source: string, series: number) =>
      titles.details("series", { subscriptionId: source, id: String(series) });

    return { ...app, sources, file, open };
  }

  it("matches nothing and never asks for the full series list while no series was opened", async () => {
    const app = await watching(["Alpha", "Bravo"]);
    const [source] = app.sources;
    const admission = await app.runtime.runPromise(app.sessions.admit);

    const run = <A>(effect: Effect.Effect<A, unknown>) =>
      app.runtime.runPromise(admission.run(effect));

    // A mark in the record doesn't count until its series' files are read.
    await run(admission.services.viewing.markEpisode("mark", app.file(source!, 80001, 1), true));
    await app.runtime.runPromise(app.onDemand.refresh(source!));

    for (const watched of states) {
      const filters = { watched };
      expect(await run(app.onDemand.collection({ ...query, filters }))).toMatchObject({
        total: 0,
        unfiltered: 2,
      });
      expect(await run(app.onDemand.searchKind("series", "alpha", filters))).toMatchObject({
        total: 0,
        unfiltered: 1,
      });
    }

    expect(app.askedFullList()).toBe(false);
    await app.open(source!, 80001);
    expect(
      await run(app.onDemand.collection({ ...query, filters: { watched: "watched" } })),
    ).toMatchObject({ total: 1, titles: [{ id: "80001" }] });
  });

  it("fails a search and a page instead of matching nothing when the lists were lost unsaved", async () => {
    const app = await watching(["Alpha", "Bravo"]);
    const admission = await app.runtime.runPromise(app.sessions.admit);
    const filters = { watched: "unwatched" as const };

    for (const ask of [
      () => admission.run(app.onDemand.searchKind("series", "alpha", filters)),
      () => admission.run(app.onDemand.collection({ ...query, filters })),
    ]) {
      const run = () => app.runtime.runPromise(ask());
      await expect(app.losingLists(run)).rejects.toMatchObject({
        error: { kind: "unexpected", detail: "Movies and series haven't loaded yet." },
      });
      // Trying again loads the lists once more.
      expect(await run()).toMatchObject({ total: 0 });
    }

    expect(app.askedFullList()).toBe(false);
  });

  it("keeps each opened series' own state when two subscriptions reuse the same provider ids", async () => {
    const app = await watching(["Alpha", "Bravo", "Charlie", "Delta"], ["Echo", "Foxtrot"]);
    const [first, second] = app.sources as [string, string];
    const admission = await app.runtime.runPromise(app.sessions.admit);
    const record = admission.services.viewing;

    const run = <A>(effect: Effect.Effect<A, unknown>) =>
      app.runtime.runPromise(admission.run(effect));

    for (const series of [80001, 80002, 80003]) await app.open(first, series);

    for (const series of [80001, 80002]) await app.open(second, series);

    // Alpha is watched whole, Bravo is started, Charlie is untouched and Delta stays unopened.
    for (const number of [1, 2])
      await run(record.markEpisode(`alpha-${number}`, app.file(first, 80001, number), true));
    await run(record.recordProgress("bravo", app.file(first, 80002, 1), 600, 2700, Date.now()));
    // Echo has Alpha's ids and only its second episode started; Foxtrot has Bravo's, one watched.
    await run(record.recordProgress("echo", app.file(second, 80001, 2), 600, 2700, Date.now()));
    await run(record.markEpisode("foxtrot", app.file(second, 80002, 2), true));

    const matches = async (watched: (typeof states)[number]) =>
      (await run(app.onDemand.collection({ ...query, filters: { watched } }))).titles
        .map((title) => title.name)
        .sort();

    expect(await matches("watched")).toEqual(["Alpha", "Foxtrot"]);
    expect(await matches("in-progress")).toEqual(["Bravo", "Echo"]);
    expect(await matches("unwatched")).toEqual(["Bravo", "Charlie", "Echo", "Foxtrot"]);
    expect(
      await run(app.onDemand.searchKind("series", "alpha", { watched: "watched" })),
    ).toMatchObject({ total: 1, unfiltered: 1 });
    // Only the opened series were looked up, however many the subscriptions list.
    expect(app.askedFullList()).toBe(false);
  });

  it("fails and can be tried again when the lists are lost before the opened series are looked up, though they are back right after", async () => {
    const app = await watching(["Alpha", "Bravo"]);
    const [source] = app.sources as [string];
    const admission = await app.runtime.runPromise(app.sessions.admit);
    await app.open(source, 80001);

    for (const number of [1, 2])
      await app.runtime.runPromise(
        admission.run(
          admission.services.viewing.markEpisode(
            `alpha-${number}`,
            app.file(source, 80001, number),
            true,
          ),
        ),
      );

    const filters = { watched: "unwatched" as const };

    for (const ask of [
      () => app.onDemand.collection({ ...query, filters }),
      () => app.onDemand.searchKind("series", "alpha", filters),
    ]) {
      const run = () => app.runtime.runPromise(admission.run(ask()));

      // Alpha is watched: an answer that lists it would have taken its lost lists for no record.
      await expect(
        app.losingLists(run, { method: "byIds", restore: () => app.titles.refresh(source) }),
      ).rejects.toMatchObject({
        error: { kind: "unexpected", detail: "Movies and series haven't loaded yet." },
      });
      await app.open(source, 80001);
      expect(await run()).toMatchObject({ total: 0 });
    }

    expect(app.askedFullList()).toBe(false);
  });

  it("reads the record once for each opened version of a series, and never for one marked for adults", async () => {
    const app = await listing([
      { name: "Shared HD (EN)", tmdb: "4567" },
      { name: "Shared 4K (FR)", tmdb: "4567" },
      { name: "Shared SD (DE)", tmdb: "4567" },
      { name: "Late show", adult: true },
    ]);

    const [source] = app.sources as [string];
    await app.settings.update({ adultTitles: true });
    const admission = await app.runtime.runPromise(app.sessions.admit);
    const record = admission.services.viewing;
    const lookups: string[] = [];

    const run = <A>(effect: Effect.Effect<A, unknown>) =>
      app.runtime.runPromise(admission.run(effect));

    for (const series of [80001, 80002, 80004]) await app.open(source, series);
    await run(record.markEpisode("late", app.file(source, 80004, 1), true));
    await run(record.recordProgress("shared", app.file(source, 80002, 1), 600, 2700, Date.now()));

    const total = async (id: "all" | "adult", watched: (typeof states)[number]) =>
      (
        await run(
          app.onDemand.collection({ ...query, id, filters: { watched } }).pipe(
            Effect.provideService(ViewingRecord, {
              ...record,
              episodes: (series) => {
                lookups.push(series.id);

                return record.episodes(series);
              },
            }),
          ),
        )
      ).total;

    expect(await total("all", "in-progress")).toBe(1);
    expect(lookups.toSorted()).toEqual(["80001", "80002"]);
    // As every collection does, the filter leaves what was watched of titles for adults unsaid.
    expect(await total("adult", "watched")).toBe(0);
    expect(await total("adult", "unwatched")).toBe(1);
    expect(lookups).not.toContain("80004");
    expect(app.askedFullList()).toBe(false);
  });

  it("never looks up a kids profile's record of an opened series it isn't approved for", async () => {
    const app = await watching(["Alpha", "Bravo"]);
    const [source] = app.sources;
    const run = app.runtime.runPromise;
    const adult = await run(app.sessions.active);
    const created = await run(app.sessions.create("Kids", adult));
    await run(
      app.sessions.setPolicy({
        current: adult,
        newPin: "1234",
        profiles: [
          {
            id: created.id,
            approved: [{ kind: "series", subscriptionId: source!, id: "80001" }],
          },
        ],
      }),
    );
    await run(app.sessions.switch(created.id, adult));
    // Opened in this session for the whole household, so the loaded files hold both series.
    await app.open(source!, 80001);
    await app.open(source!, 80002);
    const kid = await run(app.sessions.admit);
    const record = kid.services.viewing;
    const lookups: string[] = [];

    const matches = async (watched: (typeof states)[number]) =>
      (
        await run(
          kid.run(
            app.onDemand.collection({ ...query, filters: { watched } }).pipe(
              Effect.provideService(ViewingRecord, {
                ...record,
                episodes: (series) => {
                  lookups.push(series.id);

                  return record.episodes(series);
                },
              }),
            ),
          ),
        )
      ).titles.map((title) => title.id);

    expect(await matches("unwatched")).toEqual(["80001"]);
    expect(await matches("watched")).toEqual([]);
    expect(lookups).toEqual(["80001", "80001"]);
  });
});

/** A movie as the viewing record's rows name it. */
const movieRef = (id: string) => JSON.stringify({ kind: "movie", id });

/** A watched mark of the movie `id`, as its row keeps it. */
const markOf = (id: string) =>
  JSON.stringify({
    title: { kind: "movie", id },
    watched: true,
    at: Date.now(),
    revision: 1,
    undo: null,
  });

describe("watched movie filter", () => {
  const query = { kind: "movie" as const, id: "all" as const, offset: 0, limit: 48 };
  const states = ["watched", "in-progress", "unwatched"] as const;

  /** A movie by the provider's id and name; `adult` marks it so by its category. */
  interface Listed {
    readonly id: number;
    readonly name: string;
    readonly tmdb?: string;
    readonly adult?: true;
  }

  /** The app on providers that each list their own `rows`; one given none never answers with lists. */
  async function watching(...rows: readonly (readonly Listed[] | null)[]) {
    const app = await recorded();
    const sources: string[] = [];

    for (const [at, listed] of rows.entries()) {
      const provider = await fakeProvider({ titles: 1, second: at > 0 });
      const seed = provider.titles.movies[0]!;
      provider.serveTitles((all) => ({
        ...all,
        movies: (listed ?? []).map(({ adult, ...row }) => ({
          ...seed,
          tmdb: "",
          ...row,
          adult: adult ?? false,
          ...defined({ categoryId: adult ? "505" : undefined }),
        })),
        series: [],
      }));

      if (!listed) provider.failTitles(503);
      const { id } = await app.subscriptions.add(demoLogin(provider));

      if (listed) await app.titles.refresh(id);
      sources.push(id);
    }

    const admission = await app.runtime.runPromise(app.sessions.admit);
    const record = admission.services.viewing;
    let commands = 0;

    const run = <A>(effect: Effect.Effect<A, unknown>) =>
      app.runtime.runPromise(admission.run(effect));

    const movie = (source: string, id: number) => ({ subscriptionId: source, id: String(id) });

    return {
      ...app,
      sources,
      run,
      /** Plays a movie up to `position` of 6000 seconds, in a play begun at `since`. */
      play: (source: string, id: number, position: number, since = Date.now()) =>
        run(
          record.recordProgress(
            `play-${++commands}`,
            { kind: "movie", ...movie(source, id) },
            position,
            6000,
            since,
          ),
        ),
      mark: (source: string, id: number, watched: boolean) =>
        run(
          record.markTitles(
            `mark-${++commands}`,
            { kind: "film", versions: [movie(source, id)] },
            watched,
          ),
        ),
      /** The names a collection shows for each state, in the order of `states`. */
      matches: async (id: "all" | "adult" = "all") => {
        const found: string[][] = [];

        for (const watched of states)
          found.push(
            (await run(app.onDemand.collection({ ...query, id, filters: { watched } }))).titles
              .map((title) => title.name)
              .sort(),
          );

        return found;
      },
    };
  }

  it("matches played and marked movies of each subscription without asking for the full movie list", async () => {
    const app = await watching(
      [
        { id: 70001, name: "Alpha" },
        { id: 70002, name: "Bravo" },
        { id: 70003, name: "Charlie" },
        { id: 70004, name: "Delta HD (EN)", tmdb: "4567" },
        { id: 70005, name: "Delta 4K (FR)", tmdb: "4567" },
        { id: 70006, name: "Echo" },
      ],
      [
        { id: 70001, name: "Foxtrot" },
        { id: 70004, name: "Delta SD (DE)", tmdb: "4567" },
      ],
    );

    const [first, second] = app.sources as [string, string];
    await app.play(first, 70001, 5999);
    await app.play(first, 70002, 600);
    // Not started yet, and one the lists don't hold any more.
    await app.play(first, 70003, 60);
    await app.play(first, 79999, 5999);
    await app.play(first, 70006, 5999);
    await app.mark(first, 70006, false);
    await app.mark(first, 70005, true);

    expect(await app.matches()).toEqual([
      ["Alpha", "Delta HD (EN)"],
      ["Bravo"],
      // The other subscription's version of Delta wasn't watched, so the film is listed by it.
      ["Charlie", "Delta HD (EN)", "Echo", "Foxtrot"],
    ]);

    const delta = async (sourceId: string, watched: (typeof states)[number]) =>
      (
        await app.run(app.onDemand.searchKind("movie", "delta", { watched, sourceIds: [sourceId] }))
      ).titles.map((title) => title.id);

    // The mark holds for every version its subscription lists, and for no other's.
    expect(await delta(first, "watched")).toEqual(["70004"]);
    expect(await delta(first, "unwatched")).toEqual([]);
    expect(await delta(second, "watched")).toEqual([]);
    expect(await delta(second, "unwatched")).toEqual(["70004"]);
    // A play begun after it, of either version, takes over from the mark.
    await app.play(first, 70004, 600, Date.now() + 1000);
    expect(await delta(first, "watched")).toEqual([]);
    expect(await delta(first, "in-progress")).toEqual(["70004"]);
    expect(await delta(first, "unwatched")).toEqual(["70005"]);
    expect(app.askedFullList()).toBe(false);
  });

  it("answers from the loaded lists when a movie was played in a subscription whose lists never loaded", async () => {
    const app = await watching(
      [
        { id: 70001, name: "Alpha" },
        { id: 70002, name: "Bravo" },
      ],
      null,
    );

    const [first, second] = app.sources as [string, string];
    await app.play(first, 70002, 5999);
    // The other subscription's movies have the same ids, and say nothing of these.
    await app.play(second, 70001, 5999);
    await app.mark(second, 70001, true);
    await app.mark(second, 70009, true);

    expect(await app.matches()).toEqual([["Bravo"], [], ["Alpha"]]);
    expect(
      await app.run(app.onDemand.searchKind("movie", "alpha", { watched: "watched" })),
    ).toMatchObject({ total: 0, unfiltered: 1 });
    expect(app.askedFullList()).toBe(false);
  });

  it("keeps movies for adults unwatched, and their marks and plays apart from other versions of the film", async () => {
    const app = await watching([
      { id: 70001, name: "Shared HD (EN)", tmdb: "4567" },
      { id: 70002, name: "Shared 4K (FR)", tmdb: "4567" },
      { id: 70005, name: "Late show", tmdb: "4567", adult: true },
      { id: 70006, name: "Later show", adult: true },
    ]);

    const [source] = app.sources as [string];
    await app.settings.update({ adultTitles: true });
    await app.mark(source, 70005, true);
    await app.play(source, 70006, 5999);

    const adults = [[], [], ["Late show", "Later show"]];
    expect(await app.matches("adult")).toEqual(adults);
    expect(await app.matches()).toEqual([[], [], ["Shared HD (EN)"]]);

    await app.mark(source, 70002, true);
    expect(await app.matches("adult")).toEqual(adults);
    expect(await app.matches()).toEqual([["Shared HD (EN)"], [], []]);
    expect(app.askedFullList()).toBe(false);
  });

  it("ends a mark for every version its subscription lists once a short play of one begins after it", async () => {
    const app = await watching([
      { id: 70001, name: "Delta HD (EN)", tmdb: "4567" },
      { id: 70002, name: "Delta 4K (FR)", tmdb: "4567" },
    ]);

    const [source] = app.sources as [string];
    await app.mark(source, 70002, true);
    expect(await app.matches()).toEqual([["Delta HD (EN)"], [], []]);
    // Too short to count as started, and later than the mark all the same.
    await app.play(source, 70001, 60, Date.now() + 1000);
    expect(await app.matches()).toEqual([[], [], ["Delta HD (EN)"]]);
  });

  /** Puts `value` in the row the record in `dataDir` keeps for a movie. Returns what it held. */
  const put = (
    dataDir: string,
    [table, column]:
      readonly ["titles", "title" | "at" | "position"] | readonly ["marked_movies", "mark"],
    id: string,
    value: SQLInputValue,
  ) => {
    const row = table === "titles" ? `key = 'movie:${id}'` : `movie = '${id}'`;
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      const read = db.prepare(`select ${column} from ${table} where ${row}`);
      read.setReadBigInts(true);
      const held = read.get()?.[column];
      db.prepare(`update ${table} set ${column} = ? where ${row}`).run(value);

      if (held === undefined) throw new Error(`No row of ${id} in ${table}`);

      return held;
    } finally {
      db.close();
    }
  };

  it.each([
    ["play with a number SQLite can't hand over", ["titles", "at"], 9223372036854775807n],
    ["play cut short", ["titles", "title"], '{"kind":'],
    ["play without a position", ["titles", "position"], "none"],
    ["play that names another movie", ["titles", "title"], movieRef("70003")],
    ["mark cut short", ["marked_movies", "mark"], '{"title":'],
    ["mark that names another movie", ["marked_movies", "mark"], markOf("70003")],
  ] as const)(
    "matches around a %s when the lists don't hold its movie, and fails when they do",
    async (_what, place, value) => {
      const app = await watching([
        { id: 70001, name: "Alpha" },
        { id: 70002, name: "Bravo" },
        { id: 70003, name: "Charlie" },
      ]);

      const [source] = app.sources as [string];
      await app.play(source, 70001, 5999);

      for (const id of [70002, 79999]) {
        if (place[0] === "titles") await app.play(source, id, 5999);
        else await app.mark(source, id, true);
      }

      const whole = [["Alpha", "Bravo"], [], ["Charlie"]];
      expect(await app.matches()).toEqual(whole);
      put(app.dataDir, place, "79999", value);
      expect(await app.matches()).toEqual(whole);

      // What was watched of Bravo is unknown now: calling it unwatched would be a false answer.
      const held = put(app.dataDir, place, "70002", value);
      await expect(app.matches()).rejects.toMatchObject({ error: { kind: "unexpected" } });
      await expect(
        app.run(app.onDemand.searchKind("movie", "bravo", { watched: "unwatched" })),
      ).rejects.toMatchObject({ error: { kind: "unexpected" } });
      put(app.dataDir, place, "70002", held);
      expect(await app.matches()).toEqual(whole);
      expect(app.askedFullList()).toBe(false);
    },
  );

  /** A kids profile of `app`, approved for the movies `ids` of `source`, as the active one. */
  async function kidOf(
    app: Awaited<ReturnType<typeof watching>>,
    source: string,
    ids: readonly string[],
  ) {
    const { runPromise } = app.runtime;
    const adult = await runPromise(app.sessions.active);
    const created = await runPromise(app.sessions.create("Kids", adult));

    const approved = ids.map((id) => ({
      kind: "movie" as const,
      subscriptionId: source,
      id,
    }));

    await runPromise(
      app.sessions.setPolicy({
        current: adult,
        newPin: "1234",
        profiles: [{ id: created.id, approved }],
      }),
    );
    await runPromise(app.sessions.switch(created.id, adult));
    const kid = await runPromise(app.sessions.admit);
    const record = kid.services.viewing;

    return {
      dataDir: profileDirectory(app.dataDir, created.id),
      mark: (id: string) =>
        runPromise(
          kid.run(
            record.markTitles(
              `mark-${id}`,
              { kind: "film", versions: [{ subscriptionId: source, id }] },
              true,
            ),
          ),
        ),
      play: (id: string) =>
        runPromise(
          kid.run(
            record.recordProgress(
              `play-${id}`,
              { kind: "movie", subscriptionId: source, id },
              5999,
              6000,
              Date.now(),
            ),
          ),
        ),
      matches: async (watched: (typeof states)[number]) =>
        (
          await runPromise(kid.run(app.onDemand.collection({ ...query, filters: { watched } })))
        ).titles
          .map((title) => title.id)
          .sort(),
    };
  }

  it("matches a kids profile's own plays among its approved movies alone", async () => {
    const app = await watching([
      { id: 70001, name: "Shared HD (EN)", tmdb: "4567" },
      { id: 70002, name: "Shared 4K (FR)", tmdb: "4567" },
      { id: 70003, name: "Alpha" },
      { id: 70004, name: "Bravo" },
    ]);

    const [source] = app.sources as [string];
    await app.play(source, 70003, 5999);
    const kid = await kidOf(app, source, ["70001", "70003"]);
    // Marked and played before their approval went: neither says anything of what is listed now.
    await kid.mark("70002");
    await kid.play("70004");
    expect(await kid.matches("watched")).toEqual([]);
    expect(await kid.matches("unwatched")).toEqual(["70001", "70003"]);
    expect(app.askedFullList()).toBe(false);
  });

  it("never takes a kids profile's damaged play or mark of an unapproved movie for the approved one it names", async () => {
    const app = await watching([
      { id: 70001, name: "Alpha" },
      { id: 70002, name: "Bravo" },
      { id: 70003, name: "Charlie" },
      { id: 70004, name: "Delta" },
    ]);

    const [source] = app.sources as [string];
    const kid = await kidOf(app, source, ["70001", "70003"]);
    await kid.mark("70002");
    await kid.play("70004");
    put(kid.dataDir, ["marked_movies", "mark"], "70002", markOf("70001"));
    put(kid.dataDir, ["titles", "title"], "70004", movieRef("70003"));
    expect(await kid.matches("watched")).toEqual([]);
    expect(await kid.matches("unwatched")).toEqual(["70001", "70003"]);
  });
});
