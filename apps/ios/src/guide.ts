import { createGuide as createSharedGuide, type GuideOrigin } from "@mrstreamer/mobile/guide/guide";
import { nativeGuide, type GuideNative } from "./guide-native.ts";
import { currentSource } from "./sources.ts";

export type {
  Day,
  DayPage,
  FoundProgramme,
  GuideOrigin,
  GuideStatus,
  ProgrammeSearch,
  ScheduleItem,
} from "@mrstreamer/mobile/guide/guide";

/** The shared guide owner over iOS's module; account.ts supplies its lifecycle and Parts. */
export const createGuide = (
  port: () => GuideNative = nativeGuide,
  now: () => number = Date.now,
  sourceOf: (key: string) => GuideOrigin | undefined = currentSource,
) =>
  createSharedGuide({
    port,
    now,
    sourceOf,
    // Reminders are checked against the guide while playback keeps the app running.
    readsInBackground: true,
    // reminders.ts follows `listingRevision` for as long as the app runs.
    readsKeepMinute: false,
    // GuideOwner.swift keeps refusing a guide it couldn't erase.
    erasesForgotten: false,
    // A read begun at launch, before the module's first notice, is stale if it then fails.
    ignoresRepeatedForeground: false,
  });

export const guide = createGuide();
