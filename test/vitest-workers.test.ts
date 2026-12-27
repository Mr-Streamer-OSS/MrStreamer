import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveConfig } from "vitest/node";
import config, { defaultMaxWorkers } from "../vitest.config.ts";

const repoRoot = join(import.meta.dirname, "..");

describe("default Vitest worker cap", () => {
  it.each([1, 4, 8, 9, 12, 15])(
    "leaves Vitest native run and watch defaults untouched on %i cores",
    (cores) => {
      expect(defaultMaxWorkers(cores)).toBeUndefined();
    },
  );

  it.each([16, 24, 32])("caps default workers at 8 on %i cores", (cores) => {
    expect(defaultMaxWorkers(cores)).toBe(8);
  });

  it("applies defaultMaxWorkers to the exported root Vitest config", () => {
    const expected = defaultMaxWorkers();

    expect(config.test?.maxWorkers).toBe(expected);

    if (expected === undefined) {
      expect(config.test).not.toHaveProperty("maxWorkers");
    }
  });

  it("never exceeds Vitest's native default in run or watch mode and allows CLI overrides", async () => {
    vi.stubEnv("VITEST_MAX_WORKERS", "");

    try {
      const configuredCap = defaultMaxWorkers();

      for (const watch of [false, true]) {
        const nativeDefault = await resolveConfig({ root: repoRoot, watch, config: false });
        const resolved = await resolveConfig({ root: repoRoot, watch });
        const expected = configuredCap ?? nativeDefault.test.maxWorkers;

        expect(resolved.test.maxWorkers).toBe(expected);
        expect(resolved.test.maxWorkers).toBeLessThanOrEqual(nativeDefault.test.maxWorkers);
      }

      const resolvedLowerOverride = await resolveConfig({
        root: repoRoot,
        watch: false,
        maxWorkers: 2,
      });

      expect(resolvedLowerOverride.test.maxWorkers).toBe(2);

      const resolvedHigherOverride = await resolveConfig({
        root: repoRoot,
        watch: false,
        maxWorkers: 12,
      });

      expect(resolvedHigherOverride.test.maxWorkers).toBe(12);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
