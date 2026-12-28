import { afterEach, describe, expect, it, vi } from "vitest";
import { metadataStore, type MetadataDeps, type MetadataFile } from "../src/metadata/store.ts";
import { TmdbError, tmdb, type Tmdb } from "../src/metadata/tmdb.ts";

const DAY = 86_400_000;

afterEach(() => vi.useRealTimers());

/** Runs the public background fetch to completion without real retry/pacing waits. */
async function finish(store: ReturnType<typeof metadataStore>) {
  for (let turn = 0; turn < 100 && store.status().fetching; turn++) {
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
  }

  expect(store.status().fetching).toBe(false);
  await store.flush();
}

function serviceStore(
  initial: MetadataFile | null,
  fault: "offline" | "busy" | "unavailable" | "missing" | null,
  abandon = false,
) {
  let saved = initial;
  const at = 1000 * DAY;

  const onService = vi.fn(async (_kind: string, _id: number, _region: string, page: number) => {
    if (page === 2 && fault) {
      if (fault === "offline") throw new TypeError("offline");
      throw new TmdbError(
        fault === "busy"
          ? { kind: "busy", retryAfter: 1 }
          : fault === "unavailable"
            ? { kind: "unavailable", detail: "fixture" }
            : { kind: "missing" },
      );
    }

    if (abandon && _kind === "tv" && page === 2) store.want([]);

    return { ids: [page === 1 ? "new" : "last"], pages: 2 };
  });

  const store = metadataStore({
    read: async () => structuredClone(initial),
    write: async (file) => {
      saved = structuredClone(file);
    },
    client: {
      ...tmdb({ key: "test" }),
      details: async () => {
        throw new TmdbError({ kind: "missing" });
      },
      services: async () => [{ id: 1, name: "Cinema", priority: 1 }],
      onService,
    },
    region: "NL",
    now: () => at,
    onChange: () => {},
  });

  store.want([{ kind: "movie", tmdbId: "1", addedAt: 1 }]);

  return { store, saved: () => saved, onService };
}

const complete: MetadataFile = {
  version: 1,
  entries: {},
  services: {
    region: "NL",
    at: 990 * DAY,
    movie: [{ id: 1, name: "Cinema", priority: 1, ids: ["old", "retained"] }],
    tv: [],
  },
};

describe("complete streaming-service snapshots", () => {
  it.each(["offline", "busy", "unavailable"] as const)(
    "retains complete membership and freshness after a midpage %s failure, including restart",
    async (fault) => {
      vi.useFakeTimers();
      const failed = serviceStore(complete, fault);
      await finish(failed.store);
      expect(failed.saved()?.services).toEqual(complete.services);
      expect([...failed.store.services("movie")[0]!.ids]).toEqual(["old", "retained"]);

      const restarted = metadataStore({
        read: async () => failed.saved(),
        write: async () => {},
        client: null,
        region: "NL",
        now: () => 1000 * DAY,
        onChange: () => {},
      });

      await Promise.resolve();
      expect([...restarted.services("movie")[0]!.ids]).toEqual(["old", "retained"]);
      const recovered = serviceStore(failed.saved(), null);
      await finish(recovered.store);
      expect(recovered.saved()?.services?.at).toBe(1000 * DAY);
      expect([...recovered.store.services("movie")[0]!.ids]).toEqual(["new", "last"]);
    },
  );

  it("exposes no partial service snapshot after a first failed crawl", async () => {
    vi.useFakeTimers();
    const first = serviceStore(null, "offline");
    await finish(first.store);
    expect(first.store.services("movie")).toEqual([]);
    expect(first.saved()?.services ?? null).toBeNull();
  });

  it("does not publish a crawl abandoned during its final request", async () => {
    vi.useFakeTimers();
    const abandoned = serviceStore(complete, null, true);
    await finish(abandoned.store);
    expect(abandoned.saved()?.services).toEqual(complete.services);
    expect([...abandoned.store.services("movie")[0]!.ids]).toEqual(["old", "retained"]);
  });

  it("treats a missing terminal page separately from a transient failure", async () => {
    vi.useFakeTimers();
    const terminal = serviceStore(complete, "missing");
    await finish(terminal.store);
    expect([...terminal.store.services("movie")[0]!.ids]).toEqual(["new"]);
    expect(terminal.saved()?.services?.at).toBe(1000 * DAY);
  });
});

