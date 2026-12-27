import type { AppError } from "@mrstreamer/contracts/errors";
import type { GuideFailure } from "@mrstreamer/contracts/guide";
import type { OutputFailure } from "@mrstreamer/contracts/output";
import { describeCommonError, describeStreamFailure } from "@mrstreamer/core/errors";
import { GUIDE_LIMITS } from "@mrstreamer/core/guide/limits";
import { formatMebibytes, t } from "@mrstreamer/core/i18n";
import { isMac } from "../app/platform.ts";

export { appError } from "@mrstreamer/contracts/errors";

/** One sentence the UI can show for an error. */
export function describeError(error: AppError): string {
  switch (error.kind) {
    case "unencrypted-only":
      return t("{server} has no encrypted connection.", {
        server: URL.parse(error.server)?.hostname ?? error.server,
      });
    case "keychain-refused":
      if (error.portal === "open")
        return t(
          "Mr. Streamer couldn't open this login. Unlock your keyring and reopen Mr. Streamer. If that fails, enter the login again.",
        );

      return isMac
        ? t(
            "The macOS Keychain would not store your password. Quit and reopen Mr. Streamer, then try again. See Troubleshooting before resetting Safe Storage.",
          )
        : error.portal
          ? t(
              "The Secret Portal is unavailable. Unlock your desktop keyring and reopen Mr. Streamer.",
            )
          : t("Your system's keychain would not store your password.");
    case "output":
      return describeOutputFailure(error.failure);
    case "guide":
      return describeGuideFailure(error.failure);
    case "reminder":
      return describeReminderFailure(error.reason);
    case "favourites-changed":
      return t("Your favourites changed.");
    case "mark-changed":
      return t("This can no longer be undone.");
    case "no-list":
      return t("This list is no longer there.");
    case "list-name-taken":
      return t("Another list has this name.");
    case "list-changed":
      return t("This list changed.");
    case "recording-holds":
      return t("A recording uses this subscription's connection. Stop it in Recordings to watch.");
    case "incomplete-catalogue":
      if (error.list === "movies")
        return t("The provider sent no movies, so the previous list stays.");

      if (error.list === "series")
        return t("The provider sent no series, so the previous list stays.");

      return error.received === 0
        ? t("The provider sent an empty channel list, so the previous list stays.")
        : t("The provider sent {received} of {previous} channels, so the previous list stays.", {
            received: error.received,
            previous: error.previous,
          });
    case "invalid-input":
    case "unexpected":
      return t("Something went wrong: {detail}", { detail: error.detail });
    default:
      return describeCommonError(error);
  }
}

/** Why a receiver on the network doesn't play. */
function describeOutputFailure(failure: OutputFailure): string {
  switch (failure.kind) {
    case "unreachable":
      return t("The receiver didn't answer.");
    case "not-fetched":
      return t(
        "The receiver couldn't reach this computer. Check that your firewall allows Mr. Streamer on private networks.",
      );
    case "media":
      return `${t("The receiver couldn't play this.")} ${failure.detail}`;
    case "no-network":
      return t("This computer isn't on a local network.");
    case "unavailable":
      return `${t("Mr. Streamer can't reach receivers right now.")} ${failure.detail}`;
    case "stream":
      return describeStreamFailure(failure.failure);
  }
}

/** Why a reminder wasn't set, or reminders can't be read. */
function describeReminderFailure(
  reason: Extract<AppError, { kind: "reminder" }>["reason"],
): string {
  switch (reason) {
    case "started":
      return t("This programme has started.");
    case "not-in-guide":
      return t("The guide doesn't list this programme now.");
    case "unreadable":
      return t("Couldn't read your reminders.");
    case "newer":
      return t("Your reminders were saved by a newer version of Mr. Streamer.");
  }
}

/** Why a guide can't be used, or why a change to one didn't happen. */
function describeGuideFailure(failure: GuideFailure): string {
  switch (failure.kind) {
    case "address":
      return t("Enter the address of an XMLTV guide.");
    case "label":
      return t("A name can't be an address.");
    case "locked":
      return t("This guide needs its address again.");
    case "redirect":
      return failure.reason === "unencrypted"
        ? t("The address redirected to an unencrypted one, so Mr. Streamer stopped.")
        : t("The address redirected too many times.");
    case "not-xmltv":
      return t("The address answered, but not with an XMLTV guide.");
    case "incomplete":
      return t("The guide stopped before its end, or is damaged.");
    case "empty":
      return t("The guide lists no programmes.");
    case "ended":
      return t("Every programme in this guide has ended.");
    case "too-large":
      return t("This guide is larger than Mr. Streamer reads: {limit}.", {
        limit: tooLarge(failure.limit),
      });
    case "changed":
      return t("The guide changed meanwhile, so nothing was changed.");
  }
}

/** Which of the limits a guide is read under it is past, in the limit's own measure. */
function tooLarge(limit: Extract<GuideFailure, { kind: "too-large" }>["limit"]): string {
  switch (limit) {
    case "bytes":
      return t("over {size} unpacked", { size: formatMebibytes(GUIDE_LIMITS.bytes) });
    case "element":
      return t("one of its entries is over {size}", {
        size: formatMebibytes(GUIDE_LIMITS.elementBytes),
      });
    case "channels":
      return t("over {count} channels", { count: GUIDE_LIMITS.channels });
  }
}
