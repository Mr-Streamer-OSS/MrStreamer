// How a download stands and why it stopped, as the desktop and iOS apps say it. Each app brings
// its own text and the sentences that differ between them.
import type { AppError } from "@mrstreamer/contracts/errors";
import type { Download, DownloadFailure } from "@mrstreamer/contracts/downloads";
import { formatBytes, formatPercent } from "../i18n.ts";
import { minutesLeft } from "../viewing/continue.ts";

/** The messages without parameters that both apps' catalogues have for a download. */
type PlainMessage =
  | "Queued"
  | "Waiting for playback"
  | "Paused"
  | "Starting"
  | "Disk full. Free some space, then retry."
  | "The downloads folder can't be written. Retry, or check the disk.";

/** What an app brings. The sentences are functions, as the interface language can change. */
interface DownloadWords {
  readonly t: (key: PlainMessage) => string;
  readonly describeError: (error: AppError) => string;
  readonly waitingWhile: (params: { readonly subscription: string }) => string;
  readonly receivedOf: (params: { readonly received: string; readonly size: string }) => string;
  readonly freeSpace: (params: { readonly size: string }) => string;
  /** Added to a transfer that started again because the provider's file changed. */
  readonly restarted: () => string;
  /** Said of a finished copy whose file is gone. */
  readonly missing: () => string;
}

/** An app's sentences for its downloads, in its own words. */
export function downloadSentences(words: DownloadWords) {
  const { t, describeError } = words;

  /** Why a download stopped, in one sentence, with what to do about it. */
  function describeFailure(failure: DownloadFailure): string {
    switch (failure.kind) {
      case "disk-full":
        return failure.needed === null
          ? t("Disk full. Free some space, then retry.")
          : words.freeSpace({ size: formatBytes(failure.needed) });
      case "folder":
        return t("The downloads folder can't be written. Retry, or check the disk.");
      case "stream":
        return describeError({ kind: "stream", failure: failure.failure });
      case "app":
        return describeError(failure.error);
    }
  }

  /** What arrived, of its size once known. */
  const amount = (received: number, size: number | null) =>
    size
      ? words.receivedOf({ received: formatBytes(received), size: formatBytes(size) })
      : formatBytes(received);

  /** How a download stands, as its row says it under the title; empty for a copy. */
  function statusLine(download: Download): string {
    const { status } = download;

    switch (status.kind) {
      case "queued":
        return t("Queued");
      case "waiting":
        return download.subscription
          ? words.waitingWhile({ subscription: download.subscription.name })
          : t("Waiting for playback");
      case "paused":
        return status.received > 0
          ? `${t("Paused")} · ${amount(status.received, status.size)}`
          : t("Paused");
      case "transferring": {
        if (!status.size) {
          return status.received > 0 ? formatBytes(status.received) : t("Starting");
        }

        const left =
          status.rate && status.rate > 0 ? (status.size - status.received) / status.rate : null;

        return [
          formatPercent(Math.floor((status.received / status.size) * 100) / 100),
          amount(status.received, status.size),
          left !== null ? minutesLeft(Math.max(1, Math.round(left / 60))) : null,
          status.restarted ? words.restarted() : null,
        ]
          .filter(Boolean)
          .join(" · ");
      }

      case "failed":
        return describeFailure(status.failure);
      case "complete":
        return "";
      case "missing":
        return words.missing();
    }
  }

  return { describeFailure, statusLine };
}
