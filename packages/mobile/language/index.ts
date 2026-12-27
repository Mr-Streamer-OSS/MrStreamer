/** Each feature owns its catalogue file, with only the text that shared messages and core don't have.
 * A key missing in one of the app's languages fails compilation. React screens subscribe with useSyncExternalStore(onLanguageChange, currentLanguage)
 * to update without a relaunch. Dates and numbers use core's formatDate and formatNumber. */
export { catalogue, fullCatalogue } from "./catalogue.ts";

export { resolveAndroidLanguage, type LanguageChoice } from "./resolve.ts";

export { currentLanguage, onLanguageChange, setLanguage } from "@mrstreamer/core/i18n";
