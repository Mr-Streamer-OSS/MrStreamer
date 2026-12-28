import { expect, it, vi } from "vitest";
import { playlistReader } from "../src/connect/playlist.ts";
import type { Credentials } from "../src/platform/credentials.ts";
import { sourceStreams } from "../src/player/resolve.ts";

// A password is the login however its link spells it, with a broken percent escape, encoded twice
// or with a percent sign of its own: neither the app's playlist reader nor the player's follows a
// redirect that sends it unencrypted.

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));

const spellings = [
  ["p%40ss%zz", "p@ss%zz"],
  ["p%2540ss", "p%40ss"],
  ["100%25sure", "100%sure"],
  ["p%40ss100%", "p@ss100%"],
] as const;

/** A playlist host that moved, recording each address asked. */
function moving(written: string, password: string) {
  const link = `https://viewer:${written}@lists.example/tv.m3u`;
  const moved = `http://cdn.example/tv.m3u?k=${encodeURIComponent(password)}`;
  const asked: string[] = [];

  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    asked.push(url);

    return url === link
      ? new Response(null, { status: 302, headers: { location: moved } })
      : new Response('#EXTM3U\n#EXTINF:-1 tvg-id="news",News\nhttp://cdn.example/news.ts\n');
  };

  return { link, asked, fetchImpl };
}

it.each(spellings)("keeps %s off http as the playlist is checked and loaded", async (...login) => {
  const { link, asked, fetchImpl } = moving(...login);
  const reader = playlistReader(link, { fetch: fetchImpl, userAgent: "test" });
  await expect(reader.authenticate()).rejects.toMatchObject({ error: { kind: "unreachable" } });
  await expect(reader.liveCatalogue()).rejects.toMatchObject({ error: { kind: "unreachable" } });
  // Checked and loaded at once, as a saved link is.
  await expect(reader.playlist!(undefined, true)).rejects.toMatchObject({
    error: { kind: "unreachable" },
  });
  expect(asked).toEqual([link, link, link]);
});

it.each(spellings)("keeps %s off http as a channel is looked for", async (...login) => {
  const { link, asked, fetchImpl } = moving(...login);

  const credentials: Credentials = {
    read: async () => ({ kind: "m3u", link }),
    mark: async () => "mark",
    write: async () => "mark",
    remove: async () => {},
    retain: async () => {},
  };

  const resolve = sourceStreams({
    credentials,
    fetch: fetchImpl,
    userAgent: "test",
    now: Date.now,
  });

  await expect(
    resolve(
      { kind: "live", sourceId: "source", channelId: "news", title: "News" },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ error: { kind: "unreachable" } });
  expect(asked).toEqual([link]);
});
