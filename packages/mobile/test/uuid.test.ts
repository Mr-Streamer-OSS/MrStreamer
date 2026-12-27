import { afterEach, expect, it, vi } from "vitest";
import { randomUuid } from "../telemetry/uuid.ts";

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["the engine's random bytes", globalThis.crypto],
  ["Math.random where the engine has none", undefined],
])("makes distinct version 4 UUIDs from %s", (_from, crypto) => {
  vi.stubGlobal("crypto", crypto);
  const made = Array.from({ length: 200 }, randomUuid);

  expect(new Set(made).size).toBe(made.length);

  for (const uuid of made)
    expect(uuid).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
});
