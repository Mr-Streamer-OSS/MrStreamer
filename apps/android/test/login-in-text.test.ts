import { describe, expect, it, vi } from "vitest";
import { holdsSecret, secretsOf } from "../src/connect/login-in-text.ts";
import type { Authority } from "../src/platform/credentials.ts";

// What of a login is found in a text about to be kept outside the Keystore, and what isn't.

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));

const account = (username: string, password = "s3cret-Pass"): Authority => ({
  kind: "xtream",
  server: "http://tv.example",
  username,
  password,
});

const playlist = (link: string): Authority => ({ kind: "m3u", link });
const found = (authority: Authority, text: string) => holdsSecret(text, secretsOf(authority));
const TOKEN = "tok-7f3kQ9";

describe("a playlist link", () => {
  it.each([
    ["a path part", `https://tv.example/playlist/${TOKEN}/channels.m3u`],
    ["a file's name", `https://tv.example/${TOKEN}.m3u`],
    ["an encoded path part", `https://tv.example/tok%2D7f3kQ9/get.php`],
    ["one encoded twice", `https://tv.example/tok%252D7f3kQ9/get.php`],
    ["a query value of any name", `https://tv.example/get.php?x=${TOKEN}`],
    ["a query part of its own", `https://tv.example/get.php?${TOKEN}`],
    ["one beside a setting", `https://tv.example/get.php?type=m3u&${TOKEN}`],
    ["a query name without a value", `https://tv.example/get.php?${TOKEN}=&type=m3u`],
    ["one with the end of Base64", `https://tv.example/get.php?${TOKEN}==`],
    ["a query name with a value", `https://tv.example/get.php?${TOKEN}=1`],
    ["the fragment", `https://tv.example/list.m3u#${TOKEN}`],
    ["the user info", `https://${TOKEN}@tv.example/list.m3u`],
    ["a part beside others", `https://tv.example/get.php?auth=guest:${TOKEN};x`],
    ["a setting's value that isn't one", `https://tv.example/get.php?type=${TOKEN}`],
  ])("gives away its token as %s", (_where, link) => {
    for (const text of [TOKEN, `VIP ${TOKEN}`, `${TOKEN}.tv`, `a_${TOKEN}_b`, `x${TOKEN}x`])
      expect([text, found(playlist(link), text)]).toEqual([text, true]);
    // The "=" behind a token says nothing.
    expect(found(playlist(link), "UK | BBC One = HD")).toBe(false);
  });

  it("knows a setting's value only as that setting's", () => {
    const link = "https://tv.example/get.php?u=hls&p=ts&output=m3u_plus";

    for (const text of ["HLS One", "TS", "m3u_plus"])
      expect([text, found(playlist(link), text)]).toEqual([text, true]);
  });

  it("gives away a token of anything but letters and digits", () => {
    for (const token of ["$!*;", "live!*;$", "ab😀", "😀"])
      for (const link of [`${token}/tv.m3u`, `tv?p=${token}`, `tv?${token}`, `tv#${token}`])
        expect([link, found(playlist(`https://tv.example/${link}`), `BBC ${token}`)]).toEqual([
          link,
          true,
        ]);
  });

  it("gives away a token of short words in Base64", () => {
    const token = "ab.c1.d2.e3";

    for (const link of [`${token}/tv.m3u`, `${token}.m3u`, `get.php?x=${token}`, `tv?${token}=`]) {
      const text = Buffer.from(`x:${token}`).toString("base64");
      expect([link, found(playlist(`https://tv.example/${link}`), text)]).toEqual([link, true]);
    }
  });

  it("gives away its token in Base64, with the capitals the link has", () => {
    for (const link of [`playlist/${TOKEN}/tv.m3u`, `get.php?x=${TOKEN}`, `tv.m3u#${TOKEN}`]) {
      const text = Buffer.from(`http://tv.example/live/${TOKEN}/1.ts`).toString("base64");
      expect(found(playlist(`https://tv.example/${link}`), text)).toBe(true);
    }
  });

  it("gives away a part that could be anybody's name, however short", () => {
    const link = "https://tv.example/john/ab1/tv.m3u?u=alice&p=mysecret";

    for (const text of ["JOHN", "vip_mysecret", "mysecret.tv", "for Alice", "AB1", "x.ab1-y"])
      expect([text, found(playlist(link), text)]).toEqual([text, true]);
    // Three characters count only as a word.
    expect(found(playlist(link), "LAB12 TV")).toBe(false);
  });

  it.each([
    "https://iptv.example/iptv/index.m3u",
    "https://iptv.example/iptv/countries/be.m3u",
    "https://iptv.example/iptv/categories/index.m3u",
    "https://iptv.example/api/playlist/live.m3u8?hd=1&format=hls",
    "https://iptv.example/get.php?type=m3u_plus&output=ts",
    "https://iptv.example/get.php?TYPE=M3U_PLUS&output=",
    "https://iptv.example/get.php?token=&u=",
    "https://iptv.example/%69ptv/index%2Em3u?token=",
  ])("says nothing of anybody as %s", (link) => {
    expect(secretsOf(playlist(link))).toEqual({ anywhere: [], words: [] });
  });

  it.each([
    "username=live&password=iptv",
    "user=live&pass=iptv",
    "u=live&p=iptv",
    "key=live&type=iptv",
    "output=live&hd=iptv",
  ])("gives away a login whatever words it is made of, and no usual name, as ?%s", (query) => {
    const link = `https://tv.example/get.php?${query}`;

    for (const text of ["Sport Live", "My IPTV"])
      expect([text, found(playlist(link), text)]).toEqual([text, true]);

    // What a login's settings are usually called says nothing of whose it is.
    for (const text of ["U&Dave", "P | Pass", "NBA League Pass", "User Type X", "m3u_plus ts"])
      expect([text, found(playlist(link), text)]).toEqual([text, false]);
  });

  it.each(["：", "、", "·", "–", "。", "😀", ":", "."])(
    "gives away each half of a link's part with “%s” in the middle",
    (between) => {
      const part = encodeURIComponent(`viewer7f3k${between}s3cretPass`);

      for (const link of [
        `${part}/tv.m3u`,
        `get.php?auth=${part}`,
        `get.php?${part}`,
        `tv#${part}`,
      ])
        for (const half of ["viewer7f3k", "s3cretPass"])
          for (const text of [`BBC ${half}`, Buffer.from(`${half}/`).toString("base64")])
            expect([link, text, found(playlist(`https://tv.example/${link}`), text)]).toEqual([
              link,
              text,
              true,
            ]);
    },
  );
});

