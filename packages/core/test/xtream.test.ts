import type { Json } from "@mrstreamer/contracts/json";
// The live and catch-up addresses the Xtream adapter gives each app's player: MPEG-TS for the
// desktop app's, HLS for AVPlayer on iOS. Panels serve both from the same login.
import { AppFailure } from "@mrstreamer/contracts/errors";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../src/i18n.ts";
import { bodySize, describeNetworkError, httpsUnavailable, xtreamProvider } from "../src/xtream.ts";
import { defined } from "../src/defined.ts";

const account = { server: "http://panel.test:8080", username: "fixture user", password: "p/w" };
const unused: typeof fetch = () => Promise.reject(new Error("no request expected"));

describe("Xtream live streams", () => {
  it("asks for MPEG-TS unless told otherwise", async () => {
    const provider = xtreamProvider(account, { userAgent: "fixture", fetch: unused });
    expect(await provider.liveStream("1001")).toEqual({
      url: "http://panel.test:8080/live/fixture%20user/p%2Fw/1001.ts",
      format: "mpegts",
    });
  });

  it("asks for HLS for a player that takes only HLS", async () => {
    const provider = xtreamProvider(account, { userAgent: "fixture", fetch: unused, live: "hls" });
    expect(await provider.liveStream("1001")).toEqual({
      url: "http://panel.test:8080/live/fixture%20user/p%2Fw/1001.m3u8",
      format: "hls",
    });
  });
});

describe("Xtream lists read a piece at a time", () => {
  /** What the apps with one JS thread do, telling `paused` of each pause between steps. */
  function paced(answer: string, paused = () => {}) {
    const provider = xtreamProvider(account, {
      userAgent: "fixture",
      fetch: async (input) => {
        const action = new URL(String(input)).searchParams.get("action") ?? "";

        return new Response(action === "get_live_streams" ? answer : "[]");
      },
      inTasks: async (steps) => {
        for (;;) {
          const next = steps.next();

          if (next.done) return next.value;
          paused();
        }
      },
    });

    return provider;
  }

  const whole = (answer: string) =>
    xtreamProvider(account, {
      userAgent: "fixture",
      fetch: async (input) =>
        new Response(String(input).includes("get_live_streams") ? answer : "[]"),
    });

  const plot = "x".repeat(2000);

  const list = (name: (at: number) => string, more: Readonly<Record<string, Json>> = {}) =>
    Array.from({ length: 1000 }, (_, at) => ({ stream_id: at, plot, name: name(at), ...more }));

  it.each([
    ["plain rows", JSON.stringify(list((at) => `News ${at}`))],
    ["names that look like the end of a row", JSON.stringify(list(() => 'A},{"stream_id":1},{B'))],
    [
      "such a name after many plain rows",
      JSON.stringify([
        ...list(String).slice(0, 600),
        ...list(() => `${"A".repeat(300_000)}},{B`).slice(0, 2),
        ...list(String),
      ]),
    ],
    [
      "rows holding lists of their own",
      JSON.stringify(list(String, { tags: [{ a: plot }, { b: plot }] })),
    ],
    ["rows written with spaces", JSON.stringify(list(String), null, 1)],
    ["an object keyed by index", JSON.stringify({ ...list(String) })],
    ["a list holding more than rows", JSON.stringify([...list(String), 7, null, ...list(String)])],
  ])("reads %s as in one go", async (_, answer) => {
    const read = await paced(answer).liveCatalogue();
    expect(read.channels.length).toBeGreaterThanOrEqual(1000);
    expect(read).toEqual(await whole(answer).liveCatalogue());
  });

  it("pauses between the pieces of a long list, never parsing most of it in one step", async () => {
    const answer = JSON.stringify(list((at) => `News ${at}`));
    const parse = vi.spyOn(JSON, "parse");
    const steps: number[] = [];

    const step = () => {
      steps.push(parse.mock.calls.reduce((length, [text]) => length + text.length, 0));
      parse.mockClear();
    };

    try {
      await paced(answer, step).liveCatalogue();
      step();
      expect(steps.reduce((all, length) => all + length, 0)).toBeGreaterThan(2_000_000);
      expect(Math.max(...steps)).toBeLessThan(300_000);
    } finally {
      parse.mockRestore();
    }
  });

  it.each([
    ["cut short", (answer: string) => answer.slice(0, -5000)],
    [
      "broken in the middle",
      (answer: string) => `${answer.slice(0, 900_000)}"${answer.slice(900_000)}`,
    ],
    ["followed by something else", (answer: string) => `${answer}<html>`],
  ])("refuses a list %s", async (_, broken) => {
    const answer = broken(JSON.stringify(list(String)));

    const failure = await whole(answer)
      .liveCatalogue()
      .catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(AppFailure);
    await expect(paced(answer).liveCatalogue()).rejects.toMatchObject({
      error: (failure as AppFailure).error,
    });
  });
});

