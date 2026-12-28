import { describe, expect, it } from "vitest";
import { concatBytes } from "@mrstreamer/core/bytes";

describe("joining bytes", () => {
  it("joins the parts in order, empty ones and views into larger buffers included", () => {
    const view = Uint8Array.of(9, 3, 4, 9).subarray(1, 3);

    expect(concatBytes([Uint8Array.of(1, 2), new Uint8Array(0), view])).toEqual(
      Uint8Array.of(1, 2, 3, 4),
    );
  });

  it("gives an empty array for no parts", () => {
    expect(concatBytes([])).toEqual(new Uint8Array(0));
  });

  it("returns a sole part as it is, without a copy", () => {
    const part = Uint8Array.of(1, 2);

    expect(concatBytes([part])).toBe(part);
  });

  it("shares no memory with two or more parts, also when all but one are empty", () => {
    const part = Uint8Array.of(1, 2);
    const joined = concatBytes([new Uint8Array(0), part]);
    joined[0] = 7;

    expect(part).toEqual(Uint8Array.of(1, 2));
  });
});
