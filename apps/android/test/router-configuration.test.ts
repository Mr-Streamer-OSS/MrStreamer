import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { URL } from "node:url";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

const APP_JSON_URL = new URL("../app.json", import.meta.url);
const MANIFEST_URL = new URL("../android/app/src/main/AndroidManifest.xml", import.meta.url);
const PLAYER_MEDIA_PLUGIN_URL = new URL("../plugins/player-media.cjs", import.meta.url);

const MAIN_ACTIVITY_URL = new URL(
  "../android/app/src/main/java/app/mrstreamer/player/MainActivity.kt",
  import.meta.url,
);

type RouterConfigurationPlugin = {
  readonly applyRouterConfigurationMainActivity: (contents: string) => string;
};

function extractOnDestroyBody(source: string): string | null {
  const header = /override\s+(?:protected\s+)?fun\s+onDestroy\(\s*\)\s*\{/.exec(source);

  if (!header) return null;

  const openBrace = header.index + header[0].length - 1;
  let depth = 0;

  for (let i = openBrace; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;

      if (depth === 0) return source.slice(openBrace + 1, i);
    }
  }

  return null;
}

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
    const body = extractOnDestroyBody(mainActivity);

    expect(body).not.toBeNull();
    expect(mainActivity.match(/override\s+(?:protected\s+)?fun\s+onDestroy\(\s*\)/g)).toHaveLength(
      1,
    );

    const detachIndex = (body ?? "").indexOf("app.mrstreamer.player.PlayerPip.detach(this)");
    const unloadIndex = (body ?? "").indexOf("reactDelegate?.unloadApp()");
    const superIndex = (body ?? "").indexOf("super.onDestroy()");

    expect(detachIndex).toBeGreaterThanOrEqual(0);
    expect(unloadIndex).toBeGreaterThan(detachIndex);
    expect(superIndex).toBeGreaterThan(unloadIndex);
  });

  it("registers router-configuration before player-media (LIFO mod order) and transforms player-media's onDestroy idempotently", () => {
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

    const playerMediaSource = readFileSync(PLAYER_MEDIA_PLUGIN_URL, "utf8");

    const playerMediaOnDestroy =
      /override\s+(?:protected\s+)?fun\s+onDestroy\(\s*\)\s*\{[^}]*\}/.exec(playerMediaSource)?.[0];

    expect(playerMediaOnDestroy).toBeDefined();

    const { applyRouterConfigurationMainActivity } =
      require("../plugins/router-configuration.cjs") as RouterConfigurationPlugin;

    const generated = applyRouterConfigurationMainActivity(
      `class MainActivity : ReactActivity() {\n  ${playerMediaOnDestroy}\n}\n`,
    );

    const generatedBody = extractOnDestroyBody(generated) ?? "";
    expect(
      generatedBody.indexOf("app.mrstreamer.player.PlayerPip.detach(this)"),
    ).toBeGreaterThanOrEqual(0);
    expect(generatedBody.indexOf("reactDelegate?.unloadApp()")).toBeGreaterThan(
      generatedBody.indexOf("app.mrstreamer.player.PlayerPip.detach(this)"),
    );
    expect(generatedBody.indexOf("super.onDestroy()")).toBeGreaterThan(
      generatedBody.indexOf("reactDelegate?.unloadApp()"),
    );

    const committed = readFileSync(MAIN_ACTIVITY_URL, "utf8");
    expect(applyRouterConfigurationMainActivity(committed)).toBe(committed);
  });
});
