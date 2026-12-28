import { describe, expect, it } from "vitest";
import { rewritePlaylist, type RouteKind } from "../cast/playlist.ts";

// What a TV is given of a stream: playlists rewritten so every address it reads is the relay's,
// keys refused, sound narrowed to one track per group, and the first profile's limits.

const PROVIDER = "http://provider.example:8080/live/user/secret/1.m3u8";

/** Rewrites `text`, numbering each relayed URI and keeping what each stands for. */
function rewrite(text: string, sound: string | null = null, strict = false) {
  const routes: Array<{ url: string; kind: RouteKind }> = [];

  const result = rewritePlaylist(
    text,
    PROVIDER,
    (url, kind) => {
      routes.push({ url, kind });

      return `${routes.length}.${kind === "playlist" ? "m3u8" : "ts"}`;
    },
    { sound, strict },
  );

  return { result, routes };
}

describe("rewritePlaylist", () => {
  it("names no provider address: segments and keys-free maps go through the relay", () => {
    const { result, routes } = rewrite(
      [
        "#EXTM3U",
        "#EXT-X-TARGETDURATION:6",
        '#EXT-X-MAP:URI="init.mp4"',
        "#EXTINF:6,",
        "seg1.m4s?token=abc",
        "#EXTINF:6,",
        "http://cdn.example/seg2.m4s",
        "#EXTINF:6,",
        "../../other/seg3.m4s",
        '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part.m4s"',
      ].join("\n"),
    );

    expect(result.kind).toBe("playlist");

    if (result.kind !== "playlist") return;
    expect(result.text).not.toMatch(/provider|cdn|secret|token=|part\.m4s/);
    expect(result.text).toContain('#EXT-X-MAP:URI="1.ts"');
    expect(result.segments).toBe("fmp4");
    expect(routes).toEqual([
      { url: "http://provider.example:8080/live/user/secret/init.mp4", kind: "init" },
      { url: "http://provider.example:8080/live/user/secret/seg1.m4s?token=abc", kind: "media" },
      { url: "http://cdn.example/seg2.m4s", kind: "media" },
      { url: "http://provider.example:8080/live/other/seg3.m4s", kind: "media" },
    ]);
  });

  it("refuses a stream with a key, wherever it appears", () => {
    const keyed = (key: string) =>
      rewrite(["#EXTM3U", "#EXTINF:6,", "a.ts", key, "#EXTINF:6,", "b.ts"].join("\n")).result;

    expect(keyed('#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/k"')).toEqual({
      kind: "refused",
      refusal: "protected",
    });
    expect(keyed('#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="k"').kind).toBe("refused");
    expect(keyed("#EXT-X-KEY:METHOD=NONE").kind).toBe("playlist");
  });

  describe("of a title's sound tracks", () => {
    const master = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Commentaar 1",LANGUAGE="dut",DEFAULT=NO,URI="a1.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English 2",LANGUAGE="eng",DEFAULT=YES,URI="a0.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Nederlands 3",LANGUAGE="nld",DEFAULT=YES,URI="a2.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English 1",URI="s0.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=4000000,CODECS="avc1.640028,mp4a.40.2",AUDIO="audio",SUBTITLES="subs"',
      "v.m3u8",
    ].join("\n");

    it.each([
      // Of the two Dutch tracks, the default one, as the phone would pick.
      { chosen: "nl", kept: "Nederlands 3" },
      // Of the two defaults in the group, the first, though another track comes before it.
      { chosen: null, kept: "English 2" },
      { chosen: "fr", kept: "English 2" },
    ])("keeps only $kept with $chosen chosen, and no subtitles", ({ chosen, kept }) => {
      const { result } = rewrite(master, chosen);

      if (result.kind !== "playlist") throw new Error(result.kind);
      const names = [...result.text.matchAll(/NAME="([^"]*)"/g)].map((match) => match[1]);
      expect(names).toEqual([kept]);
      expect(result.text).not.toMatch(/SUBTITLES/);
      expect(result.variant).toMatch(/\.m3u8$/);
    });
  });

  it("refuses a stream whose every variant is outside the first profile", () => {
    const only = (codecs: string, resolution = "1920x1080") =>
      rewrite(
        [
          "#EXTM3U",
          `#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="${codecs}",RESOLUTION=${resolution}`,
          "v.m3u8",
        ].join("\n"),
      ).result;

    expect(only("hvc1.1.6.L120.90,mp4a.40.2")).toEqual({ kind: "refused", refusal: "codec" });
    expect(only("avc1.640028,ac-3")).toEqual({ kind: "refused", refusal: "codec" });
    expect(only("avc1.640033,mp4a.40.2")).toEqual({ kind: "refused", refusal: "codec" });
    expect(only("avc1.640028,mp4a.40.2", "3840x2160")).toEqual({
      kind: "refused",
      refusal: "codec",
    });
    // A channel with an AAC sound beside an AC-3 one still goes, naming only what the TV plays.
    const mixed = only("avc1.640028,mp4a.40.2,ac-3");
    expect(mixed.kind === "playlist" && mixed.text).toContain('CODECS="avc1.640028,mp4a.40.2"');
  });

  it.each([
    ["names no codecs", ""],
    // Its renditions don't say which is the AC-3 one.
    ["has a sound outside the profile", ',CODECS="avc1.640028,mp4a.40.2,ac-3"'],
  ])("refuses a variant that %s only when strict", (_which, codecs) => {
    const text = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1${codecs}\nv.m3u8\n`;

    expect(rewrite(text, null, true).result).toEqual({ kind: "refused", refusal: "codec" });
    expect(rewrite(text, null, false).result.kind).toBe("playlist");
  });

  it("refuses what isn't a playlist, and one that names a file on the phone", () => {
    expect(rewrite("<html>login</html>").result).toEqual({ kind: "refused", refusal: "stream" });
    expect(rewrite("#EXTM3U\n#EXTINF:6,\nfile:///var/mobile/a.ts\n").result).toEqual({
      kind: "refused",
      refusal: "stream",
    });
  });
});
