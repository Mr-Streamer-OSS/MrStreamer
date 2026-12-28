import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { startFakeProvider } from "../../desktop/test/fake-provider.ts";
import { sourcesOwner } from "../src/connect/sources.ts";
import type { Authority } from "../src/platform/credentials.ts";
import { nothingSaved } from "./nothing-saved.ts";

// A saved playlist link at a launch and at Try again: asked for once, its one answer checked as a
// new sign-in's is and listed only when all of it is in. A new sign-in is checked before anything
// is saved, and an Xtream account's login before its lists.

const MEGABYTE = 1024 * 1024;
const ID = "saved";

const entry = (name: string) =>
  `#EXTINF:-1 tvg-id="${name}" group-title="News",${name}\nhttp://cdn.example/${name}.ts\n`;

const playlist = (...names: string[]) => `#EXTM3U\n${names.map(entry).join("")}`;

/** A phone with `authority` saved, or with nothing, and its sources as a launch makes them. */
function phone(fetchImpl: typeof fetch, authority?: Authority) {
  const sealed = new Map(authority ? [[ID, authority]] : []);

  const files = new Map(
    authority && [
      [
        "sources.json",
        JSON.stringify({
          version: 1,
          sources: [{ id: ID, kind: authority.kind, label: "lists.example" }],
        }),
      ],
    ],
  );

  const sources = sourcesOwner({
    saved: nothingSaved,
    credentials: {
      read: async (id) => sealed.get(id) ?? null,
      mark: async () => "mark",
      write: async (id, given) => (sealed.set(id, given), "mark"),
      remove: async (id) => void sealed.delete(id),
      retain: async () => {},
    },
    readJson: (name, decode) =>
      files.has(name) ? decode(JSON.parse(files.get(name)!)) : { kind: "missing" },
    writeJson: (name, value) => void files.set(name, JSON.stringify(value)),
    fetch: fetchImpl,
    userAgent: "test",
  });

  const channels = () => {
    const state = sources.state.get();

    return state.kind === "ready" ? state.sources[0]?.channels : undefined;
  };

  return {
    sources,
    sealed,
    files,
    channels,
    settled: async () => {
      await expect.poll(() => channels()?.kind, { timeout: 10_000 }).not.toBe("loading");

      return channels();
    },
    /** The addresses a tap plays without reading the playlist again. */
    playable: () => {
      const loaded = sources.playlist(ID);

      return loaded && [...loaded.streams.values()].map((stream) => stream.url);
    },
  };
}