// Catch-up recordings come in the format live channels are asked for, on the panel's own clock:
// MPEG-TS for the desktop app, which passes no `live`, and HLS for iOS.
describe("Xtream catch-up recordings", () => {
  const panel: typeof fetch = async () =>
    Response.json({ user_info: { auth: 1 }, server_info: { timezone: "Europe/Amsterdam" } });

  // 14:05:30 UTC on 13 October 2026, for an hour: 16:05 in Amsterdam, from the minute before.
  const window = { start: Date.UTC(2026, 9, 13, 14, 5, 30), end: Date.UTC(2026, 9, 13, 15, 5) };

  it.each([
    { live: undefined, extension: "ts", format: "mpegts" },
    { live: "hls", extension: "m3u8", format: "hls" },
  ] as const)("asks for $format given live: $live", async ({ live, extension, format }) => {
    const provider = xtreamProvider(account, {
      userAgent: "fixture",
      fetch: panel,
      ...defined({ live }),
    });

    expect(await provider.archiveStream("1001", window)).toEqual({
      url: `http://panel.test:8080/timeshift/fixture%20user/p%2Fw/60/2026-10-13:16-05/1001.${extension}`,
      format,
      start: Date.UTC(2026, 9, 13, 14, 5),
    });
  });
});

// Some panels answer a catalogue action with the login's refusal and HTTP 200 instead of an
// error. Only an answer whose `user_info` is an object without a true `auth` is one.
describe("Xtream catalogue answers", () => {
  const categories = [{ category_id: "1", category_name: "News" }];
  const row = { stream_id: 7, series_id: 7, name: "Seven", category_id: "1" };

  /** A provider whose lists answer `list`, and whose categories answer `categoryList`. */
  const answering = (list: Json, categoryList: Json = categories) =>
    xtreamProvider(account, {
      userAgent: "fixture",
      fetch: async (input) => {
        const action = new URL(String(input)).searchParams.get("action") ?? "";

        return Response.json(action.endsWith("categories") ? categoryList : list);
      },
    });

  it.each([
    { user_info: { auth: 0 } },
    { user_info: { auth: "0", status: "Disabled" } },
    { user_info: { auth: false } },
    { user_info: { auth: null } },
    { user_info: {} },
  ])("refuses the login when a list answers %j", async (refusal) => {
    const lists = answering(refusal);
    await expect(lists.liveCatalogue()).rejects.toMatchObject({ error: { kind: "invalid-login" } });
    await expect(lists.onDemandCatalogue()).rejects.toMatchObject({
      error: { kind: "invalid-login" },
    });
    const categoryLists = answering([row], refusal);
    await expect(categoryLists.liveCatalogue()).rejects.toMatchObject({
      error: { kind: "invalid-login" },
    });
    await expect(categoryLists.onDemandCatalogue()).rejects.toMatchObject({
      error: { kind: "invalid-login" },
    });
  });

  it("reads lists as arrays or keyed objects", async () => {
    for (const list of [[row], { 0: row }]) {
      const live = await answering(list).liveCatalogue();
      expect(live).toEqual({
        categories: [{ id: "1", name: "News" }],
        channels: [
          {
            id: "7",
            name: "Seven",
            number: null,
            logoUrl: null,
            categoryIds: ["1"],
            guideId: null,
            adult: false,
            catchupDays: null,
          },
        ],
      });
      const titles = await answering(list).onDemandCatalogue();
      expect(titles.movies.map((movie) => movie.id)).toEqual(["7"]);
      expect(titles.series.map((series) => series.id)).toEqual(["7"]);
    }
  });

  it.each([
    { user_info: { auth: 1 } },
    { user_info: { auth: "1" } },
    { user_info: [] },
    { user_info: null },
    { user_info: { auth: {} } },
    [],
  ])("lists nothing, without refusing the login, when a list answers %j", async (answer) => {
    const live = await answering(answer).liveCatalogue();
    expect(live.channels).toEqual([]);
    const titles = await answering(answer).onDemandCatalogue();
    expect(titles.movies).toEqual([]);
    expect(titles.series).toEqual([]);
  });
});

