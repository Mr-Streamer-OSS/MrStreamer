import { ownedKey } from "@mrstreamer/contracts/subscription";
import type { DownloadPresentation, MediaIdentity } from "../library/intents.ts";
import { perRows, type DownloadRow } from "./state.ts";
import { rowStatus, trailingChoice } from "./presentation.ts";
import { t } from "./copy.ts";

type Message = Parameters<typeof t>[0];

type LibraryAction = "replace" | "pause" | "resume" | "retry" | "open" | "remove";

const labels = {
  replace: "Replace",
  open: "Play offline",
  remove: "Retry",
  retry: "Retry",
  resume: "Resume",
  pause: "Pause",
} as const satisfies Record<LibraryAction, Message>;

/** A row's line in the library and that action's icon. */
function presented(row: DownloadRow): [string, DownloadPresentation["icon"]] {
  switch (row.state) {
    case "complete":
      return [t("Downloaded"), "done"];
    case "failed":
      return [rowStatus(row, false).text ?? t("File missing"), "retry"];
    case "paused":
      return [t("Paused"), "empty"];
    case "queued":
      return [t("Queued"), "empty"];
    case "running":
      return [t("Downloading"), "stop"];
    case "removing":
      return [t("Removing"), "stop"];
  }
}

/** A provider's movie or episode, whichever containers of it are saved. */
const mediaKey = (kind: DownloadRow["kind"], subscriptionId: string, id: string) =>
  `${kind}:${ownedKey({ subscriptionId, id })}`;

const rowsByMedia = perRows((rows) => {
  const found = new Map<string, DownloadRow[]>();

  for (const row of rows) {
    const key = mediaKey(row.kind, row.sourceId, row.mediaId);
    const same = found.get(key);

    if (same) same.push(row);
    else found.set(key, [row]);
  }

  return found;
});

/** Exact provider file identity keeps other episodes and versions independent. */
export function libraryDownloadRow(
  rows: readonly DownloadRow[],
  media: MediaIdentity,
): DownloadRow | undefined {
  const id = media.kind === "movie" ? media.titleId : media.episodeId;
  const { container } = media.version;

  return rowsByMedia(rows)
    .get(mediaKey(media.kind, media.sourceId, id))
    ?.find((row) => !container || row.container === container);
}

/** A quarter of the ring lights as it begins, so any byte lights the first. */
function ringQuarters({ bytes, total }: DownloadRow) {
  return bytes > 0 && total > 0 ? Math.min(4, Math.floor((bytes / total) * 4) + 1) : 0;
}

/**
 * Changes with what `row` shows or does in the library, so equal tokens mean nothing to redraw. Its
 * state and reason decide its icon, label and action. Bytes count only by the ring's quarters.
 */
export function libraryDownloadToken(row: DownloadRow): string {
  const [text] = presented(row);

  return JSON.stringify([row.id, row.state, row.reason, text, ringQuarters(row)]);
}

/** Exact provider file identity keeps other episodes and versions independent. */
export function libraryDownload(
  rows: readonly DownloadRow[],
  media: MediaIdentity,
  act: (row: DownloadRow, action: LibraryAction) => void,
): DownloadPresentation | undefined {
  const row = libraryDownloadRow(rows, media);

  if (!row) return undefined;
  const [text, icon] = presented(row);
  const choice = trailingChoice(row);
  const action: LibraryAction = choice === "play" ? "open" : (choice ?? "pause");

  return {
    text,
    label: t(labels[action]),
    icon,
    quarters: ringQuarters(row),
    // A row being removed has nothing left to do.
    activate: () => {
      if (row.state !== "removing") act(row, action);
    },
  };
}