describe("a saved playlist link", () => {
  /** What its host answers, and how many requests it takes before it answers 429. */
  const host = {
    asked: 0,
    limit: Number.POSITIVE_INFINITY,
    answer: (_response: ServerResponse): void => {},
  };

  let link = "";

  const says =
    (body: string, headers: Record<string, string> = {}, status = 200) =>
    (response: ServerResponse) =>
      void response.writeHead(status, headers).end(body);

  /** Sends `body` and says there is more to come. */
  const begins =
    (body: string, headers: Record<string, string> = {}) =>
    (response: ServerResponse) =>
      void response.writeHead(200, headers).write(body);

  beforeEach(async () => {
    Object.assign(host, { asked: 0, limit: Number.POSITIVE_INFINITY, answer: says("") });

    const server = createServer((_, response) => {
      if (++host.asked > host.limit) response.writeHead(429).end();
      else host.answer(response);
    });

    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    link = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tv.m3u?token=t0k3n`;

    return async () => {
      server.closeAllConnections();
      await new Promise((closed) => server.close(closed));
    };
  });

  /** A phone whose link listed the channel One, with nothing asked of the host since. */
  async function used() {
    host.answer = says(playlist("One"));
    const app = phone(fetch, { kind: "m3u", link });
    await app.sources.restore();
    expect(await app.settled()).toMatchObject({ kind: "ready", rows: [{ title: "One" }] });
    expect(app.playable()).toEqual(["http://cdn.example/One.ts"]);
    host.asked = 0;

    return app;
  }

  const ONE = { rows: [expect.objectContaining({ title: "One" })] };

  it("lists its channels at a launch with one request, a second being refused", async () => {
    host.answer = says(playlist("One", "Two"));
    host.limit = 1;
    const app = phone(fetch, { kind: "m3u", link });
    await app.sources.restore();

    expect(await app.settled()).toMatchObject({
      kind: "ready",
      rows: [{ title: "One" }, { title: "Two" }],
    });
    expect(app.playable()).toEqual(["http://cdn.example/One.ts", "http://cdn.example/Two.ts"]);
    expect(host.asked).toBe(1);
  });

  it("lists its channels at Try again with one request, a second being refused", async () => {
    const app = await used();
    host.answer = says(playlist("Two"));
    host.limit = 1;
    app.sources.retry(ID);

    expect(await app.settled()).toMatchObject({ kind: "ready", rows: [{ title: "Two" }] });
    expect(app.playable()).toEqual(["http://cdn.example/Two.ts"]);
    expect(host.asked).toBe(1);
  });

  it.each([
    ["an #EXTINF first", entry("Two"), ["Two"]],
    ["blank lines first", `\uFEFF\r\n\r\n${playlist("Two")}`, ["Two"]],
    ["a first line without an ending", "#EXTM3U", []],
  ])("takes %s for a playlist, as signing in does", async (_, body, titles) => {
    host.answer = says(body);
    const app = phone(fetch, { kind: "m3u", link });
    await app.sources.restore();

    expect(await app.settled()).toMatchObject({
      kind: "ready",
      rows: titles.map((title) => ({ title })),
    });
    const fresh = phone(fetch);
    await fresh.sources.restore();
    expect(await fresh.sources.connect({ server: link, username: "", password: "" })).toMatchObject(
      { kind: "connected" },
    );
  });

  const LOGIN_PAGE = "<!DOCTYPE html>\n<html><body>Sign in to your provider</body></html>\n";
  const DECLARED = { "content-length": String(70 * MEGABYTE) };

  describe.each<[string, () => (response: ServerResponse) => void]>([
    ["an HTML login page", () => says(LOGIN_PAGE)],
    ["an HTML login page on one line without an ending", () => says(LOGIN_PAGE.replace("\n", ""))],
    ["an HTML page said to be 70 MB", () => begins(LOGIN_PAGE, DECLARED)],
    ["nothing at all", () => says("")],
    ["blank lines alone", () => says("\r\n\r\n")],
    ["entries under a line that starts no playlist", () => says(`Channels\n${entry("Two")}`)],
    ["more than 64 KiB without a line ending", () => begins("x".repeat(200_000))],
    [
      "an #EXTM3U line a byte longer than 64 KiB, said to be 70 MB",
      () => begins(`${"#EXTM3U".padEnd(65_537)}\n${entry("Two")}`, DECLARED),
    ],
    [
      "more than 64 KiB of #EXTM3U line",
      () => begins(`#EXTM3U x="${"x".repeat(300_000)}"\n${entry("Two")}`),
    ],
  ])("that answers with %s", (_, answer) => {
    const refused = { kind: "failed", error: { kind: "incomplete-login" } };

    it("asks for the login again and keeps no address of the list before", async () => {
      const app = await used();
      host.answer = answer();
      app.sources.retry(ID);

      expect(await app.settled()).toMatchObject({ ...refused, channels: ONE.rows });
      expect(app.playable()).toBeNull();
      expect(host.asked).toBe(1);
    });

    it("asks for the login again at a launch, listing nothing", async () => {
      host.answer = answer();
      const app = phone(fetch, { kind: "m3u", link });
      await app.sources.restore();

      expect(await app.settled()).toMatchObject(refused);
      expect(app.channels()).not.toHaveProperty("channels");
      expect(app.playable()).toBeNull();
      expect(host.asked).toBe(1);
    });

    it("is not saved by a new sign-in, asked once", async () => {
      host.answer = answer();
      const app = phone(fetch);
      await app.sources.restore();

      expect(await app.sources.connect({ server: link, username: "", password: "" })).toMatchObject(
        refused,
      );
      expect([app.sealed.size, app.files.size, host.asked]).toEqual([0, 0, 1]);
    });
  });

  it.each([401, 403, 404, 410])("keeps no address of the list before on a %i", async (status) => {
    const app = await used();
    host.answer = says("", {}, status);
    app.sources.retry(ID);

    expect(await app.settled()).toMatchObject({
      kind: "failed",
      error: { kind: "incomplete-login" },
      channels: ONE.rows,
    });
    expect(app.playable()).toBeNull();
    expect(host.asked).toBe(1);
  });

  it.each<[string, () => (response: ServerResponse) => void, object]>([
    ["a 429", () => says("", {}, 429), { kind: "provider-error", status: 429 }],
    ["a 503", () => says("", {}, 503), { kind: "provider-error", status: 503 }],
    [
      "a playlist said to be 70 MB",
      () => begins(playlist("Two"), DECLARED),
      { kind: "unexpected", detail: expect.stringContaining("64 MB") },
    ],
    [
      "a playlist that turns out larger than 64 MB",
      () => (response) => {
        response.writeHead(200).write(playlist("Two"));
        response.write(`${"#".repeat(MEGABYTE - 1)}\n`.repeat(65));
      },
      { kind: "unexpected", detail: expect.stringContaining("64 MB") },
    ],
    [
      "a connection cut after some channels",
      () => (response) =>
        void response.writeHead(200).write(playlist("Two"), () => response.destroy()),
      { kind: "unreachable" },
    ],
  ])("keeps the list before, addresses included, on %s", async (_, answer, error) => {
    const app = await used();
    host.answer = answer();
    app.sources.retry(ID);

    expect(await app.settled()).toMatchObject({ kind: "failed", error, channels: ONE.rows });
    expect(app.playable()).toEqual(["http://cdn.example/One.ts"]);
    expect(host.asked).toBe(1);
  });

  it("is checked by a request of its own at a new sign-in, before anything is saved", async () => {
    let savedAtFirst: number[] = [];
    host.answer = says(playlist("One"));
    const app = phone(fetch);
    await app.sources.restore();
    const { answer } = host;

    host.answer = (response) => {
      if (host.asked === 1) savedAtFirst = [app.sealed.size, app.files.size];
      answer(response);
    };

    expect(await app.sources.connect({ server: link, username: "", password: "" })).toMatchObject({
      kind: "connected",
    });
    expect(savedAtFirst).toEqual([0, 0]);
    expect([app.sealed.size, app.files.size]).toEqual([1, 1]);
    expect(await app.settled()).toMatchObject({ kind: "ready", ...ONE });
    expect(host.asked).toBe(2);
  });
});

