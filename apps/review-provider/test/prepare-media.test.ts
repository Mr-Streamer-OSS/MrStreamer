import { describe, expect, it } from "vitest";
import { resolveStagePath } from "../scripts/prepare-media.ts";

describe("resolveStagePath", () => {
  it("preserves stage names directly under root", () => {
    expect(resolveStagePath("/stage", (parent) => parent)).toBe("/stage");
    expect(resolveStagePath("/s", (parent) => parent)).toBe("/s");
    expect(resolveStagePath("/stage/", (parent) => parent)).toBe("/stage");
  });

  it("canonicalizes symlinked parent directories and normalizes extra separators", () => {
    expect(
      resolveStagePath("/var/tmp/stage", (parent) =>
        parent === "/var/tmp" ? "/private/var/tmp" : parent,
      ),
    ).toBe("/private/var/tmp/stage");
    expect(resolveStagePath("/tmp//nested//stage", (parent) => parent)).toBe("/tmp/nested/stage");
  });

  it("rejects relative, root and dot stage paths", () => {
    for (const invalid of ["", "stage", "relative/stage", "/", "/tmp/.", "/tmp/.."]) {
      expect(() => resolveStagePath(invalid, (parent) => parent)).toThrow();
    }
  });
});