/**
 * A store whose services come from `page`, asked for the `nth` time; each answer takes `took` ms
 * of the fake clock. `asked` says when each page was asked and `titles` when titles were; `open` is how many
 * pages were asked at once at most.
 */
function crawled(options: {
  readonly page: (
    service: number,
    page: number,
    nth: number,
  ) => { ids: string[]; pages: number } | TmdbError;
  readonly services?: number;
  readonly took?: (service: number, page: number) => number;
}) {
  const start = Date.now();
  const asked: { readonly page: string; readonly at: number }[] = [];
  const titles: number[] = [];
  /** What lists showed at each notice that content changed. */
  const shown: (readonly string[])[][] = [];
  let inFlight = 0;
  let open = 0;

  const store: ReturnType<typeof metadataStore> = metadataStore({
    read: async () => null,
    write: async () => {},
    client: {
      ...tmdb({ key: "test" }),
      details: async () => {
        titles.push(Date.now() - start);
        throw new TmdbError({ kind: "missing" });
      },
      services: async (kind) =>
        kind === "movie"
          ? Array.from({ length: options.services ?? 1 }, (_, id) => ({
              id,
              name: `Service ${id}`,
              priority: id,
            }))
          : [],
      onService: async (_kind, service, _region, page) => {
        const key = `${service}/${page}`;
        const nth = asked.filter((request) => request.page === key).length + 1;
        asked.push({ page: key, at: Date.now() - start });
        open = Math.max(open, ++inFlight);
        await new Promise((done) => setTimeout(done, options.took?.(service, page) ?? 100));
        inFlight--;
        const answer = options.page(service, page, nth);

        if (answer instanceof TmdbError) throw answer;

        return answer;
      },
    },
    region: "NL",
    onChange: ({ content }) => {
      if (content) shown.push(store.services("movie").map(({ ids }) => [...ids]));
    },
  });

  store.want([{ kind: "movie", tmdbId: "1", addedAt: 1 }]);

  return { store, asked, titles, shown, open: () => open };
}

/** The most requests that started within one second of each other. */
const mostInASecond = (starts: readonly number[]) =>
  Math.max(...starts.map((from) => starts.filter((at) => at >= from && at < from + 1000).length));

