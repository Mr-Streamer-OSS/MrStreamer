// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writePackages } from "../scripts/pages.ts";
import { writeDownloads, installers } from "../src/downloads.ts";
import { PACKAGE_ROUTES, type PackageRoutes, type PackageName } from "../src/packages.ts";

const template = readFileSync(join(import.meta.dirname, "../src/download.html"), "utf8");
const home = readFileSync(join(import.meta.dirname, "../index.html"), "utf8");
const faq = readFileSync(join(import.meta.dirname, "../src/faq.html"), "utf8");

const unpublished: PackageRoutes = {
  homebrew: {
    ...PACKAGE_ROUTES.homebrew,
    publication: { state: "unpublished", lastVerifiedVersion: null },
  },
  aur: {
    ...PACKAGE_ROUTES.aur,
    publication: { state: "unpublished", lastVerifiedVersion: null },
  },
  snap: {
    ...PACKAGE_ROUTES.snap,
    publication: { state: "unpublished", lastVerifiedVersion: null },
  },
};

function open(routes: PackageRoutes = PACKAGE_ROUTES) {
  document.body.innerHTML = writeDownloads(writePackages(template, routes), {
    version: "0.0.19",
    installers,
  });
}

function published(name: PackageName): PackageRoutes {
  return {
    ...unpublished,
    [name]: {
      ...PACKAGE_ROUTES[name],
      publication: {
        state: "published",
        lastVerifiedVersion: "0.0.18",
        receipt: "https://github.com/orgs/Mr-Streamer-OSS/projects/1",
      },
    },
  };
}

