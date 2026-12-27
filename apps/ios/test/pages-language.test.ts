import { createRoot, document, type Root } from "./dom.ts";
import { setLanguage } from "@mrstreamer/core/i18n";
import type { Locale } from "@mrstreamer/contracts/language";
import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";

/** The top bar options these screens set. */
type ScreenOptions = {
  title?: string;
  unstable_headerRightItems?: () => { label: string; onPress?: () => void }[];
};

// Settings' own pages in the interface language: Diagnostics' title, Share and note follow it while
// the text it shares stays as written, and a licence's labels follow it while its names, versions
// and paths stay as the build gives them. A new language redraws the open page where it stands.
// The real screens render with React DOM on a happy-dom window over React Native stand-ins.

const scenario = vi.hoisted(() => ({
  /** The options a screen set on its top bar, newest last. */
  options: [] as ScreenOptions[],
  params: { id: "fflate@0.8.2" } as Record<string, string | undefined>,
}));

vi.mock("expo-file-system", () => import("./native-files.ts"));

vi.mock("react-native", async () => (await import("./react-native.ts")).reactNative);

vi.mock("expo-symbols", () => ({ SymbolView: () => null }));

vi.mock("expo-router", () => {
  const navigation = {
    setOptions: (options: ScreenOptions) => scenario.options.push(options),
  };

  return {
    useLocalSearchParams: () => scenario.params,
    useNavigation: () => navigation,
  };
});

vi.mock("../src/guides-screen.tsx", () => ({
  GuideMapScreen: () => null,
  GuideMapEditor: () => null,
}));

vi.mock("../src/open-link.ts", () => ({ openLink: () => undefined }));

const REPORT = "Mr. Streamer 0.2.0 (12)\nProviders: 1";

vi.mock("../src/diagnostics.ts", () => ({ diagnosticsText: () => REPORT }));

vi.mock("../src/licences.ts", () => ({
  licenceOf: () => ({
    id: "fflate@0.8.2",
    name: "fflate",
    licence: "MIT",
    source: "https://registry.npmjs.org/fflate/-/fflate-0.8.2.tgz",
    facts: [
      { label: "Version", value: "0.8.2" },
      { label: "In the app", value: "JavaScript" },
      { label: "Changed by", value: "apps/ios/patches/fflate.patch" },
    ],
    notices: [],
  }),
  noticeText: () => "",
}));

const { default: Diagnostics } = await import("../src/app/(tabs)/(home)/diagnostics.tsx");
const { default: GuideMap } = await import("../src/app/(tabs)/(home)/guide-map.tsx");
const { default: FilmsGuideMap } = await import("../src/app/(tabs)/films/guide-map.tsx");
const { default: LiveGuideMap } = await import("../src/app/(tabs)/live/guide-map.tsx");
const { default: SeriesGuideMap } = await import("../src/app/(tabs)/series/guide-map.tsx");
const { default: Licence } = await import("../src/app/(tabs)/(home)/licence.tsx");

let container: ReturnType<typeof document.createElement>;
let root: Root | null = null;

function open(node: React.ReactNode) {
  container = document.createElement("div");
  root = createRoot(container);
  React.act(() => root!.render(node));
}

const speak = (locale: Locale) => React.act(() => setLanguage({ locale, formats: locale }));
const latest = () => scenario.options.at(-1)!;

const share = () => {
  const items = latest()["unstable_headerRightItems"] as () => { label: string }[];

  return items()[0]!.label;
};

afterEach(() => {
  if (root) React.act(() => root!.unmount());
  root = null;
  scenario.options.length = 0;
  scenario.params = { id: "fflate@0.8.2" };
  setLanguage({ locale: "en-US", formats: "en-US" });
});

it("words Diagnostics in the language and shares its text as written", () => {
  speak("de-DE");
  open(React.createElement(Diagnostics));
  expect(latest()["title"]).toBe("Diagnose");
  expect(share()).toBe("Teilen");
  expect(container.textContent).toContain("Wird genau so geteilt wie unten.");
  expect(container.textContent).toContain(REPORT);

  speak("fr-FR");
  expect(latest()["title"]).toBe("Diagnostic");
  expect(share()).toBe("Partager");
  expect(container.textContent).toContain("Partagé exactement comme ci-dessous.");
  expect(container.textContent).toContain(REPORT);
});

it("labels a licence in the language and keeps its names, versions and paths", () => {
  speak("es-ES");
  open(React.createElement(Licence));

  const facts = () =>
    [...container.querySelectorAll("[aria-label]")].map((each) => each.getAttribute("aria-label"));

  expect(facts()).toEqual([
    "Licencia, MIT",
    "Versión, 0.8.2",
    "En la app, JavaScript",
    "Modificado por, apps/ios/patches/fflate.patch",
    "Código fuente",
  ]);

  speak("nl-NL");
  expect(facts()).toEqual([
    "Licentie, MIT",
    "Versie, 0.8.2",
    "In de app, JavaScript",
    "Aangepast door, apps/ios/patches/fflate.patch",
    "Broncode",
  ]);
});

it("titles Map channels in the interface language and updates when the language changes", () => {
  expect([FilmsGuideMap, LiveGuideMap, SeriesGuideMap]).toEqual([GuideMap, GuideMap, GuideMap]);
  scenario.params = {};
  speak("nl-NL");
  open(React.createElement(GuideMap));
  expect(latest()["title"]).toBe("Zenders toewijzen");

  speak("fr-FR");
  expect(latest()["title"]).toBe("Attribuer les chaînes");

  speak("de-DE");
  expect(latest()["title"]).toBe("Sender zuordnen");

  speak("es-ES");
  expect(latest()["title"]).toBe("Asignar canales");

  speak("en-US");
  expect(latest()["title"]).toBe("Map channels");

  // One channel's editor clears the bar title for its own large title.
  if (root) React.act(() => root!.unmount());
  root = null;
  scenario.options.length = 0;
  scenario.params = { channel: "a:1" };
  speak("nl-NL");
  open(React.createElement(GuideMap));
  expect(latest()["title"]).toBe("");
});
