import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import config, { mobileResolver } from "../vitest.config.ts";

const repoRoot = join(import.meta.dirname, "..").replaceAll("\\", "/");
const rootPackage = `${repoRoot}/package.json`;
const desktopPackage = `${repoRoot}/apps/desktop/package.json`;
const mobilePackage = `${repoRoot}/packages/mobile/package.json`;

describe("mobile Vitest module resolution", () => {
  it("registers mobileResolver with enforce: pre in the root Vitest config", () => {
    expect(mobileResolver.enforce).toBe("pre");
    expect((config.plugins ?? []).flat()).toContain(mobileResolver);
  });

  it.each([
    { app: "apps/android", importer: `${repoRoot}/apps/android/src/reminders/runtime.ts` },
    { app: "apps/ios", importer: `${repoRoot}/apps/ios/src/app/(tabs)/_layout.tsx` },
  ])("keeps $app native and Expo bare specifiers out of app node_modules", async ({ importer }) => {
    const resolve = vi.fn(async (source: string, from?: string) => {
      if (from === rootPackage && source === "vitest") {
        return { id: `${repoRoot}/node_modules/vitest/index.js` };
      }

      return null;
    });

    for (const specifier of ["react-native", "@expo/vector-icons/MaterialIcons"]) {
      const result = await mobileResolver.resolveId.call({ resolve }, specifier, importer, {
        ssr: true,
      });

      expect(result).toEqual({ id: specifier });
      expect(resolve).toHaveBeenLastCalledWith(specifier, rootPackage, {
        ssr: true,
        skipSelf: true,
      });
    }

    const vitestResult = await mobileResolver.resolveId.call({ resolve }, "vitest", importer, {
      ssr: true,
    });

    expect(vitestResult).toEqual({ id: `${repoRoot}/node_modules/vitest/index.js` });
    expect(resolve).toHaveBeenLastCalledWith("vitest", rootPackage, {
      ssr: true,
      skipSelf: true,
    });
  });

  it("keeps desktop-aligned, shared mobile, relative, builtin and non-mobile imports intact", async () => {
    const resolve = vi.fn(async (source: string, from?: string) => ({
      id: `resolved:${from}:${source}`,
    }));

    const androidImporter = `${repoRoot}/apps/android/src/app/connect.tsx`;
    const iosImporter = `${repoRoot}/apps/ios/src/account.ts`;

    expect(await mobileResolver.resolveId.call({ resolve }, "react", androidImporter, {})).toEqual({
      id: `resolved:${desktopPackage}:react`,
    });
    expect(
      await mobileResolver.resolveId.call({ resolve }, "react-dom/client", androidImporter, {}),
    ).toEqual({
      id: `resolved:${desktopPackage}:react-dom/client`,
    });
    expect(
      await mobileResolver.resolveId.call({ resolve }, "@mrstreamer/core/i18n", iosImporter, {}),
    ).toEqual({
      id: `resolved:${desktopPackage}:@mrstreamer/core/i18n`,
    });
    expect(
      await mobileResolver.resolveId.call(
        { resolve },
        "@mrstreamer/mobile/accounts/sign-ins",
        iosImporter,
        {},
      ),
    ).toEqual({
      id: `resolved:${mobilePackage}:@mrstreamer/mobile/accounts/sign-ins`,
    });

    resolve.mockClear();

    for (const passthrough of [
      "../src/reminders/runtime.ts",
      `${repoRoot}/apps/android/src/platform/store.ts`,
      "node:fs",
    ]) {
      expect(
        await mobileResolver.resolveId.call({ resolve }, passthrough, androidImporter, {}),
      ).toBeNull();
    }

    expect(
      await mobileResolver.resolveId.call(
        { resolve },
        "react-native",
        `${repoRoot}/apps/desktop/src/main/index.ts`,
        {},
      ),
    ).toBeNull();
    expect(
      await mobileResolver.resolveId.call(
        { resolve },
        "react-native",
        `${repoRoot}/apps/android/node_modules/expo/build/index.js`,
        {},
      ),
    ).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });
});
