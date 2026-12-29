// Synthetic published releases exercise preparation, without claiming native package acceptance.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { strToU8 } from "fflate";
import { describe, expect, it, onTestFinished } from "vitest";
import { releaseFiles } from "@mrstreamer/contracts/release-files";
import { readConfig, releaseSources } from "../scripts/licences.ts";
import {
  generateSrcinfo,
  preparePackages,
  readTemplates,
  renderRecipes,
  writePreparation,
} from "../scripts/package-updates.ts";

const REPOSITORY = "Mr-Streamer-OSS/MrStreamer";
const SOURCE = "a".repeat(40);
const MERGE = "3f8b06939023f95717de2b216f1c1a8f1736aeec";
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const CLI = resolve("apps/desktop/scripts/package-updates.ts");

async function fixture() {
  const version = "0.0.18";

  const config = await readConfig(resolve("apps/desktop"));
  // Prove enumeration uses the tag's config, rather than this checkout's archive names.
  config.sources[0] = {
    file: "tag-source-{app}.tar.gz",
    git: "https://example.com/source",
    commit: SOURCE,
  };
  const buildScript = await readFile("apps/desktop/scripts/build-ffmpeg.sh");
  const root = await mkdtemp(join(tmpdir(), "package-updates-fixture-"));
  let sources: Awaited<ReturnType<typeof releaseSources>>;

  try {
    await mkdir(join(root, "scripts"));
    await writeFile(join(root, "package.json"), JSON.stringify({ version }));
    await writeFile(join(root, "licences.config.json"), JSON.stringify(config));
    await writeFile(join(root, "scripts/build-ffmpeg.sh"), buildScript);
    sources = await releaseSources(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  const bodies = new Map<string, Uint8Array>(
    [...releaseFiles(version), ...sources.map((source) => source.file)].map((name) => [
      name,
      strToU8(`Synthetic ${name}`),
    ]),
  );

  const assets = [...bodies].map(([name, bytes], index) => ({
    id: index + 1,
    name,
    size: bytes.length,
    digest: `sha256:${sha256(bytes)}` as string | null,
    state: "uploaded",
    browser_download_url: `https://github.com/${REPOSITORY}/releases/download/v${version}/${name}`,
  }));

  const replaceAsset = (name: string, bytes: Uint8Array) => {
    bodies.set(name, bytes);
    const asset = assets.find((asset) => asset.name === name);
    const facts = { size: bytes.length, digest: `sha256:${sha256(bytes)}` };

    if (asset) Object.assign(asset, facts);
    else
      assets.push({
        ...facts,
        id: assets.length + 100,
        name,
        state: "uploaded",
        browser_download_url: `https://github.com/${REPOSITORY}/releases/download/v${version}/${name}`,
      });
  };

  const sums = () =>
    replaceAsset(
      "SHA256SUMS.txt",
      strToU8(
        assets
          .flatMap((asset) =>
            asset.name !== "SHA256SUMS.txt"
              ? [`${sha256(bodies.get(asset.name)!)}  ${asset.name}\n`]
              : [],
          )
          .join(""),
      ),
    );

  sums();

  const release = {
    tag_name: `v${version}`,
    target_commitish: SOURCE,
    draft: false,
    prerelease: false,
    published_at: "2026-10-20T11:59:00Z" as string | null,
    assets,
  };

  const histories = new Map(
    [`${SOURCE}...main`, `${MERGE}...${SOURCE}`].map((name) => [
      name,
      { status: "ahead", behind_by: 0 },
    ]),
  );

  const reads: string[] = [];

  const github = {
    repository: REPOSITORY,
    json: async (path: string) => {
      reads.push(path);

      if (path === `/releases/tags/v${version}`) return release;

      if (path === `/commits/v${version}`) return { sha: SOURCE };

      if (path.startsWith("/compare/")) {
        const history = histories.get(path.slice(9).replace(/\?.*$/, ""));

        if (!history) throw new Error(`Unexpected GET ${path}`);

        return history;
      }

      throw new Error(`Unexpected GET ${path}`);
    },
    bytes: async (path: string) => {
      reads.push(path);

      if (path === `/contents/apps/desktop/licences.config.json?ref=${SOURCE}`)
        return strToU8(JSON.stringify(config));

      if (path === `/contents/apps/desktop/scripts/build-ffmpeg.sh?ref=${SOURCE}`)
        return buildScript;

      if (path === `/contents/LICENSE?ref=${SOURCE}`)
        return strToU8("Synthetic upstream GPL license\n");
      const asset = assets.find((asset) => path === `/releases/assets/${asset.id}`);

      if (asset) return bodies.get(asset.name)!;
      throw new Error(`Unexpected download ${path}`);
    },
  };

  return {
    version,
    github,
    release,
    histories,
    bodies,
    sources,
    reads,
    sums,
    replaceAsset,
    prepare: () => preparePackages(github, version),
  };
}

type World = Awaited<ReturnType<typeof fixture>>;

describe("package preparation", () => {
  it("renders deterministic stable outputs and a final receipt", async () => {
    const world = await fixture();
    const preparation = await world.prepare();
    const templates = await readTemplates();
    const recipes = renderRecipes(preparation, 2, templates);
    const root = await mkdtemp(join(tmpdir(), "package-updates-output-"));

    try {
      const receipt = await writePreparation(join(root, "first"), preparation, recipes, templates);

      await writePreparation(
        join(root, "second"),
        await world.prepare(),
        renderRecipes(preparation, 2, templates),
        templates,
      );
      expect((await readdir(join(root, "first"))).sort()).toEqual([
        "LICENSE",
        "PKGBUILD",
        "mr-streamer.rb",
        "preparation.json",
      ]);

      for (const name of await readdir(join(root, "first")))
        expect(await readFile(join(root, "first", name))).toEqual(
          await readFile(join(root, "second", name)),
        );
      expect(receipt.native).toBeNull();
      expect(receipt.outputs.PKGBUILD).toBe(sha256(recipes.pkgbuild));
      expect(await readFile(join(root, "first/LICENSE"), "utf8")).toBe(templates.license);
      expect(receipt.license.sha256).toBe(sha256("Synthetic upstream GPL license\n"));
      expect(recipes.pkgbuild).toContain(`_upstream_version='${world.version}'`);
      expect(recipes.pkgbuild).toContain(`_source_commit='${SOURCE}'`);
      expect(recipes.pkgbuild).toContain(preparation.assets.deb.sha256);
      expect(recipes.pkgbuild).toContain(preparation.license.sha256);
      expect(recipes.pkgbuild).toContain("${_upstream_version//-/\\~}");
      expect(recipes.pkgbuild).toContain("pkgrel=2");
      expect(recipes.cask).toContain(`version "${world.version}"`);
      expect(recipes.cask).toContain(preparation.assets.dmg.sha256);
      expect(preparation.assets.deb.url).toBe(
        `https://github.com/${REPOSITORY}/releases/download/v${world.version}/Mr-Streamer-${world.version}-linux-amd64.deb`,
      );
      expect(recipes.pkgbuild + recipes.cask).not.toMatch(/@[A-Z_]+@|\{\{/);
      expect(recipes.pkgbuild).toContain("pkgver=0.0.18\n");
      expect(recipes.cask.startsWith('cask "mr-streamer"')).toBe(true);
      expect(preparation).not.toHaveProperty("candidate");
      expect(world.reads.some((path) => path.startsWith("/actions"))).toBe(false);

      // Archive enumeration must not download source archives.
      for (const source of world.sources)
        expect(world.reads).not.toContain(
          `/releases/assets/${world.release.assets.find((asset) => asset.name === source.file)!.id}`,
        );
      const before = await readFile(join(root, "first/preparation.json"));
      await expect(
        writePreparation(join(root, "first"), preparation, recipes, templates),
      ).rejects.toThrow(/EEXIST/);
      expect(await readFile(join(root, "first/preparation.json"))).toEqual(before);
      await mkdir(join(root, "empty"));
      await expect(
        writePreparation(join(root, "empty"), preparation, recipes, templates),
      ).rejects.toThrow(/EEXIST/);
      expect(await readdir(join(root, "empty"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "draft",
      (w: World) => {
        w.release.draft = true;
      },
      /published/,
    ],
    [
      "channel",
      (w: World) => {
        w.release.prerelease = true;
      },
      /published/,
    ],
    [
      "unpublished",
      (w: World) => {
        w.release.published_at = null;
      },
      /published/,
    ],
    [
      "wrong tag",
      (w: World) => {
        w.release.tag_name = "v0.0.19";
      },
      /published/,
    ],
    [
      "moved source",
      (w: World) => {
        w.release.target_commitish = "b".repeat(40);
      },
      /target/,
    ],
    [
      "off main",
      (w: World) => {
        w.histories.get(`${SOURCE}...main`)!.status = "diverged";
      },
      /ancestry/,
    ],
    [
      "before marker",
      (w: World) => {
        w.histories.get(`${MERGE}...${SOURCE}`)!.behind_by = 1;
      },
      /ancestry/,
    ],
    [
      "missing source and checksum",
      (w: World) => {
        const name = w.sources[0]!.file;
        w.release.assets.splice(
          w.release.assets.findIndex((asset) => asset.name === name),
          1,
        );
        w.sums();
      },
      /exactly/,
    ],
    [
      "extra asset and checksum",
      (w: World) => {
        w.replaceAsset("unknown-source.tar.gz", strToU8("extra"));
        w.sums();
      },
      /exactly/,
    ],
    [
      "duplicate asset",
      (w: World) => {
        w.release.assets.push(w.release.assets[0]!);
      },
      /exactly/,
    ],
    [
      "missing digest",
      (w: World) => {
        w.release.assets[0]!.digest = null;
      },
      /no SHA-256/,
    ],
    [
      "checksum file digest",
      (w: World) => {
        w.release.assets.find((asset) => asset.name === "SHA256SUMS.txt")!.digest =
          `sha256:${"0".repeat(64)}`;
      },
      /bytes/,
    ],
    [
      "wrong digest",
      (w: World) => {
        w.release.assets[0]!.digest = `sha256:${"0".repeat(64)}`;
      },
      /checksum/,
    ],
    [
      "wrong bytes",
      (w: World) => {
        const asset = w.release.assets[0]!;
        w.bodies.set(asset.name, new Uint8Array(asset.size).fill(120));
      },
      /bytes/,
    ],
    [
      "wrong size",
      (w: World) => {
        w.release.assets[0]!.size++;
      },
      /bytes/,
    ],
    [
      "pending asset",
      (w: World) => {
        w.release.assets[0]!.state = "new";
      },
      /canonical/,
    ],
    [
      "foreign host",
      (w: World) => {
        w.release.assets[0]!.browser_download_url = "https://example.com/package.dmg";
      },
      /canonical/,
    ],
    [
      "foreign repository",
      (w: World) => {
        w.release.assets[0]!.browser_download_url =
          w.release.assets[0]!.browser_download_url.replace(REPOSITORY, "foreign/MrStreamer");
      },
      /canonical/,
    ],
    [
      "moving URL",
      (w: World) => {
        w.release.assets[0]!.browser_download_url =
          w.release.assets[0]!.browser_download_url.replace(
            `/download/v${w.version}/`,
            "/latest/download/",
          );
      },
      /canonical/,
    ],
    [
      "incompatible tag config",
      (w: World) => {
        w.github.bytes = async () => strToU8("{}");
      },
      /sources|packages/,
    ],
  ] satisfies [string, (w: World) => void, RegExp][])("refuses %s", async (_, spoil, message) => {
    const world = await fixture();
    spoil(world);
    await expect(world.prepare()).rejects.toThrow(message);
  });

  it.each(["missing", "duplicate", "extra", "malformed"] as const)(
    "refuses a %s checksum entry",
    async (kind) => {
      const world = await fixture();

      const lines = new TextDecoder()
        .decode(world.bodies.get("SHA256SUMS.txt"))
        .trimEnd()
        .split("\n");

      if (kind === "missing") lines.pop();

      if (kind === "duplicate") lines.push(lines[0]!);

      if (kind === "extra") lines.push(`${"0".repeat(64)}  unknown.zip`);

      if (kind === "malformed") lines[0] = "not a checksum";
      world.replaceAsset("SHA256SUMS.txt", strToU8(`${lines.join("\n")}\n`));
      await expect(world.prepare()).rejects.toThrow(/SHA256SUMS/);
    },
  );

  it.each([
    ["0.0.17", /Requires 0\.0\.18 or newer/],
    ["0.0.18-nightly.20261020.397", /Requires a stable version/],
    ["v0.0.18", /bare canonical version/],
    ["00.0.18", /bare canonical version/],
    ["latest", /bare canonical version/],
    ["0.0.18 ", /bare canonical version/],
  ] satisfies [string, RegExp][])(
    "refuses invalid version %j before GitHub",
    async (version, message) => {
      const world = await fixture();
      await expect(preparePackages(world.github, version)).rejects.toThrow(message);
      expect(world.reads).toEqual([]);
    },
  );

  it.each(["missing", "duplicate", "unknown"] as const)(
    "refuses %s recipe markers",
    async (kind) => {
      const world = await fixture();
      const preparation = await world.prepare();

      for (const file of ["pkgbuild", "cask"] as const) {
        const templates = await readTemplates();
        const marker = file === "pkgbuild" ? "@PKGVER@" : "{{VERSION}}";

        if (kind === "missing") templates[file] = templates[file].replace(marker, "");

        if (kind === "duplicate") templates[file] += marker;

        if (kind === "unknown") templates[file] += "{{UNKNOWN}}";
        expect(() => renderRecipes(preparation, 1, templates)).toThrow(/marker/);
      }
    },
  );

  it("leaves native preparation visibly incomplete without makepkg", async () => {
    const world = await fixture();
    const preparation = await world.prepare();
    const templates = await readTemplates();
    const root = await mkdtemp(join(tmpdir(), "package-updates-native-"));
    const dir = join(root, "output");

    try {
      const receipt = await writePreparation(
        dir,
        preparation,
        renderRecipes(preparation, 1, templates),
        templates,
      );

      const before = await readFile(join(dir, "preparation.json"));
      await expect(generateSrcinfo(dir, { PATH: root })).rejects.toThrow(
        /Native preparation incomplete/,
      );
      expect(await readFile(join(dir, "preparation.json"))).toEqual(before);
      expect(await readdir(dir)).not.toContain(".SRCINFO");
      await writeFile(join(dir, "PKGBUILD"), "changed");
      await expect(generateSrcinfo(dir, { PATH: root })).rejects.toThrow(/PKGBUILD digest/);
      receipt.arch.pkgver = "0.0.18;touch injected";
      await writeFile(join(dir, "preparation.json"), JSON.stringify(receipt));
      await expect(generateSrcinfo(dir, { PATH: root })).rejects.toThrow(/pkgver/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /** A rendered preparation, and a stand-in makepkg to finish it with: what it prints, and how. */
  async function rendered() {
    const world = await fixture();
    const preparation = await world.prepare();
    const templates = await readTemplates();
    const root = await mkdtemp(join(tmpdir(), "package-updates-receipt-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, "rendered directory");

    const receipt = await writePreparation(
      dir,
      preparation,
      renderRecipes(preparation, 1, templates),
      templates,
    );

    const srcinfo = [
      "pkgbase = mrstreamer-bin",
      `\tpkgver = ${receipt.arch.pkgver}`,
      "\tpkgrel = 1",
      `\tsource = ${receipt.assets.deb.url}`,
      `\tsha256sums = ${receipt.assets.deb.sha256}`,
      "",
    ].join("\n");

    await writeFile(
      join(root, "makepkg"),
      '#!/bin/sh\ncase "$1" in\n--version) printf "%s\\n" "makepkg protocol stand-in" ;;\n--printsrcinfo) printf "%s" "$SRCINFO_PROTOCOL_FIXTURE" ;;\n*) exit 2 ;;\nesac\n',
      { mode: 0o755 },
    );

    return {
      root,
      dir,
      srcinfo,
      env: { ...process.env, PATH: root, SRCINFO_PROTOCOL_FIXTURE: srcinfo },
      completed: {
        ...receipt,
        native: { makepkg: "makepkg protocol stand-in", srcinfo: sha256(srcinfo) },
      },
    };
  }

  // These executable shell stand-ins test the protocol, not native Arch acceptance.
  it.skipIf(process.platform === "win32").each(["write", "replace"] as const)(
    "preserves the receipt after a failed native receipt %s and permits a rerun",
    async (failure) => {
      const { root, dir, srcinfo, env, completed } = await rendered();
      const injector = join(root, "receipt-failure.mjs");
      await writeFile(
        injector,
        `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
const { writeFile, rename } = fs;
if (${JSON.stringify(failure)} === "write") {
  fs.writeFile = async (path, data, options) => {
    if (basename(path) === "preparation.json") {
      await writeFile(path, data.slice(0, 17), options);
      throw new Error("Injected receipt write failure");
    }
    return writeFile(path, data, options);
  };
} else {
  fs.rename = async (source, target) => {
    if (basename(target) === "preparation.json")
      throw new Error("Injected receipt replace failure");
    return rename(source, target);
  };
}
syncBuiltinESMExports();
`,
      );
      // An unrelated temporary-looking entry must survive failed cleanup and the rerun.
      await mkdir(join(dir, ".preparation-unrelated"));
      await writeFile(join(dir, ".preparation-unrelated", "keep"), "unrelated bytes");
      const before = await readFile(join(dir, "preparation.json"));
      const names = [...(await readdir(dir)), ".SRCINFO"].sort();

      const failed = spawnSync(
        process.execPath,
        ["--import", injector, CLI, "srcinfo", "--dir", dir],
        { cwd: root, env, encoding: "utf8" },
      );

      expect(failed.status, failed.stdout + failed.stderr).toBe(1);
      expect(failed.stdout).toContain(`::error::Injected receipt ${failure} failure`);
      expect(await readFile(join(dir, "preparation.json"))).toEqual(before);
      expect(await readFile(join(dir, ".SRCINFO"), "utf8")).toBe(srcinfo);
      expect((await readdir(dir)).sort()).toEqual(names);

      expect(await generateSrcinfo(dir, env)).toEqual(completed.native);
      expect(await readFile(join(dir, "preparation.json"), "utf8")).toBe(
        `${JSON.stringify(completed, null, 2)}\n`,
      );
      expect((await readdir(dir)).sort()).toEqual(names);
      expect(await readFile(join(dir, ".preparation-unrelated", "keep"), "utf8")).toBe(
        "unrelated bytes",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "the CLI runs again over a finished receipt, keeps it and says what it wrote",
    async () => {
      const { root, dir, env, completed } = await rendered();
      await mkdir(join(dir, ".preparation-unrelated"));
      await writeFile(join(dir, ".preparation-unrelated", "keep"), "unrelated bytes");
      expect(await generateSrcinfo(dir, env)).toEqual(completed.native);
      const names = (await readdir(dir)).sort();

      const result = spawnSync(process.execPath, [CLI, "srcinfo", "--dir", dir], {
        cwd: root,
        env,
        encoding: "utf8",
      });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(
        `.SRCINFO ${completed.native.srcinfo} from ${completed.native.makepkg}.`,
      );
      expect(await readFile(join(dir, "preparation.json"), "utf8")).toBe(
        `${JSON.stringify(completed, null, 2)}\n`,
      );
      expect((await readdir(dir)).sort()).toEqual(names);
      expect(await readFile(join(dir, ".preparation-unrelated", "keep"), "utf8")).toBe(
        "unrelated bytes",
      );
    },
  );

  // Node starts for CLI validation and a template import, slow with the CPU the parallel suite
  // leaves them, so those that share nothing run side by side.
  it("rejects malformed CLI inputs and existing outputs before authentication or network, from any working directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "package-updates-cli-"));

    try {
      const cases = [
        [],
        ["render", "--version", "0.0.18"],
        ["render", "--out", "out"],
        ...["0", "-1", "1.5", "x", "9007199254740992"].map((value) => [
          "render",
          "--version",
          "0.0.18",
          "--out",
          "out",
          "--pkgrel",
          value,
        ]),
        ["render", "--version", "v0.0.18", "--out", "out"],
        ["render", "--version", "0.0.18-nightly.20261020.397", "--out", "out"],
        ["srcinfo", "--dir", "out", "--pkgrel", "1"],
      ];

      /** Runs Node to its end with nothing but `root` to find commands in, and `extra`. */
      const node = async (args: readonly string[], extra: NodeJS.ProcessEnv = {}) => {
        const child = spawn(process.execPath, args, { cwd: root, env: { PATH: root, ...extra } });
        let [stdout, stderr] = ["", ""];
        child.stdout.setEncoding("utf8").on("data", (text: string) => (stdout += text));
        child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
        const [status] = (await once(child, "close")) as [number | null];

        return { status, stdout, stderr };
      };

      for (const result of await Promise.all(cases.map((args) => node([CLI, ...args])))) {
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stdout).toContain("::error::");
        expect(result.stdout + result.stderr).not.toMatch(/spawnSync gh|ENOENT|GitHub/);
      }

      expect(await readdir(root)).toEqual([]);

      // The module's real templates still resolve when imported from another cwd.
      const text = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const {readTemplates} = await import(${JSON.stringify(pathToFileURL(CLI).href)}); console.log((await readTemplates()).cask);`,
        ],
        { cwd: root, encoding: "utf8" },
      );

      expect(text).toContain('cask "mr-streamer"');
      const blockNetwork = join(root, "block-network.mjs");
      await writeFile(
        blockNetwork,
        'globalThis.fetch = () => { throw new Error("Network blocked by CLI test"); };\n',
      );

      await Promise.all(
        [false, true].map(async (populated) => {
          const dir = join(root, populated ? "populated" : "empty");
          await mkdir(dir);

          if (populated) await writeFile(join(dir, "PKGBUILD"), "Existing recipe\n");
          const render = ["render", "--version", "0.0.18", "--out", dir];

          const results = await Promise.all(
            [{}, { GH_TOKEN: "blocked-network-test" }].map((token) =>
              node(["--import", blockNetwork, CLI, ...render], token),
            ),
          );

          for (const result of results) {
            expect(result.status, result.stdout + result.stderr).toBe(1);
            expect(result.stdout).toMatch(/::error::Refused: Output directory already exists/);
            expect(result.stdout + result.stderr).not.toMatch(
              /spawnSync gh|ENOENT|GitHub|Network blocked/,
            );
          }

          expect(await readdir(dir)).toEqual(populated ? ["PKGBUILD"] : []);

          if (populated)
            expect(await readFile(join(dir, "PKGBUILD"), "utf8")).toBe("Existing recipe\n");
        }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