describe("describeNetworkError and httpsUnavailable", () => {
  afterEach(() => {
    setLanguage({ locale: "en-US", formats: "en-US" });
  });

  // Generic messages verify structured `.code` classification without text fallback.
  const structured = (code: string) =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("lookup failed"), { code }),
    });

  it.each([
    { name: "structured ENOTFOUND", cause: () => structured("ENOTFOUND") },
    { name: "structured EAI_AGAIN", cause: () => structured("EAI_AGAIN") },
    {
      name: "plain structured EAI_AGAIN cause",
      cause: () => ({ code: "EAI_AGAIN" }),
    },
    {
      name: "ENOTFOUND nested behind an unrecognized wrapper code",
      cause: () =>
        Object.assign(new Error("network failed"), {
          code: "ERR_NETWORK",
          cause: Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" }),
        }),
    },
    {
      name: "Android UnknownHostException",
      cause: () =>
        new TypeError(
          'Fetch failed: java.net.UnknownHostException: Unable to resolve host "missing.example.invalid": No address associated with hostname',
        ),
    },
    {
      name: "Android GaiException EAI_NODATA",
      cause: () =>
        new TypeError(
          "android.system.GaiException: android_getaddrinfo failed: EAI_NODATA (No address associated with hostname)",
        ),
    },
    {
      name: "unstructured getaddrinfo EAI_FAIL",
      cause: () => new TypeError("getaddrinfo EAI_FAIL missing.example.invalid"),
    },
    {
      name: "Chromium ERR_NAME_NOT_RESOLVED",
      cause: () => new TypeError("net::ERR_NAME_NOT_RESOLVED"),
    },
  ])("treats $name as host-not-found and suppresses HTTP fallback in EN and NL", ({ cause }) => {
    for (const [locale, expected] of [
      ["en-US", "The server name could not be found."],
      ["nl-NL", "De servernaam kon niet worden gevonden."],
    ] as const) {
      setLanguage({ locale, formats: locale });
      const detail = describeNetworkError(cause());
      expect(detail).toBe(expected);
      expect(
        httpsUnavailable({
          kind: "unreachable",
          server: "https://missing.example.invalid",
          detail,
        }),
      ).toBe(false);
    }
  });

  it("still suppresses HTTP fallback if the interface language changed after the DNS error", () => {
    setLanguage({ locale: "en-US", formats: "en-US" });
    expect(
      httpsUnavailable({
        kind: "unreachable",
        server: "https://missing.example.invalid",
        detail: "De servernaam kon niet worden gevonden.",
      }),
    ).toBe(false);
  });

  it.each([
    {
      name: "Android ConnectException on a hostname containing enotfound",
      cause: () =>
        new TypeError(
          "fetch failed: java.net.ConnectException: Failed to connect to enotfound.example.invalid/192.0.2.1:443",
        ),
    },
    {
      name: "TLS wrong version number",
      cause: () =>
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("wrong version number"), {
            code: "ERR_SSL_WRONG_VERSION_NUMBER",
          }),
        }),
    },
    {
      name: "Android certificate failure",
      cause: () =>
        new TypeError(
          "javax.net.ssl.SSLHandshakeException: java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.",
        ),
    },
    {
      name: "Android socket timeout",
      cause: () =>
        new TypeError(
          "Fetch failed: java.net.SocketTimeoutException: failed to connect to /192.0.2.1 (port 443) after 10000ms",
        ),
    },
  ])("preserves HTTP fallback for $name", ({ cause }) => {
    const detail = describeNetworkError(cause());
    expect(
      httpsUnavailable({ kind: "unreachable", server: "https://panel.example.invalid", detail }),
    ).toBe(true);
  });
});

describe("Xtream numeric header and account fields", () => {
  it("treats whitespace-only active_cons, max_connections and exp_date as unknown instead of 0", async () => {
    const provider = xtreamProvider(account, {
      userAgent: "fixture",
      fetch: async () =>
        Response.json({
          user_info: {
            auth: 1,
            status: "Active",
            exp_date: "   ",
            max_connections: "\t ",
            active_cons: "   ",
          },
        }),
    });

    expect(await provider.authenticate()).toEqual({
      state: "active",
      expiresAt: null,
      maxConnections: null,
      activeConnections: null,
    });
  });

  it("still parses trimmed integer strings including zero", async () => {
    const provider = xtreamProvider(account, {
      userAgent: "fixture",
      fetch: async () =>
        Response.json({
          user_info: {
            auth: 1,
            status: "Active",
            exp_date: " 1800000000 ",
            max_connections: " 2 ",
            active_cons: " 0 ",
          },
        }),
    });

    expect(await provider.authenticate()).toEqual({
      state: "active",
      expiresAt: new Date(1_800_000_000 * 1000).toISOString(),
      maxConnections: 2,
      activeConnections: 0,
    });
  });

  it("treats empty or whitespace-only Content-Length headers as unknown instead of 0", () => {
    expect(bodySize(new Response("", { headers: { "content-length": "" } }))).toBeNull();
    expect(bodySize(new Response("", { headers: { "content-length": "   " } }))).toBeNull();
    expect(bodySize(new Response("", { headers: { "content-length": "0" } }))).toBe(0);
    expect(bodySize(new Response("", { headers: { "content-length": " 42 " } }))).toBe(42);
  });
});
