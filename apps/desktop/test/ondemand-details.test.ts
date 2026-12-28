import { type as arkType } from "arktype";
import { JsonValue } from "../../../packages/contracts/src/json-value.ts";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { mainLayer } from "../src/main/runtime.ts";
import { OnDemand } from "../src/main/services/ondemand.ts";
import { Settings } from "../src/main/services/preferences.ts";
import { Subscriptions } from "../src/main/services/subscription.ts";
import { DetailCache } from "../src/main/platform/detail-cache.ts";
import { AdmittedKids } from "../src/main/services/profile-policy.ts";
import type { LinkedTitles, Title, TitleRef } from "@mrstreamer/contracts/ondemand";
import { startFakeTmdb, type FakeTmdb } from "./fake-tmdb.ts";
import { demoLogin, fakeProvider, promised, runtimeFor, tempDir, testConfig } from "./support.ts";
import { defined } from "@mrstreamer/core/defined";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const remotes: FakeTmdb[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();

  for (const remote of remotes.splice(0)) await remote.close();
});

async function app({ metadata = false } = {}) {
  const dir = await tempDir();
  const provider = await fakeProvider({ titles: 5 });
  const remote = metadata ? await startFakeTmdb() : null;

  if (remote) remotes.push(remote);

  const start = async (key: string | null = metadata ? "test-key" : null) => {
    const runtime = runtimeFor(
      mainLayer({
        ...testConfig(dir),
        tmdbKey: key,
        ...defined({ tmdbApi: remote ? remote.url : undefined }),
      }).pipe(Layer.provideMerge(TestClock.layer({ warningDelay: "1 day" }))),
    );

    await runtime.runPromise(TestClock.setTime(NOW));

    return {
      runtime,
      service: await promised(runtime, OnDemand),
      subscriptions: await promised(runtime, Subscriptions),
      settings: await promised(runtime, Settings),
      cache: await promised(runtime, DetailCache),
      time: (time: number) => runtime.runPromise(TestClock.setTime(time)),
    };
  };

  const first = await start();
  const login = demoLogin(provider);
  const { id: subscriptionId } = await first.subscriptions.add(login);
  const own = (id: string) => ({ subscriptionId, id });
  const series = own("80000");

  const episode = {
    ...own("81000"),
    kind: "episode",
    seriesId: "80000",
    season: 1,
    episode: 1,
  } as const;

  const movie = own("90000");

  return {
    ...first,
    first,
    start,
    dir,
    provider,
    remote,
    login,
    own,
    series,
    episode,
    movie,
    subscriptionId,
  };
}

/** Hold the real provider response at its fetch boundary, including deliberately late completion. */
function holdDetails() {
  return holdResponse((url) => {
    const action = url.searchParams.get("action");

    return action === "get_series_info" || action === "get_vod_info";
  });
}

function holdResponse(matches: (url: URL) => boolean) {
  const original = globalThis.fetch;
  let pending: { arrived: () => void; release: Promise<void>; aborted: () => void } | undefined;
  vi.stubGlobal("fetch", (async (input, init) => {
    const url = new URL(String(input));
    const gate = matches(url) ? pending : undefined;

    if (gate) pending = undefined;
    const response = await original(input, init);

    if (gate) {
      init?.signal?.addEventListener("abort", gate.aborted, { once: true });
      gate.arrived();
      await gate.release;
    }

    return response;
  }) satisfies typeof fetch);

  return () => {
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let aborted = false;
    pending = {
      arrived: arrived.resolve,
      release: release.promise,
      aborted: () => {
        aborted = true;
      },
    };

    return { arrived: arrived.promise, release: release.resolve, aborted: () => aborted };
  };
}

/** How `pending` settles, handled at once so a rejection is never unhandled. */
const outcome = (pending: Promise<unknown>) =>
  pending.then(
    () => "fulfilled",
    () => "rejected",
  );

/** Has the provider list the test series' first episode as an MP4 from its next lists on. */
function relistFirstEpisode(provider: Awaited<ReturnType<typeof app>>["provider"]) {
  provider.serveTitles((titles) => ({
    ...titles,
    series: titles.series.map((series) =>
      series.id === 80000
        ? {
            ...series,
            seasons: series.seasons.map((season, number) =>
              number === 0
                ? season.map((episode, index) =>
                    index === 0 ? { ...episode, container: "mp4" } : episode,
                  )
                : season,
            ),
          }
        : series,
    ),
  }));
}

