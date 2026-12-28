import { createGuide as createSharedGuide, type GuideOrigin } from "@mrstreamer/mobile/guide/guide";
import { presentationGuide } from "../preview/guide.ts";
import { nativeGuide, type GuideNative } from "./guide-native.ts";

export {
  localDay,
  type Day,
  type DayPage,
  type FoundProgramme,
  type GuideChannel,
  type GuideOrigin,
  type GuideStatus,
  type Part,
  type ProgrammeSearch,
  type ScheduleItem,
} from "@mrstreamer/mobile/guide/guide";

/** Runtime-owned provider origins; removal deletes the origin before revoking native work. */
export const origins = new Map<string, GuideOrigin>();

/** The shared guide owner over Android's module; runtime.ts supplies its lifecycle and Parts. */
export const createGuide = (
  port: () => GuideNative = nativeGuide,
  now: () => number = Date.now,
  sourceOf: (key: string) => GuideOrigin | undefined = (key) => origins.get(key),
) =>
  createSharedGuide({
    port,
    now,
    sourceOf,
    readsInBackground: false,
    // Home's listings follow only `listingRevision` and `awake`.
    readsKeepMinute: true,
    erasesForgotten: true,
    // Its activity and AppState each tell of one return.
    ignoresRepeatedForeground: true,
  });

export const guide = presentationGuide(createGuide());
