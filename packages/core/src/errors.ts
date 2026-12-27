// What the desktop and iOS apps say the same way when something fails, so both share the wording
// and its translations. Each app's own errors.ts words the other kinds.
import { AppFailure, type AppError } from "@mrstreamer/contracts/errors";
import type { StreamFailure } from "@mrstreamer/contracts/playback";
import { formatDate, t } from "./i18n.ts";

/** The errors both apps word alike. */
type CommonError = Extract<
  AppError,
  {
    kind:
      | "incomplete-login"
      | "invalid-login"
      | "account-inactive"
      | "unreachable"
      | "provider-error"
      | "no-subscription"
      | "needs-secret"
      | "channel-not-found"
      | "catch-up"
      | "title-not-found"
      | "stream";
  }
>;

/** The typed error behind a failed call, or an `unexpected` error for anything else. */
export function appError(cause: unknown): AppError {
  if (cause instanceof AppFailure) return cause.error;

  return { kind: "unexpected", detail: cause instanceof Error ? cause.message : String(cause) };
}

/** One sentence for an error both apps word alike, or null for a kind each app words itself. */
export function describeCommonError(error: CommonError): string;
export function describeCommonError(error: AppError): string | null;
export function describeCommonError(error: AppError): string | null {
  switch (error.kind) {
    case "incomplete-login":
      return error.detail;
    case "invalid-login":
      return t("The provider rejected this username or password.");
    case "account-inactive":
      if (error.state === "expired" && error.expiresAt) {
        return t("This subscription expired on {date}.", {
          date: formatDate(Date.parse(error.expiresAt), "date"),
        });
      }

      return error.state === "expired"
        ? t("The provider reports this subscription as expired.")
        : error.state === "banned"
          ? t("The provider reports this subscription as banned.")
          : t("The provider reports this subscription as disabled.");
    case "unreachable":
      return `${t("Can't reach {server}.", { server: error.server.replace(/^https?:\/\//, "") })} ${error.detail}`;
    case "provider-error":
      return t("The provider answered with an error (HTTP {status}).", {
        status: String(error.status),
      });
    case "no-subscription":
      return t("No subscription is connected.");
    case "needs-secret":
      return t("This subscription needs its password or link again, in Settings.");
    case "channel-not-found":
      return t("This channel is no longer in the provider's list.");
    case "catch-up":
      return error.reason === "none"
        ? t("This channel has no catch-up.")
        : t("Catch-up on this channel goes back {count} days.", { count: error.days });
    case "title-not-found":
      return t("The provider no longer lists this title.");
    case "stream":
      return describeStreamFailure(error.failure);
    default:
      return null;
  }
}

/** Why a movie, an episode or a provider's file didn't come. */
export function describeStreamFailure(failure: StreamFailure): string {
  switch (failure.kind) {
    case "refused":
      return t("The provider refused this title. Another device may be using your connection.");
    case "unavailable":
      return t("The provider has no file for this title right now.");
    case "provider-error":
      return t("The provider answered with an error (HTTP {status}).", {
        status: String(failure.status),
      });
    case "network":
      return `${t("The connection to the provider failed.")} ${failure.detail}`;
    case "unsupported":
      return `${t("Mr. Streamer can't play this file.")} ${failure.detail}`;
  }
}
