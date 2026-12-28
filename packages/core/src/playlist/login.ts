// What of a playlist link is a login: what the adapters keep off unencrypted addresses, and what
// saved copies hold none of.
import { decoded, type ProviderLogin } from "../provider.ts";

/** Query names whose values are as much a playlist link's login as the user info before its host. */
const LOGIN_NAMES: ReadonlySet<string> = new Set([
  "username",
  "user",
  "password",
  "pass",
  "pwd",
  "login",
  "token",
  "access_token",
  "auth",
  "key",
  "apikey",
  "api_key",
  "secret",
]);

/** Query names whose values say what a panel's playlist serves, as `type=m3u_plus&output=ts`. */
const SETTING_NAMES: ReadonlySet<string> = new Set(["type", "output"]);

/** Query names whose values name the viewer, as the user info before the host does. */
const USER_NAMES: ReadonlySet<string> = new Set(["username", "user", "login"]);

/** An uncertain value this long is taken for a token wherever it is: settings are shorter. */
const TOKEN_LENGTH = 16;

/**
 * What of playlist links is a login (`ProviderLogin`): the user info and `LOGIN_NAMES` values for
 * certain. Any other query value, such as `output=ts`, can be a setting as well as a token under a
 * name of the publisher's own, so it is uncertain.
 */
export function playlistLogin(...links: string[]): ProviderLogin {
  const secrets: string[] = [];
  const uncertain: string[] = [];

  for (const link of links) {
    const url = new URL(link);
    secrets.push(decoded(url.username), decoded(url.password));

    for (const [name, value] of url.searchParams)
      (LOGIN_NAMES.has(name.toLowerCase()) ? secrets : uncertain).push(value);
  }

  return { secrets: secrets.filter(Boolean), uncertain };
}

/**
 * The query values of `link` under names neither of its login (`LOGIN_NAMES`) nor of a setting
 * (`SETTING_NAMES`): each may be a token under a name of the publisher's own, as `sig`, as well
 * as a setting the app doesn't know. Saved copies hold none whole, however short.
 */
export function playlistUncertain(link: string): readonly string[] {
  return [...new URL(link).searchParams].flatMap(([name, value]) => {
    const known = name.toLowerCase();

    return value !== "" && !LOGIN_NAMES.has(known) && !SETTING_NAMES.has(known) ? [value] : [];
  });
}

/**
 * What of a playlist link no saved copy may hold, as an account's `[username, ...passwords]`: the
 * user it names, found only as a whole text as an account's username is, and as passwords the
 * rest of its login (`playlistLogin`), that user too when it is long enough to be a token, and
 * each uncertain value (`playlistUncertain`) that long. Shorter ones, as `hd=1`, would be found
 * within ordinary words: they count only whole.
 */
export function playlistSecrets(link: string): readonly string[] {
  const url = new URL(link);

  const username =
    [
      decoded(url.username),
      ...[...url.searchParams].flatMap(([name, value]) =>
        USER_NAMES.has(name.toLowerCase()) ? [value] : [],
      ),
    ].find(Boolean) ?? "";

  const { secrets } = playlistLogin(link);
  const at = username.length < TOKEN_LENGTH ? secrets.indexOf(username) : -1;

  return [
    username,
    ...(at === -1 ? secrets : secrets.toSpliced(at, 1)),
    ...playlistUncertain(link).filter((value) => value.length >= TOKEN_LENGTH),
  ];
}

/**
 * What of a playlist link its guide's address may not carry over http, as the native guide
 * reader checks the guide's redirects: `type` and `output` never count, and an unknown value long
 * enough to be a token counts wherever it is.
 */
export function playlistGuideLogin(link: string): ProviderLogin {
  return { secrets: playlistSecrets(link).filter(Boolean), uncertain: playlistUncertain(link) };
}
