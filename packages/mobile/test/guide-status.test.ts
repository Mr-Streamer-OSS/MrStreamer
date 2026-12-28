import type { Locale } from "@mrstreamer/contracts/language";
import { formatDate, setLanguage } from "@mrstreamer/core/i18n";
import { afterEach, expect, it } from "vitest";
import type { GuideStatus } from "../guide/guide.ts";
import { guideCopy, labelOf } from "../guide/status.ts";

// What both phones' guide screens say: shared words in every language, and the phone's own where
// it has them.

const { statusLines, refusalText } = guideCopy({
  redirect: () => "own redirect",
  disk: () => "own disk",
  unavailable: () => "own unavailable",
  limit: (count) => `own limit ${count}`,
  saving: () => "own saving",
});

const at = new Date(2026, 9, 29, 10, 12).getTime();

const status: GuideStatus = {
  availability: "available",
  activity: "idle",
  fetchedAt: at,
  stale: true,
  error: null,
};

afterEach(() => setLanguage({ locale: "en-US", formats: "en-US" }));

it("says the phone's own words for what names the phone", () => {
  const problem = (error: GuideStatus["error"]) => statusLines({ ...status, error })[0];

  for (const error of ["redirect", "disk", "unavailable"] as const)
    expect(problem(error)).toEqual({ text: `own ${error}`, failed: true });
  expect(problem("reply")).toEqual({ text: "The guide couldn't be read", failed: true });
  expect(refusalText("limit")).toBe("own limit 8");
  expect(refusalText("saving")).toBe("own saving");
});

it.each<[Locale, string, string]>([
  ["en-US", "The guide's server didn't answer", "That isn't a web link"],
  ["nl-NL", "De server van de gids antwoordde niet", "Dat is geen weblink"],
  ["de-DE", "Der Server des Programmführers hat nicht geantwortet", "Das ist kein Weblink"],
  ["fr-FR", "Le serveur du guide n’a pas répondu", "Ce n’est pas un lien web"],
  ["es-ES", "El servidor de la guía no respondió", "Eso no es un enlace web"],
])("says the rest in %s", (locale, network, address) => {
  setLanguage({ locale, formats: locale });
  const [failure, kept] = statusLines({ ...status, error: "network" });
  expect(failure).toEqual({ text: network, failed: true });
  expect(kept?.text).toContain(`${formatDate(at, "day")} ${formatDate(at, "time")}`);
  expect(refusalText("address")).toBe(address);
});

it("names a guide by its name, else its link's host, with a port that isn't the default", () => {
  expect(labelOf({ name: "UK", origin: "https://epg.example.com" })).toBe("UK");
  expect(labelOf({ name: null, origin: "https://epg.example.com" })).toBe("epg.example.com");
  expect(labelOf({ name: null, origin: "https://epg.example.com:8443" })).toBe(
    "epg.example.com:8443",
  );
});
