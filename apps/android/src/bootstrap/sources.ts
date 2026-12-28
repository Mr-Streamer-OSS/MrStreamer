import { savedChannels } from "../connect/saved-channels.ts";
import { sourcesOwner } from "../connect/sources.ts";
import { nativeCredentials } from "../platform/credentials.ts";
import { safeFetch, USER_AGENT } from "../platform/fetch.ts";
import { readJsonResult, writeJson } from "../platform/storage.ts";

/** The one owner of saved sources, for every screen. The root layout restores it at launch. */
export const sources = sourcesOwner({
  credentials: nativeCredentials(),
  readJson: readJsonResult,
  writeJson,
  saved: savedChannels(),
  fetch: safeFetch,
  userAgent: USER_AGENT,
});
