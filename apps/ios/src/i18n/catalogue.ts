import type { Locale } from "@mrstreamer/contracts/language";
import { currentLanguage, onLanguageChange } from "@mrstreamer/core/i18n";
import { useSyncExternalStore } from "react";

/**
 * The interface language's locale, rendering again when it changes, for code that can't load
 * language.ts's native reads (the shared top bar, whose tests run without them).
 */
export function useLocale(): Locale {
  return useSyncExternalStore(onLanguageChange, () => currentLanguage().locale);
}
