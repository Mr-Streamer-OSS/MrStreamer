import { type } from "arktype";
import { describe, expect, it } from "vitest";
import { owned, ownedChannel } from "../src/preferences.ts";
import type { OwnedId } from "../src/subscription.ts";

const accepts = (schema: typeof owned | typeof ownedChannel, value: Partial<OwnedId>) =>
  !(schema()(value) instanceof type.errors);

describe.each([
  { name: "owned", schema: owned, emptyId: true },
  { name: "ownedChannel", schema: ownedChannel, emptyId: false },
])("$name", ({ schema, emptyId }) => {
  it("accepts an id with its subscription", () => {
    expect(accepts(schema, { subscriptionId: "s1", id: "11" })).toBe(true);
  });

  it(`${emptyId ? "accepts" : "refuses"} an empty id`, () => {
    expect(accepts(schema, { subscriptionId: "s1", id: "" })).toBe(emptyId);
  });

  it.each([{ subscriptionId: "", id: "11" }, { id: "11" }, { subscriptionId: "s1" }])(
    "refuses %o",
    (value) => {
      expect(accepts(schema, value)).toBe(false);
    },
  );
});
