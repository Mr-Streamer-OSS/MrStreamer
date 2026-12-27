import { type } from "arktype";
import { afterEach, describe, expect, it } from "vitest";
import { LOCALES } from "@mrstreamer/contracts/language";
import { en } from "../src/i18n/en.ts";
import {
  formatBytes,
  formatDate,
  formatList,
  formatNumber,
  messageParts,
  resolveLanguage,
  setLanguage,
  t,
  translate,
  type MessageKey,
} from "../src/i18n.ts";

afterEach(() => setLanguage({ locale: "en-US", formats: "en-US" }));

it.each([
  ["en-US", "Queued 1 episode.", "Queued 2 episodes."],
  ["de-DE", "1 Folge eingereiht.", "2 Folgen eingereiht."],
  ["es-ES", "1 episodio en cola.", "2 episodios en cola."],
  ["fr-FR", "1 épisode en attente.", "2 épisodes en attente."],
  ["nl-NL", "1 aflevering in wachtrij.", "2 afleveringen in wachtrij."],
] as const)("%s pluralises the number of episodes actually queued", (locale, one, other) => {
  setLanguage({ locale, formats: locale });
  const key = "Queued {count} episodes. {complete} already downloaded, {queued} already queued.";
  expect(t(key, { count: 1, complete: 0, queued: 4 })).toContain(one);
  expect(t(key, { count: 2, complete: 0, queued: 4 })).toContain(other);
});

it.each([
  ["en-US", "1 couldn't be added", "2 couldn't be added"],
  ["de-DE", "1 konnte nicht", "2 konnten nicht"],
  ["es-ES", "No se pudo añadir 1", "No se pudieron añadir 2"],
  ["fr-FR", "1 n’a pas pu être ajouté", "2 n’ont pas pu être ajoutés"],
  ["nl-NL", "1 kon niet", "2 konden niet"],
] as const)("%s pluralises failed additions independently from attempts", (locale, one, other) => {
  setLanguage({ locale, formats: locale });
  const key = "Queued {added} of {attempted}. {count} couldn't be added: {episodes}.";
  expect(t(key, { added: 3, attempted: 5, count: 1, episodes: "S1 E1" })).toContain(one);
  expect(t(key, { added: 3, attempted: 5, count: 2, episodes: "S1 E1, S1 E2" })).toContain(other);
});

it.each([
  ["es-ES", "Descargar 1 nuevo", "Descargar 2 nuevos", "1 fallido", "2 fallidos"],
  ["fr-FR", "Télécharger 1 nouveau", "Télécharger 2 nouveaux", "1 en échec", "2 en échec"],
] as const)(
  "%s agrees with one or several new and failed downloads",
  (locale, one, other, failedOne, failedOther) => {
    setLanguage({ locale, formats: locale });
    expect(t("Download {count} new", { count: 1 })).toBe(one);
    expect(t("Download {count} new", { count: 2 })).toBe(other);
    expect(t("{done} of {total} · {count} failed", { done: 3, total: 5, count: 1 })).toContain(
      failedOne,
    );
    expect(t("{done} of {total} · {count} failed", { done: 3, total: 5, count: 2 })).toContain(
      failedOther,
    );
  },
);

describe("the interface language", () => {
  it("follows the system's first language the app speaks, by its language alone", () => {
    expect(resolveLanguage(undefined, ["ja-JP", "nl-BE", "de-DE"])).toEqual({
      choice: "system",
      system: "nl-NL",
      locale: "nl-NL",
      formats: "nl-BE",
    });
    // Linux names its languages as its environment does.
    expect(resolveLanguage("system", ["de_AT.UTF-8"])).toMatchObject({
      locale: "de-DE",
      formats: "de-AT",
    });
  });

  it("is English when the system speaks nothing the app does", () => {
    expect(resolveLanguage(undefined, ["ja-JP", "C"])).toEqual({
      choice: "system",
      system: "en-US",
      locale: "en-US",
      formats: "en-US",
    });
    expect(resolveLanguage(undefined, [])).toMatchObject({ locale: "en-US" });
  });

  it("keeps what the viewer picked, with dates in the system's own variant of it", () => {
    expect(resolveLanguage("fr-FR", ["en-GB"])).toEqual({
      choice: "fr-FR",
      system: "en-US",
      locale: "fr-FR",
      formats: "fr-FR",
    });
    expect(resolveLanguage("en-US", ["en-GB", "nl-NL"])).toEqual({
      choice: "en-US",
      system: "en-US",
      locale: "en-US",
      formats: "en-GB",
    });
  });

  it("shows English for a language a later release saved", () => {
    expect(resolveLanguage("it-IT", ["nl-NL"])).toEqual({
      choice: "en-US",
      system: "nl-NL",
      locale: "en-US",
      formats: "en-US",
    });
  });
});