describe("a saved playlist link's time limits", () => {
  /** A request, whose `begin` answers with a first piece of a body that stays open. */
  interface Asked {
    begin(text: string, status?: number, headers?: Record<string, string>): void;
    more(text: string): void;
    end(): void;
    lose(): void;
    /** Whether its body was let go of. */
    dropped: boolean;
  }

  let requests: Asked[] = [];
  /** Whether a body goes on once its request is given up, as not every runtime ends one. */
  let deaf = false;
  /** How many whole reads were given their 90 seconds, a time that can't be taken back. */
  let wholeReads = 0;

  /** The time limits still running that could be taken back. */
  const limits = () => vi.getTimerCount() - wholeReads;

  const fetchImpl: typeof fetch = (_, init) =>
    new Promise((resolve, reject) => {
      const signal = init!.signal!;
      let body: ReadableStreamDefaultController<Uint8Array>;
      const encode = (text: string) => new TextEncoder().encode(text);

      signal.addEventListener("abort", () => {
        reject(signal.reason);

        if (!deaf) body?.error(signal.reason);
      });

      const asked: Asked = {
        dropped: false,
        begin(text, status = 200, headers = {}) {
          const stream = new ReadableStream({
            start: (made) => void (body = made),
            cancel: () => void (asked.dropped = true),
          });

          const response = new Response(null, { status, headers });
          // React Native's types take no stream for a body; the tests' fetch has one all the same.
          resolve(Object.defineProperty(response, "body", { value: stream }));

          if (text) body.enqueue(encode(text));
        },
        more: (text) => body.enqueue(encode(text)),
        end: () => body.close(),
        lose: () => reject(new TypeError("Network request failed")),
      };

      requests.push(asked);
    });

  beforeEach(() => {
    requests = [];
    deaf = false;
    wholeReads = 0;
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());

    // Node's own keeps real time.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const timer = new AbortController();

      if (ms === 90_000) wholeReads++;
      setTimeout(() => timer.abort(new DOMException("Timed out", "TimeoutError")), ms);

      return timer.signal;
    });

    onTestFinished(() => timeout.mockRestore());
  });

  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  /** A phone whose link listed the channel One, and the request Try again just made. */
  async function retried() {
    const app = phone(fetchImpl, { kind: "m3u", link: "https://lists.example/tv.m3u?token=t0k3n" });
    await app.sources.restore();
    await pass(0);
    requests[0]!.begin(playlist("One"));
    requests[0]!.end();
    await pass(100);
    expect(app.channels()).toMatchObject({ kind: "ready", rows: [{ title: "One" }] });
    app.sources.retry(ID);
    await pass(0);
    expect(requests).toHaveLength(2);

    return { ...app, request: requests[1]! };
  }

  const late = {
    kind: "failed",
    error: { kind: "unreachable", detail: "The server did not answer in time." },
    channels: [{ title: "One" }],
  };

  it.each<[string, (request: Asked) => void]>([
    ["never answers", () => {}],
    ["answers without a body", (request) => request.begin("")],
    ["stops in its first line", (request) => request.begin('#EXTM3U x-tvg-url="https://')],
    ["sends blank lines alone", (request) => request.begin("\r\n\r\n")],
  ])("gives up after 15 seconds on a host that %s", async (_, answer) => {
    const { request, channels, playable } = await retried();
    answer(request);
    await pass(14_999);
    expect(channels()?.kind).toBe("loading");
    await pass(1);
    expect(channels()).toMatchObject(late);
    expect(playable()).toEqual(["http://cdn.example/One.ts"]);
    expect(requests).toHaveLength(2);
  });

  it("gives up after 15 seconds though the answer goes on without its request", async () => {
    deaf = true;
    const { request, channels, playable } = await retried();
    request.begin("\r\n");
    await pass(14_999);
    request.more("#EXTM3U");
    expect(channels()?.kind).toBe("loading");
    await pass(1);
    expect(channels()).toMatchObject(late);
    expect(playable()).toEqual(["http://cdn.example/One.ts"]);
    expect(request.dropped).toBe(true);
  });

  it.each<[string, (app: Awaited<ReturnType<typeof retried>>) => void | Promise<void>]>([
    ["Try again", ({ sources }) => sources.retry(ID)],
    ["Remove", ({ sources }) => sources.remove(ID)],
  ])("lets go of an answer that goes on without its request, at %s", async (_, leave) => {
    deaf = true;
    const app = await retried();
    app.request.begin(playlist("Two"));
    await pass(20_000);
    expect(app.request.dropped).toBe(false);
    app.request.more(entry("Three"));
    leave(app);
    await pass(0);
    expect(app.request.dropped).toBe(true);
  });

  it.each<[string, string, (app: Awaited<ReturnType<typeof retried>>) => void | Promise<void>]>([
    ["the first line is in", "loading", ({ request }) => request.begin("#EXTM3U\n")],
    [
      "the list is in",
      "ready",
      ({ request }) => {
        request.begin(playlist("Two"));
        request.end();
      },
    ],
    ["the link is refused", "failed", ({ request }) => request.begin("", 403)],
    ["the connection is lost", "failed", ({ request }) => request.lose()],
    ["the answer is no playlist", "failed", ({ request }) => request.begin("<html>\n")],
    [
      "the playlist is too large",
      "failed",
      ({ request }) => request.begin("#EXTM3U\n", 200, { "content-length": String(70 * MEGABYTE) }),
    ],
    ["the source is removed", "gone", ({ sources }) => sources.remove(ID)],
  ])("stops the first line's 15 seconds once %s", async (_, kind, happen) => {
    const app = await retried();
    expect(limits()).toBe(1);
    happen(app);
    await pass(100);
    expect(app.channels()?.kind ?? "gone").toBe(kind);
    expect(limits()).toBe(0);
  });

  it("gives the rest 90 seconds from the request once the first line is in, listing none of it before", async () => {
    const { request, channels, playable } = await retried();
    await pass(14_000);
    request.begin(playlist("Two"));
    await pass(75_999);
    expect(channels()).toMatchObject({ kind: "loading", channels: [{ title: "One" }] });
    expect(playable()).toEqual(["http://cdn.example/One.ts"]);
    await pass(1);
    expect(channels()).toMatchObject(late);
    expect(playable()).toEqual(["http://cdn.example/One.ts"]);
  });

  it("lists a playlist whose end takes longer than its first line may", async () => {
    const { request, channels, playable } = await retried();
    request.begin(playlist("Two"));
    await pass(60_000);
    request.more(entry("Three"));
    request.end();
    await pass(100);
    expect(channels()).toMatchObject({
      kind: "ready",
      rows: [{ title: "Two" }, { title: "Three" }],
    });
    expect(playable()).toEqual(["http://cdn.example/Two.ts", "http://cdn.example/Three.ts"]);
  });

  it("gives the list 90 seconds to begin right after a new sign-in's check", async () => {
    const app = phone(fetchImpl);
    await app.sources.restore();

    const connecting = app.sources.connect({
      server: "https://lists.example/tv.m3u",
      username: "",
      password: "",
    });

    await pass(0);
    requests[0]!.begin("#EXTM3U\n");
    expect(await connecting).toMatchObject({ kind: "connected" });
    await pass(89_999);
    expect(requests).toHaveLength(2);
    expect(app.channels()?.kind).toBe("loading");
    await pass(1);
    expect(app.channels()).toMatchObject({ kind: "failed", error: late.error });
  });
});