describe("reading several services at once", () => {
  it("reads each page by page, and shows them only once all are whole, in TMDB's order", async () => {
    vi.useFakeTimers();

    // Later services answer sooner; each page repeats a title of the page before it.
    const { store, asked, shown, open } = crawled({
      services: 5,
      page: (service, page) => ({
        ids: [`${service}-${page}`, `${service}-${page - 1}`],
        pages: 4,
      }),
      took: (service) => 1000 - service * 200,
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.status().fetching).toBe(false);

    const whole = [0, 1, 2, 3, 4].map((service) =>
      [1, 0, 2, 3, 4].map((page) => `${service}-${page}`),
    );

    expect(store.services("movie").map(({ name }) => name)).toEqual(
      [0, 1, 2, 3, 4].map((service) => `Service ${service}`),
    );
    expect(shown).toEqual([whole]);
    expect(open()).toBe(3);

    // A page is asked only once the one before it answered.
    for (const { page: key, at } of asked) {
      const [service = 0, page = 0] = key.split("/").map(Number);
      const before = asked.find((request) => request.page === `${service}/${page - 1}`);

      if (before) expect(at - before.at).toBeGreaterThanOrEqual(1000 - service * 200);
    }
  });

  it("asks no page that the latest one says isn't there", async () => {
    vi.useFakeTimers();

    // One service shrinks from 250 pages to 2, the other grows from 2 to 4.
    const counts = [
      [250, 2],
      [2, 4, 4, 4],
    ];

    const { store, asked } = crawled({
      services: 2,
      page: (service, page) => ({
        ids: [`${service}-${page}`],
        pages: counts[service]?.[page - 1] ?? 250,
      }),
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.services("movie").map(({ ids }) => [...ids])).toEqual([
      ["0-1", "0-2"],
      ["1-1", "1-2", "1-3", "1-4"],
    ]);
    expect(asked.map(({ page }) => page).toSorted()).toEqual([
      "0/1",
      "0/2",
      "1/1",
      "1/2",
      "1/3",
      "1/4",
    ]);
  });

  it("starts at most 40 requests a second, retries included", async () => {
    vi.useFakeTimers();

    // Answers take no time, and some pages of one service fail once.
    const { store, asked } = crawled({
      services: 3,
      page: (service, page, nth) =>
        service === 0 && page % 25 === 0 && nth === 1
          ? new TmdbError({ kind: "unavailable", detail: "HTTP 500" })
          : { ids: [], pages: 100 },
      took: () => 0,
    });

    await vi.advanceTimersByTimeAsync(300_000);
    expect(store.status().fetching).toBe(false);
    expect(asked).toHaveLength(304);
    expect(mostInASecond(asked.map(({ at }) => at))).toBeLessThanOrEqual(40);
  });

  it("holds every service back while TMDB asks to wait, then goes on", async () => {
    vi.useFakeTimers();

    // Answers come sooner than the next start is due, so requests are waiting their turn too.
    const { store, asked } = crawled({
      services: 4,
      page: (service, page, nth) =>
        service === 1 && page === 5 && nth === 1
          ? new TmdbError({ kind: "busy", retryAfter: 30 })
          : { ids: [`${service}-${page}`], pages: 10 },
      took: () => 10,
    });

    await vi.advanceTimersByTimeAsync(120_000);
    const busy = asked.find(({ page }) => page === "1/5")!.at + 10;
    expect(asked.filter(({ at }) => at > busy && at < busy + 30_000)).toEqual([]);
    expect(asked).toHaveLength(41);
    expect(store.services("movie").map(({ ids }) => ids.size)).toEqual([10, 10, 10, 10]);
  });

  it("stops every service once one stays unanswered, and shows none", async () => {
    vi.useFakeTimers();

    const { store, asked, shown } = crawled({
      services: 3,
      page: (service, page) =>
        service === 1 && page === 3
          ? new TmdbError({ kind: "unavailable", detail: "HTTP 500" })
          : { ids: [`${service}-${page}`], pages: 200 },
    });

    await vi.advanceTimersByTimeAsync(300_000);
    expect(store.status().fetching).toBe(false);
    expect(shown).toEqual([]);
    expect(store.services("movie")).toEqual([]);
    // Nothing else is asked from its first failure on.
    const failed = asked.find(({ page }) => page === "1/3")!.at + 100;
    expect(asked.filter(({ at }) => at > failed).map(({ page }) => page)).toEqual(["1/3", "1/3"]);
  });

  it("holds the others back until a page that failed is answered, then goes on", async () => {
    vi.useFakeTimers();

    const { store, asked } = crawled({
      services: 4,
      page: (service, page, nth) =>
        service === 1 && page === 3 && nth < 3
          ? new TmdbError({ kind: "unavailable", detail: "HTTP 500" })
          : { ids: [`${service}-${page}`], pages: 10 },
    });

    await vi.advanceTimersByTimeAsync(60_000);
    const tries = asked.filter(({ page }) => page === "1/3").map(({ at }) => at);
    expect(tries).toHaveLength(3);
    const during = asked.filter(({ at }) => at > tries[0]! + 100 && at < tries[2]! + 100);
    expect(during.map(({ page }) => page)).toEqual(["1/3", "1/3"]);
    expect(asked).toHaveLength(42);
    expect(store.services("movie").map(({ ids }) => ids.size)).toEqual([10, 10, 10, 10]);
  });

  it("gives new titles their turn at once while a service waits after a failure", async () => {
    vi.useFakeTimers();

    const { store, asked, titles } = crawled({
      page: () => new TmdbError({ kind: "unavailable", detail: "HTTP 500" }),
    });

    await vi.advanceTimersByTimeAsync(300);
    expect(asked).toHaveLength(1);
    store.want([{ kind: "movie", tmdbId: "2", addedAt: 2 }]);
    await vi.advanceTimersByTimeAsync(50);
    expect(titles).toHaveLength(2);
    await store.close();
  });
});

describe("warmed metadata aliases", () => {
  it("checks the raw expiry even without a key, including a backward clock correction", async () => {
    let now = 182 * DAY - 1;

    const store = metadataStore({
      read: async () => ({
        version: 1,
        entries: { "movie:1": { at: 0, names: { en: "Translated" }, original: "Original" } },
      }),
      write: async () => {},
      client: null,
      region: "NL",
      now: () => now,
      onChange: () => {},
    });

    await Promise.resolve();
    expect(store.searchAliases("movie", "1")).toEqual(["Translated", "Original"]);
    now++;
    expect(store.get("movie", "1")).toBeNull();
    expect(store.name("movie", "1", "en")).toBeNull();
    expect(store.searchAliases("movie", "1")).toEqual([]);
    // Judged at an earlier time, as a search judges every name at the time it began.
    expect(store.name("movie", "1", "en", now - 1)?.name).toBe("Translated");
    expect(store.searchAliases("movie", "1", now - 1)).toEqual(["Translated", "Original"]);
    expect(store.searchAliases("movie", "1", now)).toEqual([]);
    now -= DAY;
    expect(store.searchAliases("movie", "1")).toEqual(["Translated", "Original"]);
  });

  it("counts each answer as it arrives, before it tells, and one that changes nothing", async () => {
    vi.useFakeTimers();
    let told = 0;
    let now = 1000 * DAY;

    /** The names the store has, and the revision it has them at. */
    const known = () => [
      store.revision(),
      ...["1", "2", "3"].flatMap((id) => store.searchAliases("movie", id)),
    ];

    const store: ReturnType<typeof metadataStore> = metadataStore({
      read: async () => ({
        version: 1,
        entries: { "movie:3": { at: now, names: { en: "Saved" } } },
      }),
      write: async () => {},
      client: {
        ...tmdb({ key: "test" }),
        details: async (_kind, id) => {
          await new Promise((done) => setTimeout(done, Number(id) * 1000));

          return {
            name: `Film ${id}`,
            original: null,
            genres: [],
            language: "en",
            popularity: 0,
            rating: 0,
            votes: 0,
            collection: null,
            backdrop: null,
          };
        },
        services: async () => {
          throw new TmdbError({ kind: "missing" });
        },
      },
      region: "NL",
      now: () => now,
      onChange: ({ content }) => {
        if (content) told++;
      },
    });

    expect(known()).toEqual([0]);
    await vi.advanceTimersByTimeAsync(0);
    expect(known()).toEqual([1, "Saved"]);
    expect(told).toBe(1);

    // Each answer takes as many seconds as its id says; the last keeps the run going.
    store.want(["1", "2", "9"].map((tmdbId) => ({ kind: "movie", tmdbId, addedAt: 0 })));
    await vi.advanceTimersByTimeAsync(1500);
    expect(known()).toEqual([2, "Film 1", "Saved"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(known()).toEqual([3, "Film 1", "Film 2", "Saved"]);
    // By the store's own clock no time passed, so it told nobody of either yet.
    expect(told).toBe(1);
    await finish(store);
    expect(told).toBe(2);

    // Asked again before they grow too old, and answered the same: renewed, but nothing to tell.
    now += 151 * DAY;
    store.want([{ kind: "movie", tmdbId: "1", addedAt: 0 }]);
    await finish(store);
    expect(known()).toEqual([5, "Film 1", "Film 2", "Saved"]);
    expect(told).toBe(2);
  });

  it("removes aliases when a refreshed title becomes missing", async () => {
    vi.useFakeTimers();

    const store = metadataStore({
      read: async () => ({
        version: 1,
        entries: { "movie:1": { at: 0, names: { en: "Obsolete" } } },
      }),
      write: async () => {},
      client: {
        ...tmdb({ key: "test" }),
        details: async () => {
          throw new TmdbError({ kind: "missing" });
        },
        services: async () => [],
      },
      region: "NL",
      now: () => 151 * DAY,
      onChange: () => {},
    });

    await Promise.resolve();
    expect(store.searchAliases("movie", "1")).toEqual(["Obsolete"]);
    store.want([{ kind: "movie", tmdbId: "1", addedAt: 0 }]);
    await finish(store);
    expect(store.status().known).toBe(1);
    expect(store.get("movie", "1")).toBeNull();
    expect(store.searchAliases("movie", "1")).toEqual([]);
  });
});

describe("writing the kept file", () => {
  const START = 1000 * DAY;

  const known = {
    genres: [35],
    language: "en",
    popularity: 1,
    rating: 7,
    votes: 10,
    collection: null,
    backdrop: null,
    original: "Title",
  };

  const entry = (age: number) => ({
    at: START - age * DAY,
    ...known,
    names: { en: "Title", nl: "Titel" },
  });

  const servicesOf = (age: number) => ({
    region: "NL",
    at: START - age * DAY,
    movie: [{ id: 1, name: "Cinema", priority: 1, ids: ["1"] }],
    tv: [],
  });

  const wanted = () => [{ kind: "movie" as const, tmdbId: "1", addedAt: 1 }];

  /** A store on `initial`; each write replaces `saved()` unless `disk.full`. TMDB knows nothing. */
  function kept(
    initial: MetadataFile | null,
    answers: Partial<Tmdb> | null = {},
    overrides: Partial<MetadataDeps> = {},
  ) {
    const clock = { time: START };
    const disk = { full: false };
    const told: boolean[] = [];
    let saved = initial;

    const unknown = async () => {
      throw new TmdbError({ kind: "missing" });
    };

    const client = {
      ...tmdb({ key: "test" }),
      details: vi.fn<Tmdb["details"]>(answers?.details ?? unknown),
      services: vi.fn<Tmdb["services"]>(answers?.services ?? unknown),
      onService: vi.fn<Tmdb["onService"]>(answers?.onService ?? unknown),
    };

    const write = vi.fn(async (file: MetadataFile) => {
      if (disk.full) throw new Error("disk full");
      saved = structuredClone(file);
    });

    const store = metadataStore({
      read: async () => structuredClone(initial),
      write,
      client: answers && client,
      region: "NL",
      now: () => clock.time,
      onChange: ({ content }) => told.push(content),
      ...overrides,
    });

    /** One whole run. It doesn't flush, which would save again. */
    const run = async (language = "en") => {
      store.want(wanted(), language);
      await vi.waitFor(() => expect(store.status().fetching).toBe(false));
    };

    return { store, client, write, clock, disk, told, saved: () => saved, run };
  }

  it("writes nothing for runs that find everything kept, and still tells of each", async () => {
    const { store, client, write, told, run } = kept({
      version: 1,
      entries: { "movie:1": entry(1) },
      services: servicesOf(1),
    });

    await run();
    expect(told).toEqual([true, false, false]);
    await run("nl");
    expect(told).toEqual([true, false, false, false, false]);
    await store.close();

    expect(client.details).not.toHaveBeenCalled();
    expect(client.services).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("writes at the next run what a failed write left, with everything else kept", async () => {
    const { client, write, disk, saved, run } = kept(
      { version: 1, entries: {}, services: servicesOf(1) },
      { details: async () => ({ ...known, name: "Title" }) },
    );

    disk.full = true;
    await run();
    expect(write).toHaveBeenCalledTimes(1);
    expect(saved()?.entries).toEqual({});

    disk.full = false;
    await run();
    expect(client.details).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect(saved()?.entries["movie:1"]?.names).toEqual({ en: "Title" });

    // Saved now, so the run after that has nothing left to write.
    await run();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("writes what it was given unsaved, at each save until a write succeeds", async () => {
    const given = {
      version: 1,
      entries: { "movie:1": entry(1) },
      services: servicesOf(1),
    } as const;

    const { client, write, disk, saved, run } = kept(given, {}, { unsaved: true });

    disk.full = true;
    await run();
    const failed = write.mock.calls.length;
    expect(failed).toBeGreaterThan(0);

    disk.full = false;
    await run();
    expect(write).toHaveBeenCalledTimes(failed + 1);
    expect(saved()).toEqual(given);

    await run();
    expect(write).toHaveBeenCalledTimes(failed + 1);
    expect(client.details).not.toHaveBeenCalled();
  });

  it("looks through the kept titles once, not after each title TMDB doesn't answer for", async () => {
    vi.useFakeTimers();
    const titles = 1000;
    /** Times the clock was read: each look through the kept titles reads it for every one. */
    let looks = 0;

    const details = vi.fn<Tmdb["details"]>(async () => {
      throw new TmdbError({ kind: "unavailable", detail: "offline" });
    });

    const { store, write } = kept(
      {
        version: 1,
        entries: Object.fromEntries(
          Array.from({ length: titles }, (_, id) => [`movie:${1000 + id}`, { at: Date.now() }]),
        ),
      },
      { details },
      {
        now: () => {
          looks++;

          return Date.now();
        },
      },
    );

    await store.flush();
    // Long enough since the last save for the next to be due.
    await vi.advanceTimersByTimeAsync(60_000);
    looks = 0;
    store.want(
      Array.from({ length: 20 }, (_, id) => ({ kind: "movie", tmdbId: String(id), addedAt: id })),
    );

    for (let turn = 0; turn < 100 && store.status().fetching; turn++) {
      await vi.runOnlyPendingTimersAsync();
    }

    expect(store.status()).toMatchObject({ known: 0, fetching: false });
    expect(details).toHaveBeenCalledTimes(20 * 3);
    // Once while fetching and once as the run ends.
    expect(looks).toBeGreaterThan(2 * titles);
    expect(looks).toBeLessThan(3 * titles);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    {
      what: "a title no longer listed",
      initial: {
        version: 1,
        entries: { "movie:1": entry(1), "movie:2": entry(181) },
        services: servicesOf(1),
      },
      left: { version: 1, entries: { "movie:1": entry(1) }, services: servicesOf(1) },
    },
    {
      what: "services TMDB gives no new answer for",
      initial: { version: 1, entries: { "movie:1": entry(1) }, services: servicesOf(181) },
      left: { version: 1, entries: { "movie:1": entry(1) }, services: null },
    },
  ] satisfies { what: string; initial: MetadataFile; left: MetadataFile }[])(
    "drops from the file $what once six months pass while the app is open",
    async ({ initial, left }) => {
      const { client, write, clock, saved, run } = kept(initial);

      await run();
      expect(write).not.toHaveBeenCalled();

      clock.time += 2 * DAY;
      await run();
      expect(client.details).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledTimes(1);
      expect(saved()).toEqual(left);
    },
  );

  it("drops from the file what is past six months as it loads, without a key", async () => {
    const { write, saved } = kept(
      {
        version: 1,
        entries: { "movie:1": entry(1) },
        services: servicesOf(183),
      },
      null,
    );

    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    expect(saved()).toEqual({ version: 1, entries: { "movie:1": entry(1) }, services: null });
  });

  it.each([
    {
      what: "an answer that only got a new date",
      initial: { version: 1, entries: { "movie:1": entry(151) }, services: servicesOf(1) },
      answers: { details: async () => ({ ...known, name: "Title" }) },
      left: { version: 1, entries: { "movie:1": entry(0) }, services: servicesOf(1) },
    },
    {
      what: "a title TMDB no longer knows",
      initial: { version: 1, entries: { "movie:1": entry(151) }, services: servicesOf(1) },
      answers: {},
      left: {
        version: 1,
        entries: { "movie:1": { at: START, missing: true } },
        services: servicesOf(1),
      },
    },
    {
      what: "a new title TMDB doesn't know",
      initial: { version: 1, entries: {}, services: servicesOf(1) },
      answers: {},
      left: {
        version: 1,
        entries: { "movie:1": { at: START, missing: true } },
        services: servicesOf(1),
      },
    },
    {
      what: "new services",
      initial: { version: 1, entries: { "movie:1": entry(1) }, services: servicesOf(8) },
      answers: {
        services: async (kind) =>
          kind === "movie" ? [{ id: 1, name: "Cinema", priority: 1 }] : [],
        onService: async () => ({ ids: ["1"], pages: 1 }),
      },
      left: { version: 1, entries: { "movie:1": entry(1) }, services: servicesOf(0) },
    },
  ] satisfies {
    what: string;
    initial: MetadataFile;
    answers: Partial<Tmdb>;
    left: MetadataFile;
  }[])("still writes $what", async ({ initial, answers, left }) => {
    const { write, saved, run } = kept(initial, answers);
    await run();
    expect(write).toHaveBeenCalledTimes(1);
    expect(saved()).toEqual(left);
  });
});
