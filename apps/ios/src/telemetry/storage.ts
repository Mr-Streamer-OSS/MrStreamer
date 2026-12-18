import type { Json } from "@mrstreamer/contracts/json";
import { File, Paths } from "expo-file-system";
import { restoredStatistics } from "./analytics.ts";

/** Only confirmed absence starts a new installation. Failed reads must never enable statistics. */
export function readAnalyticsRecord(intent?: "withdraw"): Json {
  // Listing throws when the directory cannot be read; File.exists can silently report false
  // when a file is inaccessible, which is not evidence of a new installation.
  const names = new Set(Paths.document.list().map((entry) => entry.name));

  const current = new File(Paths.document, "analytics.json");
  const pending = new File(Paths.document, "analytics.json.next");
  const saved: Json = names.has(current.name) ? JSON.parse(current.textSync()) : null;

  if (saved === null && names.has(current.name)) throw new Error("Analytics state unavailable.");

  if (!names.has(pending.name)) return saved;

  const primary = saved === null ? null : restoredStatistics(saved);
  const text = pending.textSync();
  let value: Json;

  try {
    value = JSON.parse(text);
  } catch (error) {
    // A refused write can leave an empty or truncated staging file. Only a deliberate
    // withdrawal may replace it. A failed file read or a newer schema still blocks writes.
    if (intent === "withdraw" && error instanceof SyntaxError) return primary;

    throw error;
  }

  const staged = restoredStatistics(value);

  // Expo can stop either side of deleting the old file. Finish a withdrawal before the next
  // save can reuse its temporary file. A staged On never overrides a saved Off.
  if (staged.choice === "off" && primary?.choice !== "off") {
    pending.moveSync(current, { overwrite: true });

    return staged;
  }

  if (primary || staged.choice === null) return primary ?? staged;

  // An interrupted opt-in can leave just the staging file after deleting a saved Off.
  // Without a committed choice there is no permission to send its queued events.
  return { ...staged, choice: "off", pending: [], unfinished: null };
}
