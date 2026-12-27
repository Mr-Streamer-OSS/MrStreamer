import { afterEach, expect, it, vi } from "vitest";
import { safeFetch, USER_AGENT } from "../src/platform/fetch.ts";

afterEach(() => vi.unstubAllGlobals());

/** What the platform's fetch is given when a provider read asks for `init`. */
async function sent(init?: RequestInit) {
  const response = new Response("ok");
  const platformFetch = vi.fn<typeof fetch>(async () => response);
  vi.stubGlobal("fetch", platformFetch);

  expect(await safeFetch("https://provider.example/live", init)).toBe(response);
  expect(platformFetch).toHaveBeenCalledOnce();
  const [input, passed] = platformFetch.mock.calls[0]!;
  expect(input).toBe("https://provider.example/live");

  return { ...passed, headers: Object.fromEntries(new Headers(passed?.headers)) };
}

it("names the app to providers", () => {
  expect(USER_AGENT).toBe("MrStreamer-Android/0.1.0");
});

it("keeps no cookie and no cached response", async () => {
  expect(await sent()).toEqual({
    credentials: "omit",
    headers: { "cache-control": "no-store" },
  });
});

it("overrides a caller's cookies and caching", async () => {
  expect(
    await sent({ credentials: "include", headers: { "cache-control": "max-age=60" } }),
  ).toEqual({ credentials: "omit", headers: { "cache-control": "no-store" } });
});

it.each([
  ["an object", { "User-Agent": USER_AGENT, Range: "bytes=0-1" }],
  ["Headers", new Headers({ "User-Agent": USER_AGENT, Range: "bytes=0-1" })],
])("keeps the caller's headers from %s, and its other options", async (_, headers) => {
  const { signal } = new AbortController();
  const before = [...new Headers(headers)];

  expect(await sent({ method: "POST", signal, headers })).toEqual({
    method: "POST",
    signal,
    credentials: "omit",
    headers: { "user-agent": USER_AGENT, range: "bytes=0-1", "cache-control": "no-store" },
  });
  expect([...new Headers(headers)]).toEqual(before);
});
