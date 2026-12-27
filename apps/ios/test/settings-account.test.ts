import "./native-assets.ts";
import { createRoot, document } from "./dom.ts";
import * as React from "react";
import type { Locale } from "@mrstreamer/contracts/language";
import type { AccountStatus } from "@mrstreamer/contracts/subscription";
import { setLanguage } from "@mrstreamer/core/i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Member } from "../src/account.ts";
import { keychain } from "./keychain.ts";

// Settings' provider account line: distinguishes an unknown active stream count from a reported 0,
// localizing "up to N streams" across all 5 interface languages.

Object.assign(globalThis, { __DEV__: false });

const scenario = vi.hoisted(() => ({
  members: [] as Member[],
}));

vi.mock("expo-file-system", () => import("./native-files.ts"));

vi.mock("expo-secure-store", () => keychain(() => new Map()));

vi.mock("react-native", async () => (await import("./react-native.ts")).reactNative);

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.0.0" } } }));

vi.mock("expo-router", () => ({
  router: { push: () => undefined },
  useRootNavigationState: () => ({ index: 0, routes: [{ name: "(tabs)" }] }),
  useNavigation: () => ({ setOptions: () => undefined }),
}));

vi.mock("expo-video", () => ({ isPictureInPictureSupported: () => true }));

vi.mock("expo-symbols", () => ({ SymbolView: () => null }));

vi.mock("../src/downloads-screen.tsx", () => ({ DownloadsLink: () => null }));

vi.mock("../src/download-status.tsx", () => ({ DownloadStatusButton: () => null }));

vi.mock("../src/ui.tsx", () => ({
  colors: { text: "#FFFFFF", dim: "#8E8E93", line: "#38383A" },
  ChannelLogo: () => null,
  TextButton: () => null,
}));

vi.mock("../src/titles.ts", () => ({
  useMetadataStanding: () => ({ kind: "no-key" }),
  useTitleTimings: () => null,
}));

vi.mock("../src/telemetry/index.ts", () => ({
  useStatistics: () => ({ enabled: false, transport: "production" }),
  setStatistics: async () => undefined,
}));

vi.mock("../src/account.ts", () => ({
  useRoster: () => ({ kind: "ready", members: scenario.members }),
  members: () => scenario.members,
  reloadChannels: () => undefined,
  reloadTitles: () => undefined,
}));

const { default: Settings } = await import("../src/app/(tabs)/(home)/settings.tsx");

function xtreamMember(account: AccountStatus): Member {
  return {
    entry: {
      id: "xtream-a",
      kind: "xtream",
      server: "https://tv.example.com",
      username: "viewer",
      name: "Home",
    },
    label: "Home",
    account,
    needsSecret: false,
    live: {
      kind: "ready",
      value: { channels: [], categories: [] } as never,
      from: "provider",
      fetchedAt: 1,
      took: 1,
    },
    titles: { kind: "idle" },
  };
}

let unmount = () => {};

afterEach(() => {
  unmount();
  setLanguage({ locale: "en-US", formats: "en-US" });
  scenario.members = [];
});

async function accountText(account: AccountStatus, locale: Locale = "en-US"): Promise<string> {
  setLanguage({ locale, formats: locale });
  scenario.members = [xtreamMember(account)];
  const container = document.createElement("div");
  const root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Settings)));
  unmount = () => React.act(() => root.unmount());
  const row = container.querySelector('[data-testid="settings-provider-xtream-a"]')!;

  return row.getAttribute("aria-label") ?? "";
}

describe("Settings provider account stream limit line", () => {
  it("shows real 0 active connections as '0 of N streams'", async () => {
    expect(
      await accountText({
        state: "active",
        expiresAt: null,
        maxConnections: 2,
        activeConnections: 0,
      }),
    ).toBe("Home, Active, 0 of 2 streams");
  });

  it("shows 'up to N' without fabricating 0 when activeConnections is null", async () => {
    expect(
      await accountText({
        state: "active",
        expiresAt: null,
        maxConnections: 2,
        activeConnections: null,
      }),
    ).toBe("Home, Active, up to 2 streams");
    unmount();

    expect(
      await accountText({
        state: "active",
        expiresAt: null,
        maxConnections: 1,
        activeConnections: null,
      }),
    ).toBe("Home, Active, up to 1 stream");
  });

  it.each([
    ["en-US", 2, "Home, Active, up to 2 streams"],
    ["nl-NL", 2, "Home, Actief, tot 2 streams"],
    ["fr-FR", 2, "Home, Actif, jusqu’à 2 flux"],
    ["de-DE", 2, "Home, Aktiv, bis zu 2 Streams"],
    ["es-ES", 2, "Home, Activa, hasta 2 emisiones"],
    ["es-ES", 1, "Home, Activa, hasta 1 emisión"],
  ] as const)(
    "localizes unknown active count in %s (%i)",
    async (locale, maxConnections, expected) => {
      expect(
        await accountText(
          { state: "active", expiresAt: null, maxConnections, activeConnections: null },
          locale,
        ),
      ).toBe(expected);
    },
  );
});
