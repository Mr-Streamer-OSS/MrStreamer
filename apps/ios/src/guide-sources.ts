import type { Json } from "@mrstreamer/contracts/json";
import {
  createGuides as createSharedGuides,
  GUIDES_FILE,
  isGuidesFile,
  type GuidesFile,
  type GuidesPlatform,
} from "@mrstreamer/mobile/guide/sources";
import Constants from "expo-constants";
import { DamagedJson, readSavedJson, writeSavedJson } from "./files.ts";
import { useStore } from "./store.ts";
import { guide } from "./guide.ts";
import { playlistSecrets, playlistUncertain } from "./playlist.ts";
import { keychainSecrets, type SecretStore } from "./secrets.ts";

export {
  GUIDE_LIMIT,
  LINK_MAX,
  MAPPING_MAX,
  NAME_MAX,
  type GuideLink,
  type GuideRefusal,
  type GuidesHealth,
} from "@mrstreamer/mobile/guide/sources";

/** Builds the shared owner over iOS's storage; the app has one (`guides`), tests their own. */
export const createGuides = (
  secrets: SecretStore = keychainSecrets,
  owner: GuidesPlatform["owner"] = guide,
  read: () => Json = () => readSavedJson(GUIDES_FILE, isGuidesFile),
  write: (value: GuidesFile) => void = (value) => writeSavedJson(GUIDES_FILE, value, isGuidesFile),
  now: () => number = Date.now,
) =>
  createSharedGuides({
    secrets,
    owner,
    read,
    write,
    DamagedJson,
    now,
    userAgent: `MrStreamer/${Constants.expoConfig?.version ?? "0.0.0"} (iOS)`,
    playlistSecrets,
    playlistUncertain,
    useStore,
  });

export const guides = createGuides();
