// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expandPartials, renderPage, writeFaqSchema, writePackages } from "../scripts/pages.ts";
import { PACKAGE_ROUTES } from "../src/packages.ts";
import { LATEST, installers, writeDownloads, type Downloads } from "../src/downloads.ts";
import type { System } from "../src/system.ts";

// The home and download pages as a visitor gets them: the HTML under styles.css, with <html>
// marked as the script in the head marks it. What shows is what the stylesheet leaves on display.

const root = join(import.meta.dirname, "..");

const home = expandPartials(
  writeFaqSchema(writePackages(readFileSync(join(root, "index.html"), "utf8"))),
);

const css = readFileSync(join(root, "src/styles.css"), "utf8");

const STORE = "https://apps.microsoft.com/detail/9N45GG76ZP4T?referrer=appbadge";

const HOMEBREW = "https://github.com/Mr-Streamer-OSS/homebrew-tap";

const SNAP = "https://snapcraft.io/mr-streamer";
const AUR = "https://aur.archlinux.org/packages/mrstreamer-bin";
const RELEASES = "https://github.com/Mr-Streamer-OSS/MrStreamer/releases";
const FILES = `${RELEASES}/download`;
const RELEASED: Downloads = { version: "0.0.7", installers };

/**
 * Opens a page for a visitor on `system`, undefined for one whose system the script couldn't
 * name. The build wrote `downloads` into it, or nothing when it found no release.
 */
function open(html: string, system?: System, downloads?: Downloads): void {
  const page = downloads ? writeDownloads(html, downloads) : html;
  document.documentElement.innerHTML = page.replace(
    /<link rel="stylesheet"[^>]*>/,
    `<style>${css}</style>`,
  );

  if (system) document.documentElement.dataset["os"] = system;
  else document.documentElement.removeAttribute("data-os");
}

const openDownload = (system?: System, downloads?: Downloads) =>
  open(renderPage("download/index.html", downloads ?? null, null), system, downloads);

const displayed = (node: Node): boolean =>
  !(node instanceof HTMLElement) || getComputedStyle(node).display !== "none";

/** Whether an element and everything around it show. */
const visible = (element: Element | null): boolean =>
  !element || (displayed(element) && visible(element.parentElement));

/** The elements matching `selector` that show. */
const shown = (selector: string, within: ParentNode = document): HTMLElement[] =>
  [...within.querySelectorAll<HTMLElement>(selector)].filter(visible);

/** What a node says, without the parts of it that don't show, however deep. */
const text = (node: Node): string =>
  !displayed(node)
    ? ""
    : node.nodeType === Node.TEXT_NODE
      ? (node.textContent ?? "")
      : [...node.childNodes].map(text).join("");

const said = (element: Element): string => text(element).replace(/\s+/g, " ").trim();

/** The links that show under `selector`, as [words, address]. */
const links = (selector: string) =>
  shown(selector).map((link) => [
    said(link) || link.querySelector("img")?.alt,
    link.getAttribute("href"),
  ]);

describe("the home page", () => {
  it("sends a visitor to the download page, and holds no installer", () => {
    open(home, undefined, RELEASED);

    expect(document.querySelectorAll("header")).toHaveLength(1);
    expect(links("header nav a")).toEqual([
      ["Guides", "/docs"],
      ["FAQ", "/faq"],
      ["Discord", "https://discord.gg/sR4tjEw6bQ"],
      ["Download", "/download"],
    ]);
    expect(links(".hero .actions a")).toEqual([
      ["Download", "/download"],
      ["Read the source", "https://github.com/Mr-Streamer-OSS/MrStreamer"],
    ]);
    expect(links("#downloads a")).toEqual([
      ["Homebrew tap", HOMEBREW],
      ["Snap Store", SNAP],
      ["AUR", AUR],
      ["Hear first on Discord", "https://discord.gg/sR4tjEw6bQ"],
      ["Download", "/download"],
    ]);
    expect(
      document.querySelector('[data-installer], [data-release-version], a[href^="https://apps."]'),
    ).toBeNull();
  });

  it("lays out each system with what it needs and how it installs, the formats as words", () => {
    open(home);

    expect(shown("#downloads dl > div").map((lane) => [...lane.children].map(said))).toEqual([
      ["Mac", "macOS 13 or later, Apple silicon", "DMG · Homebrew tap"],
      ["Windows", "Windows 11, 64-bit", "Microsoft Store · Setup .exe"],
      [
        "Linux",
        "64-bit. The AppImage needs FUSE 2.",
        "AppImage · .deb · Snap Store · AUR for Arch",
      ],
      ["iPhone", "Coming to the App Store", "Hear first on Discord"],
    ]);
  });
});