/** Values for every placeholder of `key`, and `count` for a message with forms. */
function valuesFor(key: MessageKey, count: number): Record<string, string | number> {
  const names = [...key.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? "");

  return Object.fromEntries(names.map((name) => [name, name === "count" ? count : `<${name}>`]));
}

describe("every message in every language", () => {
  const keys = Object.keys(en) as MessageKey[];

  // Every key's placeholders are its parameters; a cast stands in for the typed call.
  const say = translate as (
    locale: string,
    key: string,
    values: Readonly<Record<string, string | number>>,
  ) => string;

  it.each(LOCALES)("%s says each one with all of its values in place", (locale) => {
    setLanguage({ locale, formats: locale });

    for (const key of keys) {
      for (const count of [1, 2, 5, 1_000_000]) {
        const values = valuesFor(key, count);
        const said = say(locale, key, values);
        expect(said.trim(), `${locale} ${key}`).not.toBe("");
        expect(said, `${locale} ${key}`).not.toMatch(/\{\w+\}/);

        // A form for one may say "one" in words; every other names each value.
        if (count === 1) continue;

        for (const [name, value] of Object.entries(values)) {
          const shown = type.keywords.string.root.allows(value) ? value : formatNumber(value);
          expect(said, `${locale} ${key} {${name}}`).toContain(shown);
        }
      }
    }
  });

  // A language names a thing with one word everywhere in core's catalogue, which desktop shows.
  // New messages kept bringing in a second word for the same thing, so each one a review caught is
  // held to its established word here. Search terms list other words on purpose, so they are left
  // out.
  it.each([
    { locale: "de-DE", word: "Abonnement", other: /\bAbos?\b/ },
    { locale: "de-DE", word: "Programmführer", other: /\bGuide\b/ },
    { locale: "es-ES", word: "equipo", other: /\bordenador/i },
    { locale: "nl-NL", word: "provider", other: /\baanbieder/i },
  ])("$locale says $word, not $other", ({ locale, other }) => {
    const elsewhere = keys.filter(
      (key) =>
        !key.startsWith("settings.search.") &&
        // Every form a counted message has, Spanish's many among them, also where its key names no
        // count.
        [1, 2, 5, 1_000_000].some((count) =>
          other.test(say(locale, key, { ...valuesFor(key, count), count })),
        ),
    );

    expect(elsewhere).toEqual([]);
  });
});

