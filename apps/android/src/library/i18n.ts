import { catalogue } from "@mrstreamer/mobile/language";

const english = {
  "This title isn't available": "This title isn't available",
  "Couldn't load details.": "Couldn't load details.",
  "Restore the login for {providers} in Settings.":
    "Restore the login for {providers} in Settings.",
  "Couldn't read saved versions.": "Couldn't read saved versions.",
  "Couldn't save version.": "Couldn't save version.",
  "{shown} of {count}": "{shown} of {count}",
} as const;

const dutch = {
  "This title isn't available": "Deze titel is niet beschikbaar",
  "Couldn't load details.": "Details konden niet worden geladen.",
  "Restore the login for {providers} in Settings.":
    "Herstel de login voor {providers} in Instellingen.",
  "Couldn't read saved versions.": "Opgeslagen versies konden niet worden gelezen.",
  "Couldn't save version.": "Versie kon niet worden opgeslagen.",
  "{shown} of {count}": "{shown} van {count}",
} as const;

export const t = catalogue(english, { "nl-NL": dutch });
