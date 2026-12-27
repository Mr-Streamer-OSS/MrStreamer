import type { Locale } from "@mrstreamer/contracts/language";
import {
  currentLanguage,
  fillMessage,
  messagesIn,
  type Placeholder,
  type Plural,
  type Translation as CoreMessages,
} from "@mrstreamer/core/i18n";
import { sharedMessages, type SharedMessages } from "./messages.ts";

// The phones' text. Each app has one catalogue per feature area, holding only the area's own
// wording, keyed by its English text as core's catalogue is, in the language core's `setLanguage`
// made the active one:
//
//   const t = catalogue({ Settings: "Settings" }, { "nl-NL": { Settings: "Instellingen" } });
//   t("Settings");
//
// A message the area doesn't have comes from the ones both phones share (messages.ts), then from
// core's. {placeholders} and plural forms work as core's `t`: a number in a placeholder is written
// as a count in the language, and a message with forms takes `count`.

type Messages = Readonly<Record<string, string | Plural>>;

/** Another language's text for every English message of a table. */
export type Translation<E extends Messages> = {
  readonly [K in keyof E]: E[K] extends string ? string : Plural;
};

type Key<E extends Messages> = (keyof E & string) | keyof SharedMessages | keyof CoreMessages;

/** What `key` is in the first table that has it, in the order `t` looks. */
type Message<E extends Messages, K> = K extends keyof E
  ? E[K]
  : K extends keyof SharedMessages
    ? SharedMessages[K]
    : K extends keyof CoreMessages
      ? CoreMessages[K]
      : never;

type Params<E extends Messages, K extends string> =
  Message<E, K> extends string
    ? { readonly [P in Placeholder<K>]: string | number }
    : { readonly [P in Placeholder<K> | "count"]: P extends "count" ? number : string | number };

type Args<E extends Messages, K extends string> =
  Message<E, K> extends string
    ? [Placeholder<K>] extends [never]
      ? []
      : [params: Params<E, K>]
    : [params: Params<E, K>];

function area<E extends Messages>(own: Partial<Readonly<Record<Locale, Messages>>>) {
  return <K extends Key<E>>(key: K, ...[params]: Args<E, K>): string => {
    const { locale } = currentLanguage();
    // An app without the active language shows English throughout, never a shared message's own.
    const language = own[locale] ? locale : "en-US";
    const shared: Messages = sharedMessages[language];
    const core: Messages = messagesIn(language);

    // The key is English, should a message ever be missing at runtime.
    return fillMessage(locale, own[language]?.[key] ?? shared[key] ?? core[key] ?? key, params);
  };
}

/** An area's `t` in English and Dutch, Android's languages. A missing Dutch message doesn't compile. */
export function catalogue<const E extends Messages>(
  english: E,
  others: { readonly "nl-NL": Translation<E> },
) {
  return area<E>({ "en-US": english, ...others });
}

/** An area's `t` in every language, as iOS has them. A message missing in one doesn't compile. */
export function fullCatalogue<const E extends Messages>(
  english: E,
  others: { readonly [L in Exclude<Locale, "en-US">]: Translation<E> },
) {
  return area<E>({ "en-US": english, ...others });
}
