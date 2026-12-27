import { describe, expect, it } from "vitest";
import { setLanguage } from "@mrstreamer/core/i18n";
import { catalogue, fullCatalogue } from "../language/catalogue.ts";
import { resolveAndroidLanguage } from "../language/resolve.ts";

describe("Android language", () => {
  it("restricts system and saved languages to Android's two locales", () => {
    expect(resolveAndroidLanguage("system", ["de-DE", "nl-BE"]).locale).toBe("nl-NL");
    expect(resolveAndroidLanguage("system", ["fr-FR"]).locale).toBe("en-US");
    expect(resolveAndroidLanguage("fr-FR", ["nl-NL"]).locale).toBe("en-US");
  });
  it("renders a feature's complete Dutch catalogue and placeholders", () => {
    const t = catalogue({ "Hi {name}": "Hi {name}" }, { "nl-NL": { "Hi {name}": "Hoi {name}" } });
    setLanguage({ locale: "nl-NL", formats: "nl-BE" });

    try {
      expect(t("Hi {name}", { name: "Wout" })).toBe("Hoi Wout");
    } finally {
      setLanguage({ locale: "en-US", formats: "en-US" });
    }

    // @ts-expect-error A missing Dutch key must fail compilation.
    catalogue({ Hello: "Hello" }, { "nl-NL": {} });
  });
  it("shows an area's own text, then the phones' shared text, then core's", () => {
    const t = catalogue({ "Try again": "Once more" }, { "nl-NL": { "Try again": "Nog eens" } });
    const plain = catalogue({}, { "nl-NL": {} });
    setLanguage({ locale: "nl-NL", formats: "nl-NL" });

    try {
      expect(t("Try again")).toBe("Nog eens");
      expect(plain("Schedule")).toBe("Zendschema");
      expect(plain("Try again")).toBe("Opnieuw proberen");
      expect(plain("Look again")).toBe("Opnieuw zoeken");
      expect(plain("Playing {title}", { title: "Dune" })).toBe("Speelt Dune");
    } finally {
      setLanguage({ locale: "en-US", formats: "en-US" });
    }
  });
  it("shows shared and core text in English where the area lacks the active language", () => {
    const own = { Mine: "Mine" };
    const android = catalogue(own, { "nl-NL": own });
    const ios = fullCatalogue(own, { "nl-NL": own, "fr-FR": own, "de-DE": own, "es-ES": own });
    setLanguage({ locale: "fr-FR", formats: "fr-FR" });

    try {
      expect([android("Look again"), android("Try again")]).toEqual(["Look again", "Try again"]);
      expect([ios("Look again"), ios("Try again")]).toEqual(["Chercher à nouveau", "Réessayer"]);
    } finally {
      setLanguage({ locale: "en-US", formats: "en-US" });
    }

    // @ts-expect-error A language missing for iOS must fail compilation.
    fullCatalogue({ Hello: "Hello" }, { "nl-NL": { Hello: "Hallo" } });
  });
});
