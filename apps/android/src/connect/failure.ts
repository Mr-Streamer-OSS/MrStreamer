import type { AppError } from "@mrstreamer/contracts/errors";
import { LOCALES } from "@mrstreamer/contracts/language";
import { t as coreText, translate, type PlainKey } from "@mrstreamer/core/i18n";
import { describeRegistryFailure, registryFailureReason, t } from "./copy.ts";
import { playlistCopyKey, t as playlistText } from "./playlist-copy.ts";

type UnreachableCategory =
  | "refused"
  | "timeout"
  | "dns"
  | "reset"
  | "no-https"
  | "bad-certificate"
  | "not-xtream"
  | "not-playlist"
  | "redirect-limit"
  | "redirect-unencrypted"
  | "playlist-unencrypted"
  | "invalid-url"
  | "invalid-scheme"
  | "unreachable";

const CORE_UNREACHABLE_KEYS: readonly (readonly [PlainKey, UnreachableCategory])[] = [
  ["The server refused the connection.", "refused"],
  ["The server did not answer in time.", "timeout"],
  ["The server name could not be found.", "dns"],
  ["The connection was reset.", "reset"],
  ["The server doesn't offer an encrypted connection at this address.", "no-https"],
  ["The server's certificate isn't valid for this address.", "bad-certificate"],
  ["The server answered, but not like an Xtream API.", "not-xtream"],
  ["The address answered, but not with a playlist.", "not-playlist"],
  ["It redirected too many times.", "redirect-limit"],
  [
    "It redirected to an unencrypted address with your login in it, so Mr. Streamer stopped.",
    "redirect-unencrypted",
  ],
  [
    "The stream's playlist named an unencrypted address with your login in it, so Mr. Streamer stopped.",
    "playlist-unencrypted",
  ],
  ["The server address is not a valid URL.", "invalid-url"],
  ["The server address must start with http or https.", "invalid-scheme"],
];

const KNOWN_UNREACHABLE = new Map<string, UnreachableCategory>(
  CORE_UNREACHABLE_KEYS.flatMap(([key, category]) =>
    LOCALES.map((locale) => [translate(locale, key), category] as const),
  ),
);

const CORE_INCOMPLETE_LOGIN_KEYS: readonly PlainKey[] = [
  "The server address is not a valid URL.",
  "The server address must start with http or https.",
  "Enter a username and password, or paste an M3U link.",
];

const KNOWN_INCOMPLETE_LOGIN = new Map<string, PlainKey>(
  CORE_INCOMPLETE_LOGIN_KEYS.flatMap((key) =>
    LOCALES.map((locale) => [translate(locale, key), key] as const),
  ),
);

/**
 * Extracts only the provider's host (and non-default port) from an HTTP(S) server address,
 * stripping credentials, paths, query parameters and fragments. Returns empty for unparseable or
 * non-HTTP(S) inputs so no raw string or secret reaches the UI.
 */
