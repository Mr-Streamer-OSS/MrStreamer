import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AppFailure } from "@mrstreamer/contracts/errors";
import {
  HEADER_BYTES,
  PLAYLIST_BYTES,
  PLAYLIST_ENTRIES,
  playlistLink,
  readText,
} from "../accounts/playlist.ts";

/** How many characters the parser was given, which no answer shows. */
const parsed = vi.hoisted(() => ({ characters: 0 }));

vi.mock("@mrstreamer/core/playlist/m3u", async (original) => {
  const m3u = await original<typeof import("@mrstreamer/core/playlist/m3u")>();

  return {
    ...m3u,
    m3uReader() {
      const reader = m3u.m3uReader();
      const { push } = reader;

      return Object.assign(reader, {
        push(text: string) {
          parsed.characters += text.length;

          return push(text);
        },
      });
    },
  };
});

// Reading a playlist link as both mobile apps do. Each app's own suite proves its reader or
// provider on it; these hold what both rely on.

const encode = (text: string) => new TextEncoder().encode(text);

/** A body of `pieces`, each made as it is asked for, and whether it was let go of. */
function body(pieces: Iterable<Uint8Array>) {
  const cancelled = vi.fn();
  const each = pieces[Symbol.iterator]();

  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const { done, value } = each.next();

        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: cancelled,
    },
    { highWaterMark: 0 },
  );

  return { stream, cancelled };
}

const copy = {
  refused: "refused",
  notAPlaylist: "not a playlist",
  tooLarge: "too large",
  tooMany: "too many",
};

const link = playlistLink("https://viewer:pass@lists.test/tv.m3u", {
  userAgent: "test",
  copy: () => copy,
});

/** The same link, for an app that has `open` drop what a caller gave up on. */
const dropping = playlistLink("https://viewer:pass@lists.test/tv.m3u", {
  userAgent: "test",
  copy: () => copy,
  dropAborted: true,
});

const failure = (kind: string, detail: string) => ({ error: { kind, detail } });

const entry = (name: string) => `#EXTINF:-1,${name}\nhttp://cdn.test/${name}\n`;

/** A playlist `size` bytes long, a megabyte at a time. */
function* sized(size: number) {
  yield encode("#EXTM3U\n");
  const line = encode(`${"#".repeat(1024 * 1024 - 1)}\n`);

  for (let left = size - 8; left > 0; left -= line.length)
    yield left < line.length ? line.subarray(line.length - left) : line;
}

