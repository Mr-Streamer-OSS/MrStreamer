import { setLanguage } from "@mrstreamer/core/i18n";
import { afterEach, expect, it } from "vitest";
import { refusalText } from "../src/downloads/copy.ts";

afterEach(() => setLanguage({ locale: "en-US", formats: "en-US" }));

it.each([
  ["en-US", "playing", "Stop playing this copy first."],
  ["en-US", "closing", "The old copy is still closing. Try again."],
  ["nl-NL", "playing", "Stop eerst met het afspelen van deze kopie."],
  ["nl-NL", "closing", "De oude kopie wordt nog gesloten. Probeer het opnieuw."],
] as const)("says in %s why a %s copy can't be removed", (locale, reason, text) => {
  setLanguage({ locale, formats: locale });
  expect(refusalText(reason)).toBe(text);
});