describe("independently published download routes", () => {
  it("keeps unpublished package links and commands out of the built page", () => {
    open(unpublished);
    expect(document.querySelector("[data-package], pre")).toBeNull();
    expect(document.body.textContent).not.toContain("brew install");
    expect(document.body.textContent).not.toContain("makepkg");
    expect(document.body.textContent).not.toContain("snap install");
    expect(document.querySelector('[data-installer="dmg"]')?.getAttribute("href")).toContain(
      "v0.0.19/",
    );
    expect(document.querySelector('a[href^="https://apps.microsoft.com/"]')).not.toBeNull();
  });

  it.each(["homebrew", "aur", "snap"] as const)(
    "shows only the checked %s route while direct releases advance",
    (name) => {
      open(published(name));
      const links = [...document.querySelectorAll<HTMLAnchorElement>("[data-package]")];
      const system = name === "homebrew" ? "mac" : "linux";
      const route = `[data-for="${system}"] [data-package="${name}"]`;

      expect(document.querySelector(`.row${route}`)).not.toBeNull();

      if (name === "homebrew") {
        expect(document.querySelector('.mine[data-for="mac"] .command code')?.textContent).toBe(
          PACKAGE_ROUTES.homebrew.install,
        );
      } else {
        expect(document.querySelector(`.mine${route}`)).not.toBeNull();
      }

      if (name === "snap") {
        expect(PACKAGE_ROUTES.snap.url).toBe("https://snapcraft.io/mr-streamer");
        expect(PACKAGE_ROUTES.snap.install).toBe("sudo snap install mr-streamer");
        expect(document.querySelector(".package-route")?.textContent).toContain("Secret Portal");
      }

      expect(links.length).toBeGreaterThan(0);
      expect(links.every((link) => link.dataset["package"] === name)).toBe(true);
      expect(links.every((link) => link.href === PACKAGE_ROUTES[name].url)).toBe(true);
      expect(links[0]?.textContent).toContain(PACKAGE_ROUTES[name].architecture);
      expect(links[0]?.textContent).toContain(PACKAGE_ROUTES[name].platform);
      expect(document.querySelector(".package-route code")?.textContent).toBe(
        PACKAGE_ROUTES[name].install,
      );
      expect(document.querySelector(".package-route")?.textContent).toContain("Package 0.0.18.");
      expect(document.querySelector('[data-installer="dmg"]')?.getAttribute("href")).toContain(
        "v0.0.19/",
      );
    },
  );

  it.each(["README.md", "docs/user/updates.md"])(
    "keeps the Snap listing and install command in %s in sync with the download page",
    (file) => {
      open();
      const offered = document.querySelector('[data-package="snap"]') !== null;
      const guide = readFileSync(join(import.meta.dirname, "../../..", file), "utf8");

      expect(guide.includes(PACKAGE_ROUTES.snap.url)).toBe(offered);
      expect(guide.includes(PACKAGE_ROUTES.snap.install)).toBe(offered);
    },
  );

  it("withdraws a package without removing direct installers or the Store", () => {
    const routes = published("homebrew");
    open({
      ...routes,
      homebrew: {
        ...routes.homebrew,
        publication: {
          state: "withdrawn",
          lastVerifiedVersion: "0.0.18",
          receipt: "https://github.com/orgs/Mr-Streamer-OSS/projects/1",
        },
      },
    });
    expect(document.querySelector("[data-package], pre")).toBeNull();
    expect(document.querySelectorAll("[data-installer]").length).toBeGreaterThan(0);
    expect(document.querySelector('a[href^="https://apps.microsoft.com/"]')).not.toBeNull();
  });

  it("does not publish a nightly package as a stable install route", () => {
    const routes = published("aur");
    open({
      ...routes,
      aur: {
        ...routes.aur,
        publication: {
          state: "published",
          lastVerifiedVersion: "0.0.18-nightly.20261020.1",
          receipt: "https://github.com/orgs/Mr-Streamer-OSS/projects/1",
        },
      },
    });
    expect(document.querySelector("[data-package], pre")).toBeNull();
  });

  /**
   * `html` as the build writes it with `name` in `state` and the other routes unpublished. In every
   * state the page keeps its /download link and shows nothing of the other routes.
   */
  function written(
    html: string,
    name: PackageName,
    state: "published" | "withdrawn" | "unpublished",
  ) {
    const routes = published(name);
    const template = document.createElement("template");
    template.innerHTML = writePackages(html, {
      ...routes,
      [name]: {
        ...routes[name],
        publication:
          state === "unpublished"
            ? { state, lastVerifiedVersion: null }
            : {
                state,
                lastVerifiedVersion: "0.0.18",
                receipt: "https://github.com/orgs/Mr-Streamer-OSS/projects/1",
              },
      },
    });
    expect(template.content.querySelector('a[href="/download"]')).not.toBeNull();
    expect(
      template.content.querySelector(`[data-package]:not([data-package="${name}"])`),
    ).toBeNull();

    return template.content;
  }

  it.each(["homebrew", "aur", "snap"] as const)(
    "keeps the FAQ's %s availability in sync with publication and withdrawal",
    (name) => {
      for (const state of ["published", "withdrawn", "unpublished"] as const) {
        const page = written(faq, name, state);
        const link = page.querySelector<HTMLAnchorElement>("[data-package]");

        if (state === "published") {
          const route = PACKAGE_ROUTES[name];
          expect(link?.href).toBe(route.url);
          expect(link?.parentElement?.textContent).toBe(
            `Also on ${route.name} · ${route.platform}, ${route.architecture}.`,
          );
        } else {
          expect(link).toBeNull();
          expect(page.textContent).not.toContain("Also on");
        }
      }
    },
  );

  it.each([
    ["homebrew", "DMG", "DMG · Homebrew tap"],
    ["snap", "AppImage · .deb", "AppImage · .deb · Snap Store"],
    ["aur", "AppImage · .deb", "AppImage · .deb · AUR for Arch"],
  ] as const)(
    "names the home page's %s route after its formats only while published",
    (name, formats, withRoute) => {
      for (const state of ["published", "withdrawn", "unpublished"] as const) {
        const page = written(home, name, state);

        const lanes = [...page.querySelectorAll("#downloads dd")].map((dd) =>
          dd.textContent?.replace(/\s+/g, " ").trim(),
        );

        expect(lanes).toContain(state === "published" ? withRoute : formats);
        expect(page.querySelector<HTMLAnchorElement>("[data-package]")?.href).toBe(
          state === "published" ? PACKAGE_ROUTES[name].url : undefined,
        );
      }
    },
  );
});