function serverHost(server: string): string {
  const trimmed = server.trim();

  if (!trimmed) return "";

  if (/^https?:\/\//i.test(trimmed)) return URL.parse(trimmed)?.host ?? "";

  if (trimmed.startsWith("/")) return "";

  const authority = trimmed.split(/[/?#]/, 1)[0] ?? "";

  if (!authority || /[=\s]/.test(authority)) return "";

  const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(trimmed);

  // Reject non-http(s) schemes (file:, ftp://, mailto:) while allowing schemeless host:port.
  if (hasScheme && !/^[a-z\d.-]+:\d+(?:[/?#]|$)/i.test(trimmed)) return "";

  const parsed = URL.parse(`http://${trimmed}`);

  return parsed?.protocol === "http:" ? parsed.host : "";
}

/**
 * Maps an unreachable detail (either an already-localized core/playlist reason or a raw Android
 * OkHttp/fetch Java networking exception) into a closed set of safe diagnostic categories.
 * Unrecognized or generic native messages (such as `Network request failed`) fall back to
 * `"unreachable"` so raw exception text never reaches the UI.
 */
function classifyUnreachable(detail: string): UnreachableCategory {
  const trimmed = detail.trim();

  if (!trimmed) return "unreachable";

  const known = KNOWN_UNREACHABLE.get(trimmed);

  if (known) return known;

  if (playlistCopyKey(trimmed) === "The address answered, but not with a playlist.")
    return "not-playlist";

  // Check explicit timeout markers before connection refusal: Android's SocketTimeoutException
  // (and OkHttp connect timeouts) also include "failed to connect to ... after <ms>".
  if (
    /\b(?:SocketTimeoutException|ConnectTimeoutException|TimeoutError|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ERR_TIMED_OUT)\b|timed out|\bafter\s+\d+\s*ms\b/i.test(
      trimmed,
    )
  )
    return "timeout";

  // Check offline/no-route/down-interface before ConnectException so local network failures
  // don't blame the server for refusing the connection.
  if (
    /\b(?:NoRouteToHostException|ENETUNREACH|EHOSTUNREACH|ENETDOWN|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED)\b|network is unreachable|network is down|no route to host|host unreachable/i.test(
      trimmed,
    )
  )
    return "unreachable";

  if (
    /\b(?:UnknownHostException|GaiException|ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_NODATA|ERR_NAME_NOT_RESOLVED|getaddrinfo)\b|unable to resolve host|no address associated with hostname/i.test(
      trimmed,
    )
  )
    return "dns";

  if (
    /\b(?:CertPathValidatorException|CertificateException|SSLPeerUnverifiedException|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|ERR_TLS_CERT_ALTNAME_INVALID)\b|\bERR_CERT_|trust anchor for certification path not found|hostname\b[^\n]{0,256}\bnot verified/i.test(
      trimmed,
    )
  )
    return "bad-certificate";

  if (
    /\b(?:ERR_SSL_WRONG_VERSION_NUMBER|ERR_SSL_PACKET_LENGTH_TOO_LONG|WRONG_VERSION_NUMBER|PACKET_LENGTH_TOO_LONG)\b|wrong version number/i.test(
      trimmed,
    )
  )
    return "no-https";

  if (
    /\b(?:ECONNRESET|ERR_CONNECTION_RESET|ECONNABORTED|StreamResetException)\b|connection reset|software caused connection abort/i.test(
      trimmed,
    )
  )
    return "reset";

  if (
    /\b(?:ECONNREFUSED|ERR_CONNECTION_REFUSED|ConnectException)\b|connection refused|failed to connect to\b/i.test(
      trimmed,
    )
  )
    return "refused";

  // Checked after exception classes so hostnames like "timeout.example.invalid" don't match.
  if (/(?<![.-])\btimeout\b(?![.-])/i.test(trimmed)) return "timeout";

  return "unreachable";
}

function describeUnreachable(server: string, detail: string): string {
  const host = serverHost(server);

  const lead = host
    ? coreText("Can't reach {server}.", { server: host })
    : t("Can't reach this provider.");

  switch (classifyUnreachable(detail)) {
    case "refused":
      return `${lead} ${coreText("The server refused the connection.")} ${t("Check the address and try again.")}`;
    case "timeout":
      return `${lead} ${coreText("The server did not answer in time.")} ${t("Check your connection and try again.")}`;
    case "dns":
      return `${lead} ${coreText("The server name could not be found.")} ${t("Check the address and your connection.")}`;
    case "reset":
      return `${lead} ${coreText("The connection was reset.")} ${t("Check your connection and try again.")}`;
    case "no-https":
      return `${lead} ${coreText("The server doesn't offer an encrypted connection at this address.")}`;
    case "bad-certificate":
      return `${lead} ${coreText("The server's certificate isn't valid for this address.")}`;
    case "not-xtream":
      return `${lead} ${coreText("The server answered, but not like an Xtream API.")}`;
    case "not-playlist":
      return `${lead} ${playlistText("The address answered, but not with a playlist.")}`;
    case "redirect-limit":
      return `${lead} ${coreText("It redirected too many times.")}`;
    case "redirect-unencrypted":
      return `${lead} ${coreText("It redirected to an unencrypted address with your login in it, so Mr. Streamer stopped.")}`;
    case "playlist-unencrypted":
      return `${lead} ${coreText("The stream's playlist named an unencrypted address with your login in it, so Mr. Streamer stopped.")}`;
    case "invalid-url":
      return `${lead} ${coreText("The server address is not a valid URL.")}`;
    case "invalid-scheme":
      return `${lead} ${coreText("The server address must start with http or https.")}`;
    case "unreachable":
      return `${lead} ${t("Check your connection and try again.")}`;
  }
}

function describeUnexpected(detail: string): string {
  const trimmed = detail.trim();
  const registry = registryFailureReason(trimmed);

  if (registry) return describeRegistryFailure(registry);

  const playlist = playlistCopyKey(trimmed);

  if (playlist) return playlistText(playlist);

  return t("Something went wrong. Try again.");
}

/**
 * Concise localized copy for the failures connecting and listing channels meet, in the desktop and
 * iOS apps' words where shared and Android's own for phone storage and recovery guidance. A
 * provider's address appears as its host only; raw native exceptions and logins never reach the UI.
 */
export function describeFailure(error: AppError): string {
  switch (error.kind) {
    case "incomplete-login": {
      const trimmed = error.detail.trim();
      const playlist = playlistCopyKey(trimmed);

      if (playlist) return playlistText(playlist);

      const core = KNOWN_INCOMPLETE_LOGIN.get(trimmed);

      return core ? coreText(core) : error.detail;
    }

    case "invalid-input":
      return error.detail;
    case "invalid-login":
      return coreText("The provider rejected this username or password.");
    case "account-inactive":
      return error.state === "expired"
        ? coreText("The provider reports this subscription as expired.")
        : error.state === "banned"
          ? coreText("The provider reports this subscription as banned.")
          : coreText("The provider reports this subscription as disabled.");
    case "unreachable":
      return describeUnreachable(error.server, error.detail);
    case "provider-error":
      return coreText("The provider answered with an error (HTTP {status}).", {
        status: String(error.status),
      });
    case "keychain-refused":
      return t("This phone would not keep the login safe. Nothing was saved.");
    case "needs-secret":
      return t("This phone no longer has its login. Add the provider again to sign in.");
    case "unexpected":
      return describeUnexpected(error.detail);
    default:
      return error.kind;
  }
}
