import { AppFailure, type AppError } from "@mrstreamer/contracts/errors";
import { expect, it } from "vitest";
import { appError, describeCommonError } from "../src/errors.ts";

it("keeps an AppFailure's typed error and calls anything else unexpected", () => {
  expect(appError(new AppFailure({ kind: "no-list" }))).toEqual({ kind: "no-list" });
  expect(appError(new Error("Timed out"))).toEqual({ kind: "unexpected", detail: "Timed out" });
  expect(appError(42)).toEqual({ kind: "unexpected", detail: "42" });
});

it("words the errors both apps say alike", () => {
  const network: AppError = { kind: "stream", failure: { kind: "network", detail: "Reset." } };

  expect(describeCommonError(network)).toBe("The connection to the provider failed. Reset.");
  expect(describeCommonError({ kind: "catch-up", reason: "outside", days: 7 })).toBe(
    "Catch-up on this channel goes back 7 days.",
  );
  expect(
    describeCommonError({
      kind: "unreachable",
      server: "http://tv.example:80",
      detail: "Refused.",
    }),
  ).toBe("Can't reach tv.example:80. Refused.");
});

it.each<AppError>([
  { kind: "keychain-refused" },
  { kind: "invalid-input", detail: "x" },
  { kind: "unexpected", detail: "x" },
  { kind: "unencrypted-only", server: "https://tv.example" },
])("leaves $kind to each app", (error) => {
  expect(describeCommonError(error)).toBeNull();
});