describe("an account", () => {
  it.each(["viewer-7f3k", "VIEWER-7F3K", "viewer-7f3k.tv", "VIP_viewer-7f3k", "x-Viewer-7f3k-hd"])(
    "gives away its username in %s",
    (text) => expect(found(account("viewer-7f3k"), text)).toBe(true),
  );

  it("counts a short username only as a word, whatever its capitals", () => {
    const short = account("Bob");

    for (const text of ["bob", "for BOB", "bob.tv", "a_bob-b", '"bob"'])
      expect([text, found(short, text)]).toEqual([text, true]);

    for (const text of ["Bobby", "kabob TV", "bob2"])
      expect([text, found(short, text)]).toEqual([text, false]);
  });

  it("takes a username that is a common word for one all the same", () => {
    for (const [name, text] of [
      ["News", "UK | BBC News"],
      ["HD", "BBC One HD"],
      ["1", '["1","BBC One",101]'],
    ] as const)
      expect(found(account(name), text)).toBe(true);
  });

  const secret = 'pä ss+w%o"rd\\';

  it.each([
    ["as it is", secret],
    ["in capitals", secret.toUpperCase()],
    ["inside other text", `a${secret}b`],
    ["as JSON writes it", JSON.stringify([secret])],
    ["percent encoded", encodeURIComponent(secret)],
    ["percent encoded in small letters", encodeURIComponent(secret).toLowerCase()],
    ["form encoded", new URLSearchParams([["x", secret]]).toString()],
    ["encoded four times", [1, 2, 3, 4].reduce((text) => encodeURIComponent(text), secret)],
    ["encoded more often than anyone looks", [1, 2, 3, 4, 5, 6].reduce(encodeURIComponent, "x y")],
    ["with its accents apart", secret.normalize("NFD")],
    ["within an address", `http://tv.example/live/x/${encodeURIComponent(secret)}/1.ts`],
  ])("gives away its password %s", (_how, text) =>
    expect(found(account("viewer-7f3k", secret), text)).toBe(true),
  );

  it("gives away an address with anybody's login", () => {
    expect(found(account("viewer-7f3k"), "http://other:pass@tv.example/live/1.ts")).toBe(true);
    expect(found(account("viewer-7f3k"), "http%3A%2F%2Fother%3Apass%40tv.example%2F1.ts")).toBe(
      true,
    );
    expect(found(account("viewer-7f3k"), "//other:pass@tv.example/live/1.ts")).toBe(true);
    expect(found(account("viewer-7f3k"), "See http://tv.example/help or @tv")).toBe(false);
  });

  it.each(["", "a", "ab"])("gives away six bytes in Base64 behind “%s”", (before) => {
    const text = Buffer.from(`${before}s3cret:`).toString("base64");
    expect(found(account("viewer-7f3k", "s3cret"), text)).toBe(true);
  });

  it.each(["王伟", "علي", "éàü", "😀😀", "王é1"])(
    "gives away the short login %s, whose bytes count and not its characters",
    (name) => {
      const logins = {
        username: account(name),
        password: account("viewer-7f3k", name),
        "path part": playlist(`https://tv.example/${name}/tv.m3u`),
        "file name": playlist(`https://tv.example/${name}.m3u`),
        "query name": playlist(`https://tv.example/get.php?${name}=`),
        "query value": playlist(`https://tv.example/get.php?u=${name}`),
      };

      const texts = [
        ...["", "a", "ab"].flatMap((before) =>
          ["NFC", "NFD"].map((form) =>
            Buffer.from(`${before}${name.normalize(form)}/`).toString("base64"),
          ),
        ),
        encodeURIComponent(name),
        `BBC ${name} One`,
        // Within a word, as not every script has spaces.
        `体${name}育`,
      ];

      for (const [what, login] of Object.entries(logins))
        for (const text of texts)
          expect([what, text, found(login, text)]).toEqual([what, text, true]);
    },
  );

  it.each(["", "a", "ab", "http://tv.example/live/viewer/"])(
    "gives away a login in Base64 behind “%s”, in either alphabet",
    (before) => {
      // One whose Base64 differs between the alphabets, wherever it stands.
      const password = "s3\u00ff\u00fe?>\u00fbret";

      for (const alphabet of ["base64", "base64url"] as const)
        for (const after of ["", "/", "/1.ts"]) {
          const text = Buffer.from(`${before}${password}${after}`).toString(alphabet);
          expect([text, found(account("viewer-7f3k", password), text)]).toEqual([text, true]);
        }

      const name = Buffer.from(`${before}viewer-7f3k:x`).toString("base64");
      expect(found(account("viewer-7f3k"), `x ${name}.tv`)).toBe(true);
      const other = Buffer.from(`${before}another-one/1.ts`).toString("base64");
      expect(found(account("viewer-7f3k"), other)).toBe(false);
    },
  );

  // The limits login-in-text.ts names.
  it.each([
    ["Base64 of fewer than six bytes", Buffer.from("s3crt").toString("base64"), "s3crt"],
    ["percent encoded within Base64", Buffer.from("x%2Ds3cret%2DPass").toString("base64")],
    ["hexadecimal", Buffer.from("s3cret-Pass").toString("hex")],
    ["HTML entities", "s3cret&#45;Pass"],
    ["full-width letters", "ｓ３cret-Pass"],
    ["characters in between", "s3cret - Pass"],
    ["backwards", "ssaP-terc3s"],
  ])("isn't seen to give away its password as %s", (_how, text, password = "s3cret-Pass") =>
    expect(found(account("viewer-7f3k", password), text)).toBe(false),
  );
});