describe("a saved Xtream account", () => {
  /** A phone with an account whose password is `password`, and what it asks the panel for. */
  async function account(password: string) {
    const panel = await startFakeProvider({ username: "viewer", password: "right", channels: 4 });
    onTestFinished(() => panel.close());
    const asked: (string | null)[] = [];

    const app = phone(
      (input, init) => {
        asked.push(new URL(String(input)).searchParams.get("action"));

        return fetch(input, init);
      },
      { kind: "xtream", server: panel.url, username: "viewer", password },
    );

    await app.sources.restore();
    await app.settled();

    return { ...app, asked };
  }

  it("has its login checked before its lists, at a launch and at Try again", async () => {
    const { sources, channels, settled, asked } = await account("right");
    const lists = asked.slice(1);
    expect(channels()?.kind).toBe("ready");
    expect(asked[0]).toBeNull();
    expect(lists).toContain("get_live_streams");
    expect(lists).not.toContain(null);

    asked.length = 0;
    sources.retry(ID);
    await settled();
    expect(asked[0]).toBeNull();
    expect(asked.slice(1).toSorted()).toEqual(lists.toSorted());
  });

  it("asks for no list with a login that is refused", async () => {
    const { channels, asked } = await account("wrong");
    expect(channels()).toMatchObject({ kind: "failed", error: { kind: "invalid-login" } });
    expect(asked).toEqual([null]);
  });
});