describe("opening a playlist link", () => {
  it("asks as the app, with a time limit, and says how large the answer is", async () => {
    const send = vi.fn(
      async (_init: RequestInit) => new Response("#EXTM3U", { headers: { "content-length": "7" } }),
    );

    expect(await link.open(send, 1000)).toMatchObject({ size: 7 });
    const init = send.mock.calls[0]![0];
    expect(new Headers(init.headers).get("user-agent")).toBe("test");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([401, 403, 404, 410])("says the link was refused on %i", async (status) => {
    const send = async () => new Response(null, { status });
    await expect(link.open(send, 1000)).rejects.toMatchObject(
      failure("incomplete-login", "refused"),
    );
    // Another address, as a guide's, was no answer about the link.
    await expect(link.open(send, 1000, undefined, null)).rejects.toMatchObject({
      error: { kind: "provider-error", status },
    });
  });

  it("says any other status as it is, and lets go of its body", async () => {
    const { stream, cancelled } = body([encode("busy")]);
    await expect(
      link.open(async () => new Response(stream, { status: 503 }), 1000),
    ).rejects.toMatchObject({ error: { kind: "provider-error", status: 503 } });
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("names a lost connection by the link's origin alone, and leaves a caller's abort as it is", async () => {
    const lost = async () => {
      throw new TypeError("fetch failed");
    };

    await expect(link.open(lost, 1000)).rejects.toMatchObject({
      error: { kind: "unreachable", server: "https://lists.test" },
    });
    const signal = AbortSignal.abort();
    await expect(link.open(async () => Promise.reject(signal.reason), 1000, signal)).rejects.toBe(
      signal.reason,
    );
  });

  it("asks nothing for a caller that already gave up, told to drop it", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    onTestFinished(() => timeout.mockRestore());
    const send = vi.fn(async () => new Response("#EXTM3U"));
    const signal = AbortSignal.abort();
    await expect(dropping.open(send, 1000, signal)).rejects.toBe(signal.reason);
    expect(send).not.toHaveBeenCalled();
    expect(timeout).not.toHaveBeenCalled();
  });

  it.each([200, 403, 503])(
    "takes a %i that comes after the caller gave up for no answer, told to drop it, and lets go of its body",
    async (status) => {
      const stop = new AbortController();
      const { stream, cancelled } = body([encode("late")]);
      const refusal = vi.fn(dropping.refused);

      const late = async () => {
        stop.abort();

        return new Response(stream, { status });
      };

      await expect(dropping.open(late, 1000, stop.signal, refusal)).rejects.toBe(
        stop.signal.reason,
      );
      expect(refusal).not.toHaveBeenCalled();
      expect(cancelled).toHaveBeenCalledOnce();
    },
  );

  it("gives an answer that comes after the caller gave up whole, unless told to drop it", async () => {
    const stop = new AbortController();
    const { stream, cancelled } = body([encode(`#EXTM3U\n${entry("Late")}`)]);
    let asked: AbortSignal | null | undefined;

    const late = async (init: RequestInit) => {
      asked = init.signal;
      stop.abort();

      return new Response(stream);
    };

    const answer = await link.open(late, 1000, stop.signal);
    expect(asked?.reason).toBe(stop.signal.reason);
    expect((await link.entries(answer)).map((each) => each.name)).toEqual(["Late"]);
    expect(cancelled).not.toHaveBeenCalled();
    // One refused says so too.
    await expect(
      link.open(async () => new Response(null, { status: 403 }), 1000, stop.signal),
    ).rejects.toMatchObject(failure("incomplete-login", "refused"));
  });

  it("gives up once the time is over", async () => {
    const never = (init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });

    await expect(link.open(never, 1)).rejects.toMatchObject({ error: { kind: "unreachable" } });
  });
});

describe("reading a playlist", () => {
  it("gives every entry, a character split between pieces included", async () => {
    const bytes = encode(`#EXTM3U\n${entry("Één")}${entry("Two").trimEnd()}`);
    const pieces = Array.from(bytes, (_, at) => bytes.subarray(at, at + 1));
    const found = await link.entries({ body: body(pieces).stream, size: bytes.length });
    expect(found.map((each) => each.name)).toEqual(["Één", "Two"]);
  });

  it("stops at the entry looked for and lets go of the rest", async () => {
    const { stream, cancelled } = body([encode(`#EXTM3U\n${entry("One")}`), encode(entry("Two"))]);
    const names: string[] = [];

    await link.read(stream, (found) => {
      names.push(...found.map((each) => each.name));

      return names.includes("One");
    });
    expect(names).toEqual(["One"]);
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("says an answer that isn't a playlist, at its first line", async () => {
    const { stream, cancelled } = body([encode("<html>\n"), encode("more")]);
    await expect(link.entries({ body: stream, size: null })).rejects.toMatchObject(
      failure("unreachable", "not a playlist"),
    );
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("tells an empty answer from one that isn't a playlist", async () => {
    expect(await link.read(body([]).stream, () => false)).toBe(false);
    await expect(link.entries({ body: body([]).stream, size: null })).rejects.toMatchObject(
      failure("unreachable", "not a playlist"),
    );
  });

  it("reads up to the size limit and no byte more, declared or not", async () => {
    const entries = (size: number, declared: number | null = null) =>
      link.entries({ body: body(sized(size)).stream, size: declared });

    await expect(entries(PLAYLIST_BYTES, PLAYLIST_BYTES)).resolves.toEqual([]);
    const tooLarge = failure("unexpected", "too large");
    await expect(entries(PLAYLIST_BYTES + 1)).rejects.toMatchObject(tooLarge);
    await expect(entries(9, PLAYLIST_BYTES + 1)).rejects.toMatchObject(tooLarge);
  });

  it("parses nothing of the piece that goes past the size limit", async () => {
    const check = { passed: () => {}, failure: link.refused };
    const whole = new Uint8Array(PLAYLIST_BYTES + 1).fill(0x23);
    whole.set(encode("#EXTM3U\n"));

    const past = function* () {
      yield* sized(PLAYLIST_BYTES);
      yield encode(entry("Past"));
    };

    const read = async (pieces: Iterable<Uint8Array>, checked: boolean) => {
      parsed.characters = 0;
      await expect(
        link.read(body(pieces).stream, () => false, undefined, checked ? check : undefined),
      ).rejects.toMatchObject(failure("unexpected", "too large"));

      return parsed.characters;
    };

    expect(await read(past(), false)).toBe(PLAYLIST_BYTES);
    expect(await read(past(), true)).toBe(PLAYLIST_BYTES);
    expect(await read([whole], false)).toBe(0);
    // As far as a first line may go, to check it.
    expect(await read([whole], true)).toBe(HEADER_BYTES + 1);
  });

  it("reads up to the entry limit and no entry more", async () => {
    const thousand = encode(entry("One").repeat(1000));

    const pieces = [
      encode("#EXTM3U\n"),
      ...Array.from({ length: PLAYLIST_ENTRIES / 1000 }, () => thousand),
    ];

    expect(await link.entries({ body: body(pieces).stream, size: null })).toHaveLength(
      PLAYLIST_ENTRIES,
    );
    await expect(
      link.entries({ body: body([...pieces, encode(entry("Last"))]).stream, size: null }),
    ).rejects.toMatchObject(failure("unexpected", "too many"));
  });

  describe("that checks the link too", () => {
    /** Reads `pieces` checking their first line, with what was let go of and how often it passed. */
    function checking(pieces: Iterable<Uint8Array>, size: number | null = null) {
      const { stream, cancelled } = body(pieces);
      const passed = vi.fn();
      const failure = () => new AppFailure({ kind: "incomplete-login", detail: "sign in again" });
      const entries = link.entries({ body: stream, size }, undefined, { passed, failure });

      return { entries, passed, cancelled };
    }

    const signInAgain = failure("incomplete-login", "sign in again");

    it("says once that the first line is in, then gives every entry", async () => {
      const { entries, passed } = checking(
        ["#EXT", "M3U\n", entry("One"), entry("Two")].map(encode),
      );

      expect((await entries).map((each) => each.name)).toEqual(["One", "Two"]);
      expect(passed).toHaveBeenCalledOnce();
    });

    it.each<[string, readonly string[]]>([
      ["another first line", ["<html>\n", entry("One")]],
      ["another first line without an ending", ["<html>"]],
      ["nothing", []],
      ["blank lines alone", ["\r\n", "\n"]],
    ])("fails as the check says on %s, of any size", async (_, pieces) => {
      for (const size of [null, PLAYLIST_BYTES + 1]) {
        const { entries, passed } = checking(pieces.map(encode), size);
        await expect(entries).rejects.toMatchObject(signInAgain);
        expect(passed).not.toHaveBeenCalled();
      }
    });

    it.each<[string, (first: string, rest: string) => readonly string[]]>([
      ["ends in the piece it began in", (first, rest) => [first + rest]],
      ["ends in the next piece", (first, rest) => [first, rest]],
      ["came in many pieces", (first, rest) => [...(first.match(/.{1,9999}/g) ?? []), rest]],
    ])("takes a first line up to its own limit and no byte more, when it %s", async (_, pieces) => {
      const ending = `\r\n${entry("One")}`;

      for (const size of [null, PLAYLIST_BYTES + 1]) {
        // Two bytes to a character: the limit is in bytes.
        const line = `#EXTM3U ${"é".repeat((HEADER_BYTES - 8) / 2)}`;
        const longest = checking(pieces(line, ending).map(encode), size);

        if (size === null) expect(await longest.entries).toHaveLength(1);
        else
          await expect(longest.entries).rejects.toMatchObject(failure("unexpected", "too large"));

        const longer = checking(pieces(`${line}x`, ending).map(encode), size);
        await expect(longer.entries).rejects.toMatchObject(signInAgain);
        expect(longer.passed).not.toHaveBeenCalled();
        expect(longer.cancelled).toHaveBeenCalledOnce();
      }
    });

    it("gives the entries that came in one piece with the first line, however many", async () => {
      const names = Array.from({ length: 5000 }, (_, index) => `Één ${index}`);
      const { entries } = checking([encode(`#EXTM3U\n${names.map(entry).join("")}`)]);
      expect((await entries).map((each) => each.name)).toEqual(names);
    });

    it("keeps the size limit for a playlist, read or only declared", async () => {
      const tooLarge = failure("unexpected", "too large");
      await expect(checking(sized(PLAYLIST_BYTES + 1)).entries).rejects.toMatchObject(tooLarge);

      const declared = checking(
        ["#EXTM3U\n", entry("One"), entry("Two")].map(encode),
        PLAYLIST_BYTES + 1,
      );

      await expect(declared.entries).rejects.toMatchObject(tooLarge);
      expect(declared.cancelled).toHaveBeenCalledOnce();
    });

    it("tells a page larger than the size limit from a playlist, in one piece too", async () => {
      const page = new Uint8Array(PLAYLIST_BYTES + 1).fill(0x20);
      page.set(encode("<html>\n"));
      await expect(checking([page]).entries).rejects.toMatchObject(signInAgain);
    });
  });

  it("says a failure in the words of the moment it fails", async () => {
    let language = "en";

    const said = playlistLink("https://lists.test/tv.m3u", {
      userAgent: "test",
      copy: () => ({ ...copy, notAPlaylist: language }),
    });

    language = "nl";
    await expect(said.entries({ body: body([]).stream, size: null })).rejects.toMatchObject(
      failure("unreachable", "nl"),
    );
  });

  it("types a connection lost on the way, but no failure once the caller gave up", async () => {
    const lost = () => Promise.reject(new TypeError("terminated"));
    await expect(link.typed(undefined, lost)).rejects.toMatchObject({
      error: { kind: "unreachable", server: "https://lists.test" },
    });
    await expect(link.typed(AbortSignal.abort(), lost)).rejects.toThrow("terminated");
    const known = new AppFailure({ kind: "provider-error", status: 500 });
    await expect(link.typed(undefined, () => Promise.reject(known))).rejects.toBe(known);
  });

  it("ends at an abort, though the body never answers or has text waiting", async () => {
    const stop = new AbortController();
    const cancelled = vi.fn();
    const silent = new ReadableStream<Uint8Array>({ cancel: cancelled });
    const waiting = readText(silent, () => false, stop.signal);
    stop.abort();
    await expect(waiting).rejects.toBe(stop.signal.reason);
    expect(cancelled).toHaveBeenCalled();

    const unread = vi.fn();
    const quiet = new ReadableStream<Uint8Array>({ cancel: unread });
    await expect(readText(quiet, () => false, stop.signal)).rejects.toBe(stop.signal.reason);
    expect(unread).toHaveBeenCalledOnce();

    const take = vi.fn(() => false);
    await expect(readText(body([encode("#EXTM3U\n")]).stream, take, stop.signal)).rejects.toBe(
      stop.signal.reason,
    );
    expect(take).not.toHaveBeenCalled();
  });
});