/** Rewrites the saved catalogue in `dir` as builds before its acceptance stamp left it. */
async function dropCatalogueStamp(dir: string) {
  const path = join(dir, "ondemand.json.gz");

  const snapshot = arkType({ "[string]": JsonValue }).assert(
    JSON.parse(gunzipSync(await readFile(path)).toString()),
  );

  expect(snapshot["catalogueStamp"]).toEqual(expect.any(String));
  delete snapshot["catalogueStamp"];
  await writeFile(path, gzipSync(JSON.stringify(snapshot)));
}

function episodeIds(
  details: Awaited<ReturnType<Awaited<ReturnType<typeof app>>["service"]["details"]>>,
) {
  if (details.kind !== "series") throw new Error("Expected a series");

  return details.seasons.flatMap((season) => season.episodes.map((episode) => episode.id));
}

describe("persistent opened details through OnDemand", { timeout: 20_000 }, () => {
  it("restores movie, series and season details offline and keyless, without another detail request", async () => {
    const a = await app({ metadata: true });
    await a.settings.update({ titleLanguage: "nl" });
    const season = await a.service.season(a.series, 1);
    await expect
      .poll(async () => (await a.service.details("movie", a.movie)).plot)
      .toMatch(/^TMDB/);
    await expect
      .poll(async () => {
        const { metadata } = await a.service.status();

        return metadata && metadata.wanted > 0 && metadata.known === metadata.wanted;
      })
      .toBe(true);
    const movie = await a.service.details("movie", a.movie);
    await expect
      .poll(async () => (await a.service.details("series", a.series)).plot)
      .toMatch(/^TMDB/);
    const series = await a.service.details("series", a.series);
    const file = await a.service.file(a.episode);

    const counts = [
      a.provider.detailRequests(),
      a.remote!.aboutRequests(),
      a.remote!.seasonRequests().length,
    ];

    expect(counts[0]).toBe(2);
    await a.runtime.dispose();
    a.provider.failDetails(503);
    a.provider.failTitles(503);
    a.remote!.refuse(true);
    const restarted = await a.start(null);
    expect(await restarted.service.details("movie", a.movie)).toEqual(movie);
    expect(await restarted.service.details("series", a.series)).toEqual(series);
    expect(await restarted.service.season(a.series, 1)).toEqual(season);
    expect((await restarted.service.file(a.episode)).listingKey).toBe(file.listingKey);
    expect([
      a.provider.detailRequests(),
      a.remote!.aboutRequests(),
      a.remote!.seasonRequests().length,
    ]).toEqual(counts);
  });

  it("keeps stale display after refresh failure but denies current episode files and subtitle identity", async () => {
    const a = await app();
    const before = await a.service.details("series", a.series);
    const file = await a.service.file(a.episode);
    await a.service.refresh(a.subscriptionId);
    a.provider.failDetails(503);
    expect(episodeIds(await a.service.details("series", a.series))).toEqual(episodeIds(before));
    await expect(a.service.file(a.episode)).rejects.toMatchObject({
      error: { kind: "provider-error", status: 503 },
    });
    expect(await a.service.subtitleQuery(a.episode, file.listingKey)).toBeNull();
    a.provider.failDetails(null);
    const current = await a.service.file(a.episode);
    expect(current.listingKey).toBe(file.listingKey);
    relistFirstEpisode(a.provider);
    await a.service.refresh(a.subscriptionId);
    expect((await a.service.file(a.episode)).listingKey).not.toBe(file.listingKey);
    expect(await a.service.subtitleQuery(a.episode, file.listingKey)).toBeNull();
  });

  it.each([DAY, -1])(
    "renews provider evidence when its age is due or its clock is in the future (%s)",
    async (age) => {
      const a = await app();
      const before = await a.service.details("series", a.series);
      const file = await a.service.file(a.episode);
      await a.runtime.dispose();
      const next = await a.start();
      await next.time(NOW + age);
      a.provider.failDetails(503);
      expect(episodeIds(await next.service.details("series", a.series))).toEqual(
        episodeIds(before),
      );
      await expect(next.service.file(a.episode)).rejects.toBeDefined();
      expect(await next.service.subtitleQuery(a.episode, file.listingKey)).toBeNull();
      a.provider.failDetails(null);
      await next.service.file(a.episode);
      const requests = a.provider.detailRequests();
      await next.service.details("series", a.series);
      expect(a.provider.detailRequests()).toBe(requests);
    },
  );

  it("does not resurrect an unlisted title from its saved details", async () => {
    const a = await app();
    await a.service.details("series", a.series);
    a.provider.serveTitles((titles) => ({
      ...titles,
      series: titles.series.filter((title) => title.id !== 80000),
    }));
    await a.service.refresh(a.subscriptionId);
    await expect(a.service.details("series", a.series)).rejects.toMatchObject({
      error: { kind: "title-not-found" },
    });
    await expect(a.service.file(a.episode)).rejects.toBeDefined();
  });

  it("requires current renewal for a legacy catalogue without an acceptance stamp", async () => {
    const a = await app();
    await a.service.details("series", a.series);
    await a.runtime.dispose();
    await dropCatalogueStamp(a.dir);
    a.provider.failDetails(503);
    const next = await a.start();
    expect(episodeIds(await next.service.details("series", a.series))).toContain("81000");
    await expect(next.service.file(a.episode)).rejects.toBeDefined();
    a.provider.failDetails(null);
    await next.service.file(a.episode);
    const requests = a.provider.detailRequests();
    await next.service.file(a.episode);
    expect(a.provider.detailRequests()).toBe(requests);
  });

  it("persists newly opened legacy-profile display data without restoring episode file rights", async () => {
    const a = await app();
    await a.service.refresh(a.subscriptionId);
    await a.runtime.dispose();
    await dropCatalogueStamp(a.dir);
    const upgraded = await a.start();
    const displayed = await upgraded.service.details("series", a.series);
    await upgraded.runtime.dispose();
    a.provider.failDetails(503);
    const offline = await a.start();
    const requests = a.provider.detailRequests();
    expect(await offline.service.details("series", a.series)).toEqual(displayed);
    expect(await offline.service.season(a.series, 1)).not.toHaveLength(0);
    expect(a.provider.detailRequests()).toBe(requests);
    await expect(offline.service.file(a.episode)).rejects.toBeDefined();
    a.provider.failDetails(null);
    await offline.service.file(a.episode);
    const renewed = a.provider.detailRequests();
    await offline.service.file(a.episode);
    expect(a.provider.detailRequests()).toBe(renewed);
  });

  it("coalesces details and file callers while cancellation detaches one waiter", async () => {
    const hold = holdDetails();
    const a = await app();
    await a.service.refresh(a.subscriptionId);
    const gate = hold();
    const service = await a.runtime.runPromise(OnDemand);
    const waiter = a.runtime.runFork(service.details("series", a.series));
    await gate.arrived;
    const other = a.service.file(a.episode);
    await a.runtime.runPromise(Fiber.interrupt(waiter));
    expect(gate.aborted()).toBe(false);
    gate.release();
    expect((await other).listingKey).toEqual(expect.any(String));
    expect(a.provider.detailRequests()).toBe(1);
  });

  it("aborts every waiter and rejects late work after forget while the source is still saved", async () => {
    const hold = holdDetails();
    const a = await app();
    await a.service.refresh(a.subscriptionId);
    const gate = hold();
    const first = outcome(a.service.details("series", a.series));
    await gate.arrived;
    const second = outcome(a.service.file(a.episode));
    const [source] = await a.subscriptions.saved();
    await a.service.forget(source!);
    expect(await first).toBe("rejected");
    expect(await second).toBe("rejected");
    expect(gate.aborted()).toBe(true);
    await expect(a.service.details("series", a.series)).rejects.toBeDefined();
    gate.release();
    const db = new DatabaseSync(join(a.dir, "mrstreamer.db"));

    try {
      expect(
        db
          .prepare("select count(*) as n from title_detail_cache where owner = ?")
          .get(a.subscriptionId)?.["n"],
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it("aborts replaced-source work, lets its replacement finish, and retries failed flights", async () => {
    const hold = holdDetails();
    const a = await app();
    await a.service.refresh(a.subscriptionId);
    const old = hold();
    const first = outcome(a.service.details("series", a.series));
    await old.arrived;
    await a.subscriptions.add(a.login);
    const replacement = hold();
    const second = a.service.details("series", a.series);
    await replacement.arrived;
    expect(old.aborted()).toBe(true);
    expect(await first).toBe("rejected");
    old.release();
    const joined = a.service.file(a.episode);
    replacement.release();
    expect(episodeIds(await second)).toContain("81000");
    await joined;
    expect(a.provider.detailRequests()).toBe(2);
    await a.service.refresh(a.subscriptionId);
    a.provider.failDetails(503);
    await expect(a.service.file(a.episode)).rejects.toBeDefined();
    a.provider.failDetails(null);
    await a.service.file(a.episode);
  });

  it("rejects a captured old refresh source without cancelling current detail callers", async () => {
    const hold = holdDetails();
    const a = await app();
    await a.service.refresh(a.subscriptionId);
    const source = await a.subscriptions.sourceOf(a.subscriptionId);
    await a.subscriptions.add(a.login);
    const gate = hold();

    const current = a.service.details("series", a.series).then(
      (details) => ({ details }),
      (cause: unknown) => ({ error: cause }),
    );

    await gate.arrived;

    const joined = a.service.file(a.episode).then(
      (file) => ({ file }),
      (cause: unknown) => ({ error: cause }),
    );

    // A captured refresh can arrive after its saved source has already been replaced.
    await expect(
      a.service.refresh(a.subscriptionId, { source, read: Effect.never }),
    ).rejects.toMatchObject({ error: { kind: "unexpected" } });
    expect(gate.aborted()).toBe(false);
    gate.release();
    expect(await current).toHaveProperty("details.kind", "series");
    expect(await joined).toHaveProperty("file.listingKey", expect.any(String));
    expect(a.provider.detailRequests()).toBe(1);
    expect((await a.service.file(a.episode)).revision).not.toBe(source.revision);
  });

  it("rejects a response begun before a catalogue acceptance and renews against the new list", async () => {
    const hold = holdDetails();
    const a = await app();
    await a.service.refresh(a.subscriptionId);
    const gate = hold();
    const stale = outcome(a.service.file(a.episode));
    await gate.arrived;
    relistFirstEpisode(a.provider);
    await a.service.refresh(a.subscriptionId);
    gate.release();
    expect(await stale).toBe("rejected");
    expect((await a.service.file(a.episode)).container).toBe("mp4");
    expect(a.provider.detailRequests()).toBe(2);
  });

  it("aborts external detail work and settles waiters at service shutdown", async () => {
    const hold = holdDetails();
    const a = await app();
    await a.service.refresh(a.subscriptionId);
    const gate = hold();
    const pending = outcome(a.service.details("series", a.series));
    await gate.arrived;
    await a.runtime.dispose();
    expect(gate.aborted()).toBe(true);
    expect(await pending).toBe("rejected");
    gate.release();
  });
  it("keeps valid TMDB records through key reconfiguration and expires positive metadata at 182 days", async () => {
    const a = await app({ metadata: true });
    await a.settings.update({ titleLanguage: "nl" });
    const first = await a.service.season(a.series, 1);
    await expect
      .poll(async () => (await a.service.details("series", a.series)).plot)
      .toMatch(/^TMDB/);
    const requests = [a.remote!.aboutRequests(), a.remote!.seasonRequests().length];
    await a.time(NOW + 149 * DAY);
    expect(await a.service.season(a.series, 1)).toEqual(first);
    expect([a.remote!.aboutRequests(), a.remote!.seasonRequests().length]).toEqual(requests);
    // A due renewal can fail without discarding a still-valid positive answer.
    const network = vi.spyOn(globalThis, "fetch");
    a.remote!.refuse(true);
    await a.time(NOW + 150 * DAY);
    expect(await a.service.season(a.series, 1)).toEqual(first);
    await expect.poll(() => a.remote!.aboutRequests()).toBeGreaterThan(requests[0]!);
    expect(network.mock.calls.some(([url]) => String(url).includes("/season/1"))).toBe(true);
    expect((await a.service.details("series", a.series)).plot).toMatch(/^TMDB/);
    await a.settings.update({ tmdbKey: "replacement-key" });
    await a.service.reconfigure();
    expect((await a.service.details("series", a.series)).plot).toMatch(/^TMDB/);
    await a.time(NOW + 182 * DAY);
    expect((await a.service.details("series", a.series)).plot).toMatch(/^All about/);
    expect((await a.service.season(a.series, 1))[0]?.plot).toBeNull();
  });

  it.each([false, true])(
    "settles a held season on key rotation with usable metadata or provider fallback (cached: %s)",
    async (cached) => {
      const holdAbout = holdResponse(
        (url) => url.searchParams.get("append_to_response") === "credits",
      );

      const holdSeason = holdResponse((url) => url.pathname.endsWith("/season/1"));
      const a = await app({ metadata: true });
      const network = vi.spyOn(globalThis, "fetch");
      await a.settings.update({ titleLanguage: "nl" });
      const before = cached ? await a.service.season(a.series, 1) : undefined;

      if (cached) {
        await expect
          .poll(async () => (await a.service.details("series", a.series)).plot)
          .toMatch(/^TMDB/);
        await a.time(NOW + 150 * DAY);
      }

      const about = holdAbout();
      const season = holdSeason();

      const pending = a.service.season(a.series, 1).then(
        (episodes) => ({ episodes }),
        (cause: unknown) => ({ error: cause }),
      );

      await Promise.all([about.arrived, season.arrived]);
      await a.settings.update({ tmdbKey: "replacement-key" });
      await a.service.reconfigure();
      const result = await pending;
      expect(result).toHaveProperty("episodes");

      if (!("episodes" in result)) throw new Error("Season failed during key rotation");

      if (before) expect(result.episodes).toEqual(before);
      else expect(result.episodes[0]?.plot).toBeNull();
      expect(about.aborted()).toBe(true);
      expect(season.aborted()).toBe(true);
      about.release();
      season.release();
      const record = await a.cache.read({ kind: "season", id: "90000", number: 1, language: "nl" });
      expect(record?.at ?? null).toBe(cached ? NOW : null);

      const title = await a.cache.read({
        kind: "about",
        titleKind: "series",
        id: "90000",
        language: "nl",
      });

      expect(title?.at ?? null).toBe(cached ? NOW : null);
      expect((await a.service.season(a.series, 1))[0]?.plot).toMatch(/^TMDB/);
      expect(
        network.mock.calls.some(([input]) => {
          const url = new URL(String(input));

          return (
            url.pathname.endsWith("/season/1") &&
            url.searchParams.get("api_key") === "replacement-key"
          );
        }),
      ).toBe(true);
    },
  );

  it.each(["en", "nl"])(
    "names for every episode's file the pictures its details show in %s, asking TMDB nothing",
    async (titleLanguage) => {
      const { first, start, provider, remote, own, subscriptionId } = await app({ metadata: true });
      await first.settings.update({ titleLanguage });
      const shown: { file: TitleRef; poster: string | null; wide: string | null }[] = [];

      for (const { id } of provider.titles.series) {
        const series = own(String(id));
        const details = await first.service.details("series", series);

        if (details.kind !== "series") continue;

        for (const { number } of details.seasons)
          for (const each of await first.service.season(series, number))
            shown.push({
              file: {
                kind: "episode",
                subscriptionId,
                id: each.id,
                seriesId: series.id,
                season: number,
                episode: each.number,
              },
              // TMDB's poster may have come only after the details did.
              poster: (await first.service.details("series", series)).title.posterUrl,
              wide: each.stillUrl ?? details.backdropUrl,
            });
      }

      await first.runtime.dispose();
      remote!.failSeasons("hold");
      const asked = remote!.seasonRequests().length;
      const again = await start();

      for (const { file, ...pictures } of shown) {
        const { artwork } = await again.service.file(file);
        expect(await again.runtime.runPromise(artwork!)).toEqual(pictures);
      }

      expect(remote!.seasonRequests()).toHaveLength(asked);
      // TMDB leaves out some episodes, which show the provider's still.
      const hosts = new Set(shown.map(({ wide }) => URL.parse(wide ?? "")?.host));
      expect(hosts).toEqual(new Set(["image.tmdb.org", "image.example"]));
    },
  );

  it("leaves out an episode's pictures where TMDB is still being asked, without waiting for it", async () => {
    const a = await app({ metadata: true });
    // Refused once, the lists learn no language of the series, which its episodes' names fall
    // back to: only its own details, held here, can say it.
    a.remote!.refuse(true);
    await a.service.refresh(a.subscriptionId);
    await expect.poll(async () => (await a.service.status()).metadata?.refused).toBe(true);
    a.remote!.refuse(false);
    a.remote!.holdAbout(true);
    await a.settings.update({ titleLanguage: "en" });

    const unnamed = {
      number: 1,
      name: null,
      overview: null,
      still: "/kept.jpg",
      airDate: null,
      runtime: null,
      rating: null,
      cast: [],
      directors: [],
    };

    await a.cache.remember(
      { kind: "season", id: "90000", number: 1, language: "en" },
      { kind: "season", at: NOW, value: [unnamed] },
    );
    const { artwork } = await a.service.file(a.episode);
    expect((await a.service.details("series", a.series)).title.originalLanguage).toBeNull();
    expect(await a.runtime.runPromise(artwork!)).toEqual({ poster: null, wide: null });
    expect(a.remote!.seasonRequests()).toEqual([]);
  });

  it("rejects a held season whose source was replaced before key rotation", async () => {
    const a = await app({ metadata: true });
    await a.settings.update({ titleLanguage: "nl" });
    a.remote!.failSeasons("hold");

    const pending = a.service.season(a.series, 1).then(
      () => null,
      (cause: unknown) => cause,
    );

    await expect.poll(() => a.remote!.seasonRequests().length).toBe(1);
    await a.subscriptions.add(a.login);
    await a.settings.update({ tmdbKey: "replacement-key" });
    await a.service.reconfigure();
    expect(await pending).toMatchObject({ error: { kind: "unexpected" } });
    a.remote!.failSeasons(null);
    expect(
      await a.cache.read({ kind: "season", id: "90000", number: 1, language: "nl" }),
    ).toBeNull();
    expect((await a.service.season(a.series, 1))[0]?.plot).toMatch(/^TMDB/);
  });

  it("retries persistent missing TMDB title and season answers after 24 hours", async () => {
    const a = await app({ metadata: true });
    await a.settings.update({ titleLanguage: "nl" });
    await a.cache.remember(
      { kind: "about", titleKind: "series", id: "90000", language: "nl" },
      { kind: "about", at: NOW, value: null },
    );
    await a.cache.remember(
      { kind: "season", id: "90000", number: 1, language: "nl" },
      { kind: "season", at: NOW, value: null },
    );
    expect((await a.service.season(a.series, 1))[0]?.plot).toBeNull();
    expect(a.remote!.aboutRequests()).toBe(0);
    expect(a.remote!.seasonRequests()).toEqual([]);
    await a.time(NOW + DAY - 1);
    await a.service.season(a.series, 1);
    expect(a.remote!.aboutRequests()).toBe(0);
    await a.time(NOW + DAY);
    expect((await a.service.season(a.series, 1))[0]?.plot).toMatch(/^TMDB/);
    await expect
      .poll(async () => (await a.service.details("series", a.series)).plot)
      .toMatch(/^TMDB/);
    expect(a.remote!.aboutRequests()).toBe(1);
    expect(a.remote!.seasonRequests()).toEqual(["90000/1/nl"]);
  });

  it("treats future TMDB timestamps as due rather than serving them indefinitely", async () => {
    const a = await app({ metadata: true });
    await a.settings.update({ titleLanguage: "nl" });
    await a.service.season(a.series, 1);
    await expect
      .poll(async () => (await a.service.details("series", a.series)).plot)
      .toMatch(/^TMDB/);
    const counts = [a.remote!.aboutRequests(), a.remote!.seasonRequests().length];
    const network = vi.spyOn(globalThis, "fetch");
    a.remote!.refuse(true);
    await a.time(NOW - 1);
    expect((await a.service.details("series", a.series)).plot).toMatch(/^All about/);
    expect((await a.service.season(a.series, 1))[0]?.plot).toBeNull();
    await expect.poll(() => a.remote!.aboutRequests()).toBeGreaterThan(counts[0]!);
    expect(network.mock.calls.some(([url]) => String(url).includes("/season/1"))).toBe(true);
  });

  it("keeps current details separate for colliding provider ids through restart and removal", async () => {
    const a = await app();
    const second = await fakeProvider({ titles: 5, second: true });
    const { id: other } = await a.subscriptions.add(demoLogin(second));
    const theirs = { subscriptionId: other, id: a.series.id };
    expect(episodeIds(await a.service.details("series", a.series))).toHaveLength(5);
    expect(episodeIds(await a.service.details("series", theirs))).toHaveLength(2);
    await a.runtime.dispose();
    a.provider.failDetails(503);
    second.failDetails(503);
    const next = await a.start();
    // Loading the login anew changes its process revision, but preserves its stable identity.
    await next.subscriptions.add(a.login);
    expect(episodeIds(await next.service.details("series", a.series))).toHaveLength(5);
    expect(episodeIds(await next.service.details("series", theirs))).toHaveLength(2);
    expect(a.provider.detailRequests()).toBe(1);
    expect(second.detailRequests()).toBe(1);
    const source = (await next.subscriptions.saved()).find((source) => source.id === other)!;
    await next.service.forget(source);
    expect(episodeIds(await next.service.details("series", a.series))).toHaveLength(5);
    await expect(next.service.details("series", theirs)).rejects.toBeDefined();
  });

  it("fetches normally when the disposable storage table becomes unavailable", async () => {
    const a = await app();
    await a.service.refresh(a.subscriptionId);
    const db = new DatabaseSync(join(a.dir, "mrstreamer.db"));

    try {
      db.exec("drop table title_detail_cache");
    } finally {
      db.close();
    }

    expect(episodeIds(await a.service.details("series", a.series))).toContain("81000");
    expect((await a.service.file(a.episode)).listingKey).toEqual(expect.any(String));
    expect(a.provider.detailRequests()).toBe(1);
  });
  it("keeps a shared season request alive when one caller detaches", async () => {
    const a = await app({ metadata: true });
    await a.settings.update({ titleLanguage: "nl" });
    a.remote!.failSeasons("hold");
    const service = await a.runtime.runPromise(OnDemand);
    const first = a.runtime.runFork(service.season(a.series, 1));
    await expect.poll(() => a.remote!.seasonRequests().length).toBe(1);
    const second = a.service.season(a.series, 1);
    await a.runtime.runPromise(Fiber.interrupt(first));
    const interrupted = await a.runtime.runPromise(Fiber.await(first));
    expect(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
    a.remote!.failSeasons(null);
    expect((await second)[0]?.plot).toMatch(/^TMDB/);
    expect(a.remote!.seasonRequests()).toEqual(["90000/1/nl"]);
  });

  it("aborts TMDB title and season work on removal without persisting late answers", async () => {
    const a = await app({ metadata: true });
    await a.settings.update({ titleLanguage: "nl" });
    a.remote!.holdAbout(true);
    a.remote!.failSeasons("hold");
    const network = vi.spyOn(globalThis, "fetch");
    const pending = outcome(a.service.season(a.series, 1));
    await expect.poll(() => a.remote!.seasonRequests().length).toBe(1);
    expect(a.remote!.aboutRequests()).toBe(1);
    const [source] = await a.subscriptions.saved();
    await a.service.forget(source!);
    expect(await pending).toBe("rejected");

    const signals = network.mock.calls
      .filter(([input]) => String(input).startsWith(a.remote!.url))
      .map(([, init]) => init?.signal);

    expect(signals.length).toBe(2);
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
    a.remote!.holdAbout(false);
    a.remote!.failSeasons(null);
    expect(
      await a.cache.read({ kind: "about", titleKind: "series", id: "90000", language: "nl" }),
    ).toBeNull();
    expect(
      await a.cache.read({ kind: "season", id: "90000", number: 1, language: "nl" }),
    ).toBeNull();
    await a.subscriptions.add(a.login);
    expect((await a.service.season(a.series, 1))[0]?.plot).toMatch(/^TMDB/);
    expect(a.remote!.aboutRequests()).toBe(2);
    expect(a.remote!.seasonRequests()).toHaveLength(2);
  });
  it("does not replace a newer renewal when an older catalogue request falls back late", async () => {
    const hold = holdDetails();
    const a = await app();
    await a.service.details("series", a.series);
    await a.service.refresh(a.subscriptionId);
    const gate = hold();
    const older = a.service.details("series", a.series);
    await gate.arrived;
    relistFirstEpisode(a.provider);
    await a.service.refresh(a.subscriptionId);
    const current = await a.service.file(a.episode);
    expect(current.container).toBe("mp4");
    gate.release();
    await older;
    a.provider.failDetails(503);
    expect((await a.service.file(a.episode)).listingKey).toBe(current.listingKey);
    expect(a.provider.detailRequests()).toBe(3);
  });
});

describe("people and film franchises a title links to", { timeout: 20_000 }, () => {
  /** Kind and TMDB id of each title, in order. */
  const listed = (titles: readonly Title[]) =>
    titles.map((title) => `${title.kind}:${title.tmdbId}`);

  /** Its name and titles, without what TMDB's metadata adds to titles as it arrives. */
  const named = ({ name, titles }: LinkedTitles) => ({ name, titles: listed(titles) });

  /** A title's details once TMDB's have joined them. */
  async function described(a: Awaited<ReturnType<typeof app>>, kind: "movie" | "series") {
    const version = kind === "movie" ? a.movie : a.series;
    await expect.poll(async () => (await a.service.details(kind, version)).plot).toMatch(/^TMDB/);

    return a.service.details(kind, version);
  }

  it("links cast, directors, creators and franchise by TMDB id and lists their titles in the subscriptions", async () => {
    const a = await app({ metadata: true });
    await a.service.refresh(a.subscriptionId);
    const movie = await described(a, "movie");

    expect(movie.cast[0]).toMatchObject({ name: "Alan Actor", tmdbId: 1 });
    expect(movie.directorCredits).toEqual([{ tmdbId: 2, name: "Grace Director" }]);
    expect(movie.kind === "movie" && movie.franchise).toEqual({ tmdbId: 10, name: "Test Saga" });

    const actor = await a.service.linked({ kind: "person", id: 1 });
    expect(actor.name).toBe("Alan Actor");
    // Newest first, undated last; a title no subscription lists and a producer's credit are not.
    expect(listed(actor.titles)).toEqual([
      "series:90000",
      "movie:100003",
      "movie:100002",
      "movie:100005",
    ]);
    // Each opens the exact version the lists show, of its own subscription.
    expect(actor.titles[2]).toMatchObject({ subscriptionId: a.subscriptionId, id: "90002" });
    expect(actor.titles[0]!.versions).toContainEqual(expect.objectContaining(a.series));

    const director = await a.service.linked({ kind: "person", id: 2 });
    expect(listed(director.titles)).toEqual(["movie:100001"]);

    const saga = await a.service.linked({ kind: "franchise", id: 10 });
    expect(saga.name).toBe("Test Saga");
    expect(listed(saga.titles)).toEqual(["movie:100000", "movie:100004"]);
    expect(saga.titles[0]!.versions).toContainEqual(expect.objectContaining(a.movie));

    const series = await described(a, "series");
    expect(series.directorCredits).toEqual([{ tmdbId: 3, name: "Ada Creator" }]);
    expect(listed((await a.service.linked({ kind: "person", id: 3 })).titles)).toEqual([
      "series:90000",
    ]);
  });

  it("leaves out titles for adults and titles a kids profile isn't approved for", async () => {
    const a = await app({ metadata: true });
    a.provider.serveTitles((titles) => ({
      ...titles,
      movies: titles.movies.map((movie) =>
        movie.id === 90003 ? { ...movie, adult: true, categoryId: "505" } : movie,
      ),
    }));
    await a.service.refresh(a.subscriptionId);

    expect(listed((await a.service.linked({ kind: "person", id: 1 })).titles)).toEqual([
      "series:90000",
      "movie:100002",
      "movie:100005",
    ]);

    const service = await a.runtime.runPromise(OnDemand);

    const kids = await a.runtime.runPromise(
      service.linked({ kind: "person", id: 1 }).pipe(
        Effect.provideService(AdmittedKids, {
          approved: [{ kind: "movie", ...a.own("90002") }],
        }),
      ),
    );

    expect(listed(kids.titles)).toEqual(["movie:100002"]);
  });

  it("keeps TMDB's answer, tells an unknown id from a failure and retries a failure", async () => {
    const a = await app({ metadata: true });
    await a.service.refresh(a.subscriptionId);
    const saga = named(await a.service.linked({ kind: "franchise", id: 10 }));
    expect(saga).toEqual({ name: "Test Saga", titles: ["movie:100000", "movie:100004"] });
    expect(named(await a.service.linked({ kind: "franchise", id: 10 }))).toEqual(saga);
    expect(a.remote!.linkedRequests()).toEqual(["collection/10"]);

    // An id TMDB doesn't know lists nothing, without failing.
    expect(await a.service.linked({ kind: "person", id: 404 })).toEqual({ name: null, titles: [] });

    a.remote!.refuse(true);
    await expect(a.service.linked({ kind: "person", id: 1 })).rejects.toMatchObject({
      error: { kind: "unexpected", detail: "TMDB refused the key. Check it in Settings." },
    });
    await a.time(NOW + 2 * DAY);
    await expect(a.service.linked({ kind: "person", id: 404 })).rejects.toMatchObject({
      error: { kind: "unexpected" },
    });
    // What TMDB said stays usable while it fails, until it would have expired.
    await a.time(NOW + 150 * DAY);
    expect(named(await a.service.linked({ kind: "franchise", id: 10 }))).toEqual(saga);
    await a.time(NOW + 182 * DAY);
    await expect(a.service.linked({ kind: "franchise", id: 10 })).rejects.toMatchObject({
      error: { kind: "unexpected" },
    });

    a.remote!.refuse(false);
    expect((await a.service.linked({ kind: "person", id: 1 })).name).toBe("Alan Actor");
  });

  it("shares simultaneous linked reads and lets a failed read be retried", async () => {
    const a = await app({ metadata: true });
    await a.service.refresh(a.subscriptionId);
    const link = { kind: "person", id: 1 } as const;
    const answers = await Promise.all([a.service.linked(link), a.service.linked(link)]);
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]?.name).toBe("Alan Actor");
    expect(a.remote!.linkedRequests()).toEqual(["person/1"]);

    a.remote!.refuse(true);
    const missing = { kind: "person", id: 2 } as const;

    const failures = await Promise.allSettled([
      a.service.linked(missing),
      a.service.linked(missing),
    ]);

    expect(failures.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    a.remote!.refuse(false);
    expect((await a.service.linked(missing)).name).toBe("Grace Director");
  });

  it("fails with what to do without a TMDB key", async () => {
    const a = await app();
    await a.service.refresh(a.subscriptionId);
    await expect(a.service.linked({ kind: "person", id: 1 })).rejects.toMatchObject({
      error: { kind: "unexpected", detail: "People and franchises need a TMDB key, in Settings." },
    });
  });

  it("asks TMDB again for details kept before they named people by id", async () => {
    const a = await app({ metadata: true });
    await a.service.refresh(a.subscriptionId);
    await described(a, "movie");
    const key = { kind: "about", titleKind: "movie", id: "100000", language: "en" } as const;
    const kept = await a.cache.read(key);

    if (kept?.kind !== "about" || !kept.value) throw new Error("Expected kept details");

    // As kept before details named people and franchises by TMDB id.
    const { directorCredits: _credits, collection: _collection, ...before } = kept.value;
    await a.cache.remember(key, {
      ...kept,
      value: { ...before, cast: before.cast.map(({ id: _id, ...person }) => person) },
    });

    const next = await a.start();
    const requests = a.remote!.aboutRequests();
    await expect
      .poll(async () => (await next.service.details("movie", a.movie)).cast[0]?.tmdbId)
      .toBe(1);
    expect(a.remote!.aboutRequests()).toBe(requests + 1);
  });
});
