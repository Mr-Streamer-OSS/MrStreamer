import { isBuiltin } from "node:module";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";
import { DurationSequencer } from "./test/sequencer.ts";
import { exclude, include } from "./test/suites.ts";

// Node keeps the code it compiles, with TypeScript's types stripped, on disk and loads it from
// there next time. The catalogue worker every app start runs, and the scripts tests run as
// commands, skip most of their start that way. The test processes inherit the setting.
process.env["NODE_COMPILE_CACHE"] ??= join(
  import.meta.dirname,
  "node_modules/.cache/node-compile-cache",
);

// The iOS and Android apps keep their own installs, which CI doesn't make (pnpm-workspace.yaml
// leaves them out). Their tests run the app's own TypeScript with the native modules mocked, so
// the shared packages, React, ArkType, Effect and fflate they import resolve from the desktop
// app's install instead: one copy of each, as each app's Metro resolves the shared packages'
// imports from the app (apps/ios/metro.config.cjs). ArkType, Effect and fflate stay aligned
// between installs; React Native pins each app's React separately. The behavior only the two
// mobile apps share (packages/mobile) is no desktop dependency: it resolves from its own package.
// Other bare specifiers (test tools and native/Expo packages) resolve from the root install only,
// never from an app's separate node_modules, so installing apps/android or apps/ios for type
// checking or native builds cannot change Vitest module IDs, invalidate mock matches across
// cached transforms, or make Vite parse React Native's Flow entrypoints for the native modules
// tests mock.
// Vite names modules by path with forward slashes, on Windows too (its normalizePath).
const mobile = ["apps/ios", "apps/android"].map(
  (app) => `${join(import.meta.dirname, app).replaceAll("\\", "/")}/`,
);

const rootPackage = join(import.meta.dirname, "package.json").replaceAll("\\", "/");
const desktop = join(import.meta.dirname, "apps/desktop/package.json").replaceAll("\\", "/");

const fromDesktop =
  /^(?:@mrstreamer\/(?:contracts|core)\/|(?:react(?:-dom)?|arktype|effect|fflate)(?:\/|$))/;

const mobilePackage = join(import.meta.dirname, "packages/mobile/package.json").replaceAll(
  "\\",
  "/",
);

const bareSpecifier = /^(?![./\\#]|\0|[a-zA-Z][a-zA-Z0-9+.-]*:).+/;

export const mobileResolver = {
  name: "mobile-tests-from-workspace-install",
  enforce: "pre" as const,
  async resolveId(
    this: {
      resolve(
        source: string,
        importer?: string,
        options?: { skipSelf?: boolean; ssr?: boolean },
      ): Promise<{ id: string; external?: boolean | "absolute" } | null>;
    },
    source: string,
    importer?: string,
    options?: { ssr?: boolean },
  ) {
    if (
      !importer ||
      importer.includes("/node_modules/") ||
      !mobile.some((app) => importer.startsWith(app))
    )
      return null;

    const from = source.startsWith("@mrstreamer/mobile/")
      ? mobilePackage
      : fromDesktop.test(source)
        ? desktop
        : bareSpecifier.test(source) && !isBuiltin(source)
          ? rootPackage
          : null;

    if (!from) return null;

    return (await this.resolve(source, from, { ...options, skipSelf: true })) ?? { id: source };
  },
};

const defaultWorkerCap = 8;

// Cap default workers on 16+ core hosts so shared machines don't spawn dozens of forked Node
// processes, while never raising Vitest's native run-mode or watch-mode defaults on smaller
// machines (CI runners, laptops, small VMs). CLI --maxWorkers and VITEST_MAX_WORKERS still
// override this cap.
export function defaultMaxWorkers(parallelism = availableParallelism()): number | undefined {
  return parallelism >= defaultWorkerCap * 2 ? defaultWorkerCap : undefined;
}

const maxWorkers = defaultMaxWorkers();

const config = defineConfig({
  plugins: [mobileResolver],
  test: {
    include,
    exclude,
    environment: "node",
    globalSetup: ["apps/desktop/test/catalogue-worker-bundle.ts"],
    // CI's shards split by recorded file durations, and every run starts its longest files first.
    sequence: { sequencer: DurationSequencer },
  },
});

if (maxWorkers !== undefined && config.test) {
  config.test.maxWorkers = maxWorkers;
}

export default config;
