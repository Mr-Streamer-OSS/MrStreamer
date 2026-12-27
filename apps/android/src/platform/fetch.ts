/** What the providers see the app as. */
export const USER_AGENT = "MrStreamer-Android/0.1.0";

/**
 * The fetch for every provider read. Xtream addresses carry the login in their path: no response is
 * kept in an HTTP cache, and no provider's cookie is stored, where it would outlive Remove.
 */
export const safeFetch: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  headers.set("Cache-Control", "no-store");

  return fetch(input, { ...init, headers, credentials: "omit" });
};