describe("the download page", () => {
  const FILE = (version: string, name: string) =>
    `${FILES}/v${version}/Mr-Streamer-${version}-${name}`;

  /** The visitor's own block: its line and its links. */
  const mine = () =>
    shown(".mine").map((block) => ({
      line: said(block.querySelector(".note") ?? block),
      links: [...block.querySelectorAll(":scope > a")].map((link) => [
        said(link) || link.querySelector("img")?.alt,
        link.getAttribute("href"),
      ]),
    }));

  /** Each section that shows under the opening: its heading and its routes' names. */
  const sections = () =>
    shown(".system, .others").map((section) => [
      said(section.querySelector("h2") ?? section),
      shown(".route", section).map((route) => said(route.querySelector("h3") ?? route)),
    ]);

  /** A route that shows, by its name: what it says, its command and its links. */
  const route = (name: string) => {
    const found = shown(".route").find((each) => said(each.querySelector("h3") ?? each) === name);

    return (
      found && {
        line: said(found.querySelector("p") ?? found),
        command: found.querySelector(".command")?.textContent,
        links: shown("a", found).map((link) => [said(link), link.getAttribute("href")]),
      }
    );
  };

  it("tells a visitor whose system is unknown to open it on a computer, and lists every route", () => {
    openDownload(undefined, RELEASED);
    expect(mine()).toEqual([]);
    expect(said(shown(".opening .answer")[0] ?? document.body)).toContain(
      "Open this page on your computer",
    );
    expect(sections()).toEqual([
      ["Mac", ["DMG", "Homebrew"]],
      ["Windows", ["Microsoft Store", "Setup .exe"]],
      ["Linux", ["AppImage", "Snap Store", ".deb", "AUR"]],
    ]);
    expect(route("Setup .exe")?.line).toContain("if SmartScreen warns, choose More info");
    expect(route("Snap Store")?.command).toBe("sudo snap install mr-streamer");
    expect(route("Homebrew")?.command).toBe("brew install --cask mr-streamer-oss/tap/mr-streamer");
  });

  it("puts the Microsoft Store first on Windows, the setup .exe and its SmartScreen advice next", () => {
    openDownload("windows", RELEASED);
    expect(mine()).toEqual([
      {
        line: "Windows 11, 64-bit. The Store copy is signed and keeps itself updated.",
        links: [["Get it from Microsoft", STORE]],
      },
    ]);
    expect(sections()).toEqual([
      ["Other ways on Windows", ["Setup .exe"]],
      ["Mac and Linux", ["Mac", "Linux"]],
    ]);
    expect(route("Setup .exe")).toEqual({
      line: "Installs for your user without administrator rights. Not signed yet: if SmartScreen warns, choose More info, then Run anyway.",
      command: undefined,
      links: [["Download the .exe", FILE("0.0.7", "win-x64-setup.exe")]],
    });
    expect(shown(".opening .answer")).toEqual([]);
  });

  it("puts the DMG first on a Mac, with Homebrew as its other way", () => {
    openDownload("mac", RELEASED);
    expect(mine()).toEqual([
      {
        line: "macOS 13 or later, Apple silicon. Signed and notarized. Open it and drag Mr. Streamer to Applications.",
        links: [["Download the DMG", FILE("0.0.7", "mac-arm64.dmg")]],
      },
    ]);
    expect(sections()).toEqual([
      ["Other ways on Mac", ["Homebrew"]],
      ["Windows and Linux", ["Windows", "Linux"]],
    ]);
    expect(route("Homebrew")).toEqual({
      line: "The same signed DMG for macOS 13 or later. Update in the app or quit it before a Homebrew replacement.",
      command: "brew install --cask mr-streamer-oss/tap/mr-streamer",
      links: [["Homebrew tap ↗", HOMEBREW]],
    });
    expect(route("Windows")?.line).toContain("if SmartScreen warns, choose More info");
    expect(route("Windows")?.links).toEqual([
      ["Microsoft Store", STORE],
      ["Setup .exe", FILE("0.0.7", "win-x64-setup.exe")],
    ]);
    expect(route("Linux")).toEqual({
      line: "64-bit. The AppImage needs FUSE 2. The .deb is for Ubuntu and Debian. Neither is signed: check the checksum.",
      command: undefined,
      links: [
        ["AppImage", FILE("0.0.7", "linux-x86_64.AppImage")],
        [".deb", FILE("0.0.7", "linux-amd64.deb")],
        ["Snap Store ↗", SNAP],
        ["AUR ↗", AUR],
      ],
    });
  });

  it("puts the AppImage first on Linux, then the Snap Store, .deb and AUR", () => {
    openDownload("linux", RELEASED);
    expect(mine()).toEqual([
      {
        line: "64-bit. Updates in the app. Needs FUSE 2, which is libfuse2t64 on Ubuntu.Not signed: check it against SHA256SUMS.txt.",
        links: [["Download the AppImage", FILE("0.0.7", "linux-x86_64.AppImage")]],
      },
    ]);
    expect(shown(".mine .note a").map((link) => [said(link), link.getAttribute("href")])).toEqual([
      ["SHA256SUMS.txt", `${RELEASES}/tag/v0.0.7#assets`],
    ]);
    expect(sections()).toEqual([
      ["Other ways on Linux", ["Snap Store", ".deb", "AUR"]],
      ["Mac and Windows", ["Mac", "Windows"]],
    ]);
    expect(route("Snap Store")).toEqual({
      line: "Automatic updates. Saved logins use the Secret Portal.",
      command: "sudo snap install mr-streamer",
      links: [["Snap Store ↗", SNAP]],
    });
    expect(route(".deb")?.links).toEqual([["Download .deb", FILE("0.0.7", "linux-amd64.deb")]]);
    expect(route("AUR")).toEqual({
      line: "Arch Linux. Review the recipe and run makepkg as your regular user. Quit the app before updating.",
      command: undefined,
      links: [["mrstreamer-bin ↗", AUR]],
    });
    expect(route("Mac")?.command).toBe("brew install --cask mr-streamer-oss/tap/mr-streamer");
    expect(route("Mac")?.links).toEqual([
      ["Download the DMG", FILE("0.0.7", "mac-arm64.dmg")],
      ["Homebrew tap ↗", HOMEBREW],
    ]);
  });

  it("names no version, and sends the block's link to the Releases page, without a known installer", () => {
    openDownload("mac");
    expect(mine()[0]?.links).toEqual([["Download the DMG", LATEST]]);
    expect(said(document.querySelector("[data-release-version]") ?? document.body)).toBe(
      "Stable release on GitHub.",
    );

    // The release is out, without its AppImage.
    openDownload("linux", { version: "0.0.8", installers: ["dmg", "exe", "deb"] });
    expect(mine()[0]?.links).toEqual([["Download the AppImage", LATEST]]);
    expect(route(".deb")?.links).toEqual([["Download .deb", FILE("0.0.8", "linux-amd64.deb")]]);
  });

  it("lists the Store and every installer and package with every system", () => {
    openDownload(undefined, RELEASED);

    expect(links(".system a")).toEqual([
      ["Download the DMG", FILE("0.0.7", "mac-arm64.dmg")],
      ["Homebrew tap ↗", HOMEBREW],
      ["Microsoft Store ↗", STORE],
      ["Download the .exe", FILE("0.0.7", "win-x64-setup.exe")],
      ["Download the AppImage", FILE("0.0.7", "linux-x86_64.AppImage")],
      ["Snap Store ↗", SNAP],
      ["Download .deb", FILE("0.0.7", "linux-amd64.deb")],
      ["mrstreamer-bin ↗", AUR],
    ]);
    expect(links(".more-links a")).toEqual([
      ["Check a download", "/security#checking-a-download"],
      ["Source code, GPL-3.0", `${RELEASES}/tag/v0.0.7#assets`],
      ["Older versions and Nightly", RELEASES],
      ["How each install updates", "/docs/updates"],
    ]);
    expect(said(document.querySelector("[data-release-version]") ?? document.body)).toBe(
      "Version 0.0.7.",
    );
  });

  it("sends every installer to the Releases page, and says so, when no release is known", () => {
    openDownload();

    expect(links(".system a")).toEqual([
      ["Download the DMG on GitHub Releases", LATEST],
      ["Homebrew tap ↗", HOMEBREW],
      ["Microsoft Store ↗", STORE],
      ["Download the .exe on GitHub Releases", LATEST],
      ["Download the AppImage on GitHub Releases", LATEST],
      ["Snap Store ↗", SNAP],
      ["Download .deb on GitHub Releases", LATEST],
      ["mrstreamer-bin ↗", AUR],
    ]);
  });

  it("links the installers a release has, and the Releases page for the one it lacks", () => {
    openDownload("mac", { version: "0.0.8", installers: ["dmg", "exe", "appImage"] });

    expect(route("Linux")?.links).toEqual([
      ["AppImage", FILE("0.0.8", "linux-x86_64.AppImage")],
      [".deb on GitHub Releases", LATEST],
      ["Snap Store ↗", SNAP],
      ["AUR ↗", AUR],
    ]);
  });

  it("leaves out Other ways on Mac while Homebrew isn't published", () => {
    const template = readFileSync(join(root, "src/download.html"), "utf8");

    const homebrew = {
      ...PACKAGE_ROUTES.homebrew,
      publication: { state: "unpublished", lastVerifiedVersion: null },
    } as const;

    const page = writePackages(template, { ...PACKAGE_ROUTES, homebrew });
    open(`<link rel="stylesheet"><article class="doc download">${page}</article>`, "mac", RELEASED);
    expect(sections()).toEqual([["Windows and Linux", ["Windows", "Linux"]]]);
    expect(mine()).toHaveLength(1);
  });
});
