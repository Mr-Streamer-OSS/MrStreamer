import { createRequire } from "node:module";
import { join, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

interface ResolutionContext {
  readonly originModulePath: string;
  readonly resolveRequest: (
    ctx: ResolutionContext,
    name: string,
    platform: string | null,
  ) => string;
}

type ResolveRequest = ResolutionContext["resolveRequest"];

type WithSharedPackages = (
  config: { watchFolders: string[]; resolver: { resolveRequest?: ResolveRequest } },
  appDir: string,
) => { watchFolders: string[]; resolver: { resolveRequest?: ResolveRequest } };

const withSharedPackages = createRequire(import.meta.url)(
  "../metro-config.cjs",
) as WithSharedPackages;

describe("mobile metro config helper", () => {
  it("watches shared packages and rewrites only bare imports from them", () => {
    const appDir = resolve("/repo/apps/ios");
    const packages = resolve("/repo/packages");
    const fromApp = join(appDir, "index.ts");
    const shared = join(packages, "core", "src", "index.ts");
    const appFile = join(appDir, "src", "account.ts");
    const sibling = `${packages}-extra${sep}index.ts`;

    const config = withSharedPackages(
      { watchFolders: [resolve("/repo/apps/ios/extra")], resolver: {} },
      appDir,
    );

    expect(config.watchFolders).toEqual([resolve("/repo/apps/ios/extra"), packages]);

    const cases: readonly [string, string, string][] = [
      [shared, "arktype", fromApp],
      [shared, "./other", shared],
      [shared, resolve("/abs/module.ts"), shared],
      [appFile, "arktype", appFile],
      [sibling, "arktype", sibling],
    ];

    for (const [originModulePath, moduleName, expectedOrigin] of cases) {
      const seen = config.resolver.resolveRequest!(
        {
          originModulePath,
          resolveRequest: (ctx, name, platform) => `${ctx.originModulePath}|${name}|${platform}`,
        },
        moduleName,
        "ios",
      );

      expect(seen).toBe(`${expectedOrigin}|${moduleName}|ios`);
    }
  });
});
