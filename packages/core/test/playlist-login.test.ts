import { describe, expect, it } from "vitest";
import {
  playlistGuideLogin,
  playlistLogin,
  playlistSecrets,
  playlistUncertain,
} from "../src/playlist/login.ts";

const TOKEN = "0123456789abcdef";

describe("the login of a playlist link", () => {
  it("is its user info and the values a login goes by, in any letter case; the rest is uncertain", () => {
    expect(
      playlistLogin("https://viewer:p%40ss@lists.test/tv.m3u?TOKEN=abc&output=ts&sig=x&key="),
    ).toEqual({ secrets: ["viewer", "p@ss", "abc"], uncertain: ["ts", "x"] });
    expect(playlistLogin("https://lists.test/tv.m3u")).toEqual({ secrets: [], uncertain: [] });
  });

  it("knows a name whose K is the Kelvin sign, which lower-cases to a plain k", () => {
    const link = "https://lists.test/tv.m3u?\u212aey=abc&to\u212aen=def";
    expect(playlistLogin(link)).toEqual({ secrets: ["abc", "def"], uncertain: [] });
    expect(playlistUncertain(link)).toEqual([]);
  });

  it.each([
    ["p%40ss%zz", "p@ss%zz"],
    ["p%2540ss", "p%40ss"],
    ["100%25sure", "100%sure"],
    ["p%40ss100%", "p@ss100%"],
    ["p%E4ss", "p\u{FFFD}ss"],
  ])("reads the password %s with the escapes that are whole", (written, password) => {
    expect(playlistLogin(`https://:${written}@lists.test/tv.m3u`).secrets).toEqual([password]);
  });

  it("is that of every link given", () => {
    expect(playlistLogin("https://a.test/?token=one", "https://b.test/?pass=two&hd=1")).toEqual({
      secrets: ["one", "two"],
      uncertain: ["1"],
    });
  });

  it("leaves the settings of a panel's link out of what may be a token", () => {
    expect(
      playlistUncertain("https://lists.test/get.php?Type=m3u_plus&output=ts&token=abc&sig=x&hd="),
    ).toEqual(["x"]);
  });

  it("names the viewer first, and once unless the name is long enough to be a token", () => {
    expect(playlistSecrets("https://lists.test/tv.m3u?username=viewer&password=pass")).toEqual([
      "viewer",
      "pass",
    ]);
    expect(playlistSecrets(`https://${TOKEN}:pass@lists.test/tv.m3u`)).toEqual([
      TOKEN,
      TOKEN,
      "pass",
    ]);
    expect(playlistSecrets("https://lists.test/tv.m3u?token=abc")).toEqual(["", "abc"]);
  });

  it("counts an unknown value as secret from 16 characters", () => {
    expect(
      playlistSecrets(`https://lists.test/tv.m3u?sig=${TOKEN}&short=${TOKEN.slice(1)}`),
    ).toEqual(["", TOKEN]);
  });

  it("holds a guide's address to no empty secret and to no setting", () => {
    expect(playlistGuideLogin(`https://lists.test/tv.m3u?output=ts&hd=1&sig=${TOKEN}`)).toEqual({
      secrets: [TOKEN],
      uncertain: ["1", TOKEN],
    });
  });
});
