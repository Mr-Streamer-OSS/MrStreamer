import { describe, expect, it } from "vitest";
import { isJsonObject, isStrings, textOf, type Json } from "../src/json.ts";

const notText: readonly (Json | undefined)[] = [
  undefined,
  null,
  0,
  Number.NaN,
  true,
  {},
  ["text"],
  Object("text"),
];

describe("isJsonObject", () => {
  it.each([[{}], [{ one: 1 }], [Object.create(null)]])("accepts %o", (value) => {
    expect(isJsonObject(value)).toBe(true);
  });

  it("refuses null, a missing field, an array, functions and plain values", () => {
    const others: readonly unknown[] = [null, 0, Number.NaN, "text", true, [], [{}], () => {}];
    expect([undefined, ...others].filter(isJsonObject)).toEqual([]);
  });
});

describe("textOf", () => {
  it.each(["text", ""])("returns %j as it is", (value) => {
    expect(textOf(value)).toBe(value);
  });

  it("answers null for everything else, String objects included", () => {
    expect(notText.map((value) => textOf(value))).toEqual(notText.map(() => null));
    expect(textOf(Object.create(null))).toBeNull();
  });
});

describe("isStrings", () => {
  it.each([[[]], [["one", ""]]])("accepts %j", (value) => {
    expect(isStrings(value)).toBe(true);
  });

  it("refuses an array with anything but text in it, including sparse holes", () => {
    expect(notText.filter((value) => isStrings(["one", value]))).toEqual([]);
    const sparse: string[] = [];
    sparse[1] = "one";
    expect(isStrings(Array(1))).toBe(false);
    expect(isStrings(sparse)).toBe(false);
  });

  it("refuses what is not an array", () => {
    expect(["one", null, undefined, { 0: "one", length: 1 }].filter(isStrings)).toEqual([]);
  });
});
