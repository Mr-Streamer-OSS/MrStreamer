import { join } from "node:path";
import { describe, expect, it } from "vitest";
import bundleCatalogueWorker, { needsCatalogueWorkerBundle } from "./catalogue-worker-bundle.ts";

const POSIX_ROOT = "/repo";
const POSIX_DESKTOP_TEST = `${POSIX_ROOT}/apps/desktop/test`;

const WIN_ROOT = "C:\\repo";
const WIN_DESKTOP_TEST = `${WIN_ROOT}\\apps\\desktop\\test`;

describe("needsCatalogueWorkerBundle", () => {
  it.each([
    ["core", `${POSIX_ROOT}/packages/core/test/text.test.ts`],
    ["mobile", `${POSIX_ROOT}/packages/mobile/test/downloads.test.ts`],
    ["ios", `${POSIX_ROOT}/apps/ios/test/downloads.test.ts`],
    ["android", `${POSIX_ROOT}/apps/android/test/formats.test.ts`],
    ["marketing", `${POSIX_ROOT}/apps/marketing/test/pages.test.ts`],
    ["review-provider", `${POSIX_ROOT}/apps/review-provider/test/provider.test.ts`],
    ["desktop renderer", `${POSIX_ROOT}/apps/desktop/test/renderer/about.test.ts`],
    ["root test", `${POSIX_ROOT}/test/docs-references.test.ts`],
    ["sibling directory", `${POSIX_ROOT}/apps/desktop/test-extra/worker.test.ts`],
  ])("returns false for POSIX %s tests", (_label, filepath) => {
    expect(needsCatalogueWorkerBundle([filepath], POSIX_DESKTOP_TEST)).toBe(false);
  });

  it.each([
    ["core", `${WIN_ROOT}\\packages\\core\\test\\text.test.ts`],
    ["ios", `${WIN_ROOT}\\apps\\ios\\test\\downloads.test.ts`],
    ["android", `${WIN_ROOT}\\apps\\android\\test\\formats.test.ts`],
    ["desktop renderer", `${WIN_ROOT}\\apps\\desktop\\test\\renderer\\about.test.ts`],
    ["root test", `${WIN_ROOT}\\test\\docs-references.test.ts`],
  ])("returns false for Windows %s tests", (_label, filepath) => {
    expect(needsCatalogueWorkerBundle([filepath], WIN_DESKTOP_TEST)).toBe(false);
    expect(needsCatalogueWorkerBundle([filepath.replaceAll("\\", "/")], WIN_DESKTOP_TEST)).toBe(
      false,
    );
  });

  it("returns true for desktop main tests on POSIX and Windows", () => {
    expect(
      needsCatalogueWorkerBundle([`${POSIX_DESKTOP_TEST}/ondemand.test.ts`], POSIX_DESKTOP_TEST),
    ).toBe(true);
    expect(
      needsCatalogueWorkerBundle([`${POSIX_DESKTOP_TEST}/guide-index.test.ts`], POSIX_DESKTOP_TEST),
    ).toBe(true);
    expect(
      needsCatalogueWorkerBundle(
        [`${POSIX_DESKTOP_TEST}/renderer-foo/worker.test.ts`],
        POSIX_DESKTOP_TEST,
      ),
    ).toBe(true);
    expect(
      needsCatalogueWorkerBundle([`${WIN_DESKTOP_TEST}\\ondemand.test.ts`], WIN_DESKTOP_TEST),
    ).toBe(true);
    expect(
      needsCatalogueWorkerBundle(
        ["c:/repo/apps/desktop/test/ondemand.test.ts"],
        `${WIN_DESKTOP_TEST}\\`,
      ),
    ).toBe(true);
  });

  it("returns true for mixed runs containing a desktop main test and for empty fallback", () => {
    expect(
      needsCatalogueWorkerBundle(
        [
          `${POSIX_ROOT}/packages/core/test/text.test.ts`,
          `${POSIX_ROOT}/apps/desktop/test/renderer/about.test.ts`,
          `${POSIX_DESKTOP_TEST}/ondemand.test.ts`,
        ],
        POSIX_DESKTOP_TEST,
      ),
    ).toBe(true);
    expect(needsCatalogueWorkerBundle([], POSIX_DESKTOP_TEST)).toBe(true);
  });
});

describe("bundleCatalogueWorker", () => {
  it("provides null without bundling when no selected test uses desktop main workers", async () => {
    const provided: Array<readonly [string, string | null]> = [];
    const repoRoot = join(import.meta.dirname, "..", "..", "..");

    const teardown = await bundleCatalogueWorker({
      vitest: {
        config: { watch: false },
        state: {
          getPaths: () => [join(repoRoot, "packages/core/test/text.test.ts")],
        },
      },
      provide(key: string, value: string | null) {
        provided.push([key, value]);
      },
    });

    try {
      expect(teardown).toBeUndefined();
      expect(provided).toEqual([["catalogueWorker", null]]);
    } finally {
      await teardown?.();
    }
  });

  it("provides null without bundling in watch mode even when desktop main tests are selected", async () => {
    const provided: Array<readonly [string, string | null]> = [];
    const repoRoot = join(import.meta.dirname, "..", "..", "..");

    const teardown = await bundleCatalogueWorker({
      vitest: {
        config: { watch: true },
        state: {
          getPaths: () => [join(repoRoot, "apps/desktop/test/ondemand.test.ts")],
        },
      },
      provide(key: string, value: string | null) {
        provided.push([key, value]);
      },
    });

    try {
      expect(teardown).toBeUndefined();
      expect(provided).toEqual([["catalogueWorker", null]]);
    } finally {
      await teardown?.();
    }
  });
});
