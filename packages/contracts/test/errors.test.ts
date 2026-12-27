import { expect, it } from "vitest";
import { appError, AppFailure } from "../src/errors.ts";

it("keeps an AppFailure's typed error and calls anything else unexpected", () => {
  expect(appError(new AppFailure({ kind: "no-list" }))).toEqual({ kind: "no-list" });
  expect(appError(new Error("Timed out"))).toEqual({ kind: "unexpected", detail: "Timed out" });
  expect(appError(42)).toEqual({ kind: "unexpected", detail: "42" });
});
