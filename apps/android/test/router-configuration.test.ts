import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { URL } from "node:url";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

const APP_JSON_URL = new URL("../app.json", import.meta.url);
const MANIFEST_URL = new URL("../android/app/src/main/AndroidManifest.xml", import.meta.url);

const MAIN_ACTIVITY_URL = new URL(
  "../android/app/src/main/java/app/mrstreamer/player/MainActivity.kt",
  import.meta.url,
);

type RouterConfigurationPlugin = {
  readonly applyRouterConfigurationMainActivity: (contents: string) => string;
};

describe("Android router configuration across system text-size changes", () => {
  it("lets Android recreate MainActivity on fontScale changes so text both grows and shrinks", () => {
    const window = new Window();

    try {
      const manifest = new window.DOMParser().parseFromString(
        readFileSync(MANIFEST_URL, "utf8"),
        "application/xml",
      );

      const activity = [...manifest.querySelectorAll("activity")].find(
        (entry) => entry.getAttribute("android:name") === ".MainActivity",
      );

      const configChanges = activity?.getAttribute("android:configChanges")?.split("|") ?? [];

      expect(activity).toBeDefined();
      expect(configChanges).not.toContain("fontScale");
    } finally {
      window.happyDOM.abort();
    }
  });

  it("unloads the dying React surface synchronously in MainActivity.onDestroy before super.onDestroy", () => {
    const mainActivity = readFileSync(MAIN_ACTIVITY_URL, "utf8");
    const onDestroyMatch = mainActivity.match(/override\s+fun\s+onDestroy\(\)\s*\{([^}]*)\}/);

    expect(onDestroyMatch).not.toBeNull();
    expect(mainActivity.match(/override\s+fun\s+onDestroy\(\)/g)).toHaveLength(1);

    const body = onDestroyMatch?.[1] ?? "";
    const detachIndex = body.indexOf("app.mrstreamer.player.PlayerPip.detach(this)");
    const unloadIndex = body.indexOf("reactDelegate?.unloadApp()");
    const superIndex = body.indexOf("super.onDestroy()");

    expect(detachIndex).toBeGreaterThanOrEqual(0);
    expect(unloadIndex).toBeGreaterThan(detachIndex);
    expect(superIndex).toBeGreaterThan(unloadIndex);
  });

  it("registers the router-configuration prebuild plugin before player-media (LIFO mod order) and transforms MainActivity idempotently", () => {
    const appJson = JSON.parse(readFileSync(APP_JSON_URL, "utf8")) as {
      expo: { plugins: (string | [string, unknown])[] };
    };

    const pluginNames = appJson.expo.plugins.map((entry) =>
      Array.isArray(entry) ? entry[0] : entry,
    );

    const playerMediaIndex = pluginNames.indexOf("./plugins/player-media.cjs");
    const routerConfigIndex = pluginNames.indexOf("./plugins/router-configuration.cjs");

    // Expo executes withMainActivity mods in LIFO order: player-media runs first to add
    // onDestroy(), then router-configuration runs second to inject unloadApp() inside it.
    expect(routerConfigIndex).toBeGreaterThanOrEqual(0);
    expect(playerMediaIndex).toBeGreaterThan(routerConfigIndex);

    const { applyRouterConfigurationMainActivity } =
      require("../plugins/router-configuration.cjs") as RouterConfigurationPlugin;

    const withPlayerMedia = [
      "class MainActivity : ReactActivity() {",
      "  // player-media lifecycle",
      "  override fun onDestroy() { app.mrstreamer.player.PlayerPip.detach(this); super.onDestroy() }",
      "}",
    ].join("\n");

    const transformed = applyRouterConfigurationMainActivity(withPlayerMedia);
    expect(transformed).toContain(
      "override fun onDestroy() { app.mrstreamer.player.PlayerPip.detach(this); reactDelegate?.unloadApp(); super.onDestroy() }",
    );
    expect(applyRouterConfigurationMainActivity(transformed)).toBe(transformed);

    const multilineOnDestroy = [
      "class MainActivity : ReactActivity() {",
      "  override fun onDestroy() {",
      "    if (isFinishing) { cleanup() }",
      "    super.onDestroy()",
      "  }",
      "}",
    ].join("\n");

    const transformedMultiline = applyRouterConfigurationMainActivity(multilineOnDestroy);
    expect(transformedMultiline).toContain("    reactDelegate?.unloadApp()\n    super.onDestroy()");
    expect(applyRouterConfigurationMainActivity(transformedMultiline)).toBe(transformedMultiline);

    const stockTemplate = [
      "class MainActivity : ReactActivity() {",
      '  override fun getMainComponentName(): String = "main"',
      "}",
    ].join("\n");

    const transformedStock = applyRouterConfigurationMainActivity(stockTemplate);
    expect(transformedStock).toContain("override fun onDestroy()");
    expect(transformedStock).toContain("reactDelegate?.unloadApp()");
    expect(transformedStock.indexOf("reactDelegate?.unloadApp()")).toBeLessThan(
      transformedStock.indexOf("super.onDestroy()"),
    );
    expect(applyRouterConfigurationMainActivity(transformedStock)).toBe(transformedStock);

    const committed = readFileSync(MAIN_ACTIVITY_URL, "utf8");
    expect(applyRouterConfigurationMainActivity(committed)).toBe(committed);

    const malformed = [
      "class MainActivity : ReactActivity() {",
      "  override fun onDestroy() { doSomething() }",
      "}",
    ].join("\n");

    expect(() => applyRouterConfigurationMainActivity(malformed)).toThrow(/super\.onDestroy/);
  });
});
