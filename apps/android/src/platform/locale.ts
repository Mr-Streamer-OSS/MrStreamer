import type { Locale } from "@mrstreamer/contracts/language";
import { currentLanguage, onLanguageChange } from "@mrstreamer/core/i18n";
import { useSyncExternalStore } from "react";

/** The interface language's locale, rendering again when it changes. */
export function useLocale(): Locale {
  return useSyncExternalStore(onLanguageChange, () => currentLanguage().locale);
}
