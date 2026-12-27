import { describe, expect, it } from "vitest";
import { matchRanges, searchWords, wordMatcher } from "../src/text.ts";

/** What a search for `query` marks in `text`. */
const marked = (text: string, query: string) =>
  matchRanges(text, searchWords(query)).map(([start, end]) => text.slice(start, end));

describe("what a search marks in a name", () => {
  it("marks each word where it shows, whatever the case, the accents and how they are written", () => {
    expect(marked("BBC News at Six", "news")).toEqual(["News"]);
    expect(marked("Euronews", "NEWS")).toEqual(["news"]);
    expect(marked("Één: Het Journaal", "een journ")).toEqual(["Één", "Journ"]);
    // An accent written as a character of its own belongs to its letter.
    expect(marked("Café Noir", "cafe")).toEqual(["Café"]);
    expect(marked("News, news & more News", "news")).toEqual(["News", "news", "News"]);
  });

  it("marks words that run into each other once, and nothing unless every word shows", () => {
    expect(marked("Sportsnight", "sports sport night")).toEqual(["Sportsnight"]);
    expect(marked("BBC News at Six", "bbc ten")).toEqual([]);
    expect(marked("BBC News at Six", "  ")).toEqual([]);
  });
});

it("marks joined apostrophe and hyphen matches using the actual displayed span", () => {
  expect(marked("Spider-Man", "spiderman")).toEqual(["Spider-Man"]);
  expect(marked("Spiderman / Spider-Man", "spiderman")).toEqual(["Spiderman", "Spider-Man"]);
  expect(marked("O’Brien", "obrien")).toEqual(["O’Brien"]);
  expect(marked("Spider Man", "spiderman")).toEqual([]);
  expect(marked("Café-Noir", "cafenoir")).toEqual(["Café-Noir"]);
  expect(marked("Café-Noir", "cafenoir")).toEqual(["Café-Noir"]);
});

describe("telling matches apart in a long list", () => {
  const matches = (text: string, query: string) => wordMatcher(searchWords(query))(text);

  it("finds each word whatever the case, the accents, the script and a joining hyphen", () => {
    expect(matches("UK: BBC News HD", "hd news")).toBe(true);
    expect(matches("Één: Het Journaal", "een journ")).toBe(true);
    expect(matches("Cafe\u0301-Noir", "cafenoir noir")).toBe(true);
    expect(matches("NL| NPO 1 ᴴᴰ", "npo hd")).toBe(true);
    expect(matches("Первый канал", "ПЕРВЫЙ")).toBe(true);
    expect(matches("आज तक हिंदी", "हिंदी")).toBe(true);
  });

  it("finds nothing unless every word shows, nor for a query without words", () => {
    expect(matches("BBC News at Six", "bbc ten")).toBe(false);
    expect(matches("Spider Man", "spiderman")).toBe(false);
    expect(matches("Spider--Man", "spiderman")).toBe(false);
    expect(matches("BBC News at Six", " | ")).toBe(false);
    expect(matches("", "news")).toBe(false);
  });

  it("agrees with what a search marks, for any name and query", () => {
    // Each piece folds in a way of its own: marks apart or at the start, letters that join or
    // widen, punctuation inside a letter's fold, halves of a pair, and every kind of joiner.
    const pieces = [
      ..."aEz09 .|:_&",
      ..."-'’ʼ‐–—",
      ..."éÉßæŒıİŁøﬁ㎏½²ᴴᴰ①⑴ⅣＡ",
      ..."ΑΣςσЙйёअहिं์กำ中テﾃﾞ゛한ﷺلا١",
      ..."\u0301\u0308\u0345\u200D\uFE0F😀𝐀",
      "\uD835",
      "\uDC00",
      "\n",
    ];

    let state = 1;

    const random = (below: number) => {
      state = (state * 48271) % 2147483647;

      return state % below;
    };

    const text = (length: number) =>
      Array.from({ length }, () => pieces[random(pieces.length)]).join("");

    const part = (name: string) => {
      const start = random(name.length + 1);

      return name.slice(start, start + 1 + random(5));
    };

    let found = 0;

    for (let round = 0; round < 20_000; round++) {
      const name = text(random(9));

      // Mostly parts of the name itself, so that many match, also written without its joiners.
      const query = [
        text(2),
        part(name),
        part(name).replace(/['’ʼ\p{Pd}]/gu, ""),
        `${part(name)} ${part(name).replace(/['’ʼ\p{Pd}]/gu, "")}`,
      ][round % 4]!;

      const words = searchWords(query);
      const marks = matchRanges(name, words).length > 0;

      if (wordMatcher(words)(name) !== marks) expect.fail(JSON.stringify({ name, query, marks }));

      if (marks) found++;
    }

    expect(found).toBeGreaterThan(5000);
  });
});
