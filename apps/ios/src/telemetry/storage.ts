import type { Json } from "@mrstreamer/contracts/json";
import { File, Paths } from "expo-file-system";
import { restoredStatistics } from "./analytics.ts";

/** Only confirmed absence starts a new installation. Failed reads must never enable statistics. */
export function readAnalyticsRecord(): Json {
  // Listing throws when the directory cannot be read; File.exists can silently report false
  // when a file is inaccessible, which is not evidence of a new installation.
  const names = new Set(Paths.document.list().map((entry) => entry.name));

  const current = new File(Paths.document, "analytics.json");
  const pending = new File(Paths.document, "analytics.json.next");
  const saved = names.has(current.name) ? restoredStatistics(JSON.parse(current.textSync())) : null;

  if (!names.has(pending.name)) return saved;

  const staged = restoredStatistics(JSON.parse(pending.textSync()));

  // Expo can stop either side of deleting the old file. Finish a withdrawal before the next
  // save can reuse its temporary file. A staged On never overrides a saved Off.
  if (staged.choice === "off" && saved?.choice !== "off") {
    pending.moveSync(current, { overwrite: true });

    return staged;
  }

  return saved ?? staged;
}
