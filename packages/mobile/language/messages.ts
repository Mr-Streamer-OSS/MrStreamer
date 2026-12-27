import type { Locale } from "@mrstreamer/contracts/language";
import type { Translation } from "./catalogue.ts";
import { de } from "./messages/de.ts";
import { en } from "./messages/en.ts";
import { es } from "./messages/es.ts";
import { fr } from "./messages/fr.ts";
import { nl } from "./messages/nl.ts";

/** The messages both phones show in the same words. Core's own messages stay in core. */
export type SharedMessages = typeof en;

export type SharedTranslation = Translation<SharedMessages>;

export const sharedMessages: { readonly [L in Locale]: SharedTranslation } = {
  "en-US": en,
  "nl-NL": nl,
  "fr-FR": fr,
  "de-DE": de,
  "es-ES": es,
};