describe("messages", () => {
  it("put values where their placeholders are, numbers as counts in the language", () => {
    expect(t("{known} of {wanted} titles", { known: 1200, wanted: 40000 })).toBe(
      "1,200 of 40,000 titles",
    );
    setLanguage({ locale: "de-DE", formats: "de-DE" });
    expect(t("{known} of {wanted} titles", { known: 1200, wanted: 40000 })).toBe(
      "1.200 von 40.000 Titeln",
    );
  });

  it("in a language other than the process's, write counts as that language does", () => {
    expect(translate("de-DE", "{known} of {wanted} titles", { known: 1200, wanted: 40000 })).toBe(
      "1.200 von 40.000 Titeln",
    );
    // The process's own language keeps its system variant.
    setLanguage({ locale: "de-DE", formats: "de-CH" });
    expect(translate("de-DE", "{count} titles", { count: 1200 })).toBe(
      `${formatNumber(1200)} Titel`,
    );
    expect(translate("en-US", "{count} titles", { count: 1200 })).toBe("1,200 titles");
  });

  it("pick the form a count takes in the language", () => {
    expect(translate("en-US", "{count} titles", { count: 1 })).toBe("1 title");
    expect(translate("en-US", "{count} titles", { count: 0 })).toBe("0 titles");
    // French counts none as one, and a round million as many.
    setLanguage({ locale: "fr-FR", formats: "fr-FR" });
    expect(t("{count} titles", { count: 0 })).toBe("0 titre");
    expect(t("{count} titles", { count: 3 })).toBe("3 titres");
    expect(t("{count} titles", { count: 1_000_000 })).toBe(`${formatNumber(1_000_000)} de titres`);
  });

  it("split at their placeholders for a caller that puts elements there", () => {
    setLanguage({ locale: "de-DE", formats: "de-DE" });
    expect(messageParts("Where titles stream comes from {justWatch}.")).toEqual([
      "Wo Titel gestreamt werden, stammt von ",
      { placeholder: "justWatch" },
      ".",
    ]);
  });

  it("distinguishes the household PIN Set action verb from the Set status adjective", () => {
    expect(translate("en-US", "householdPin.set")).toBe("Set");
    expect(translate("en-US", "Set")).toBe("Set");
    expect(translate("de-DE", "householdPin.set")).toBe("Festlegen");
    expect(translate("de-DE", "Set")).toBe("Festgelegt");
    expect(translate("nl-NL", "householdPin.set")).toBe("Instellen");
    expect(translate("nl-NL", "Set")).toBe("Ingesteld");
    expect(translate("fr-FR", "householdPin.set")).toBe("Définir");
    expect(translate("fr-FR", "Set")).toBe("Défini");
    expect(translate("es-ES", "householdPin.set")).toBe("Definir");
    expect(translate("es-ES", "Set")).toBe("Definido");
  });
});

describe("dates, numbers and lists", () => {
  const at = Date.UTC(2026, 9, 2, 19, 5);

  it("are written in the interface language's own way", () => {
    setLanguage({ locale: "de-DE", formats: "de-DE" });
    expect(formatNumber(1234.5)).toBe("1.234,5");
    expect(formatBytes(4_100_000_000)).toMatch(/^4,1\sGB$/);
    expect(formatList(["A", "B", "C"])).toBe("A, B und C");
    expect(formatDate(at, "date")).toMatch(/^2\. Okt\. 2026$/);
    setLanguage({ locale: "en-US", formats: "en-US" });
    expect(formatList(["A", "B", "C"])).toBe("A, B, and C");
  });

  it("follow the system's variant of the language", () => {
    setLanguage({ locale: "en-US", formats: "en-GB" });
    expect(formatList(["A", "B", "C"])).toBe("A, B and C");
    expect(formatDate(at, "date")).toBe("2 Oct 2026");
  });
});

describe("dates in the system time zone", () => {
  const zone = process.env["TZ"];
  afterEach(() => {
    if (zone === undefined) delete process.env["TZ"];
    else process.env["TZ"] = zone;
  });

  it("follow the system when its time zone changes while the app runs", () => {
    const noon = Date.UTC(2026, 10, 1, 12);
    process.env["TZ"] = "UTC";
    expect(formatDate(noon, "time")).toBe("12:00 PM");
    expect(formatDate(new Date(noon), "weekdayDay")).toBe("Sun, Nov 1");
    process.env["TZ"] = "America/New_York";
    expect(formatDate(noon, "time")).toBe("07:00 AM");
    process.env["TZ"] = "Pacific/Kiritimati";
    expect(formatDate(new Date(noon), "weekdayDay")).toBe("Mon, Nov 2");
    // Across a daylight saving change, each moment keeps its own offset.
    process.env["TZ"] = "Europe/Amsterdam";
    setLanguage({ locale: "nl-NL", formats: "nl-NL" });
    expect(formatDate(Date.UTC(2026, 2, 29, 0, 30), "time")).toBe("01:30");
    expect(formatDate(Date.UTC(2026, 2, 29, 1, 30), "time")).toBe("03:30");
  });

  it("keep a calendar day on its own date", () => {
    process.env["TZ"] = "America/Los_Angeles";
    expect(formatDate(Date.UTC(2026, 9, 2), "calendarDay")).toBe("Oct 2, 2026");
  });
});
