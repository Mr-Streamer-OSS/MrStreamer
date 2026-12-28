import { type as arkType } from "arktype";
import type { Json } from "@mrstreamer/contracts/json";
import { holdsSecret, NO_SECRETS, type Secrets } from "@mrstreamer/mobile/accounts/login-in-text";
import type { Source } from "./sources.ts";

// Whether text the app keeps on disk could give a subscription's login away. The saved copies of
// lists, title details and picture addresses use `@mrstreamer/mobile/accounts/login-in-text`
// (the same check Android uses) to keep artwork addresses that may carry the login out of their
// files, and to leave out or replace anything else that holds a login secret. Pure: nothing here
// reads or writes a file.

/** The longest artwork address kept. */
export const URL_LENGTH = 2048;

/** How many layers of percent-encoding a kept address may decode through. */
const LAYERS = 4;

/** What of a Source the checks here read: its precomputed login secrets. */
export type SourceLogin = Pick<Source, "secrets">;

/** A Source's login secrets as the shared check reads them. */
export const secretsFrom = ({ secrets }: SourceLogin): Secrets => secrets;

export { holdsSecret, NO_SECRETS, type Secrets };

/** Whether `url` has malformed percent-encoding or keeps decoding past `LAYERS` layers. */
function malformedEncoding(url: string): boolean {
  let current = url;

  for (let layer = 0; layer < LAYERS; layer++) {
    if (!current.includes("%")) return false;

    try {
      const next = decodeURIComponent(current);

      if (next === current) return false;
      current = next;
    } catch {
      return true;
    }
  }

  return current.includes("%");
}

/**
 * Whether `url`, an artwork address, gives `secrets` away, carries a login of its own, or has
 * malformed or too-deeply layered percent-encoding.
 */
export function exposes(url: string, secrets: Secrets): boolean {
  return holdsSecret(url, secrets) || malformedEncoding(url);
}

/**
 * `url` when the disk may keep it: an http(s) address of at most 2048 characters with no login
 * of its own that doesn't give `secrets` away (`exposes`). Otherwise null.
 */
export function safeUrl(url: string | null, secrets: Secrets): string | null {
  if (url === null || url.length > URL_LENGTH) return null;
  const parsed = URL.parse(url);

  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return null;
  }

  return exposes(url, secrets) ? null : url;
}

/**
 * Whether any text within `value`, a copied row or record, may hold one of `secrets` or an
 * address with a login (`holdsSecret`). Numbers and field names aren't checked.
 */
export function holds(value: Json | undefined, secrets: Secrets): boolean {
  if (arkType.keywords.string.root.allows(value)) return holdsSecret(value, secrets);

  if (Array.isArray(value)) return value.some((each) => holds(each, secrets));

  return (
    arkType.keywords.object.root.allows(value) &&
    Object.values(value).some((each: Json | undefined) => holds(each, secrets))
  );
}
