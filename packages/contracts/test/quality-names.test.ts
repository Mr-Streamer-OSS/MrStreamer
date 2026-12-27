import { expect, it } from "vitest";
import { QUALITIES, QUALITY_NAMES } from "../src/library.ts";
import { QUALITY_HINT_NAMES, QUALITY_HINTS } from "../src/title-filters.ts";

it("names every live quality, best first", () => {
  expect(QUALITIES.map((quality) => QUALITY_NAMES[quality])).toEqual(["4K", "Full HD", "HD", "SD"]);
});

it("names every known title quality and leaves Unknown to each app's translation", () => {
  const known = QUALITY_HINTS.filter((hint) => hint !== "unknown");
  expect(known.map((hint) => QUALITY_HINT_NAMES[hint])).toEqual(["4K", "Full HD", "HD", "SD"]);
  expect(QUALITY_HINT_NAMES).not.toHaveProperty("unknown");
});
