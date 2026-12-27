// Lints the GitHub Actions workflows with actionlint, which runs shellcheck on every run: step, at
// pinned versions, so a contributor's machine and CI's Check job report the same things:
//
//   pnpm actionlint [actionlint's own options]
//
// Only archives are shared between worktrees. Check the pinned SHA-256 before every unpack
// into the local node_modules/.cache/actionlint. .github/actionlint.yaml holds
// actionlint's settings. To move to a newer release, change its version and every checksum: the
// actionlint release lists them, and shellcheck's are those of the files it publishes.
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { type } from "arktype";

/** The platforms the tools publish builds for, as Node names them: `${platform}-${arch}`. */
type Host = "linux-x64" | "linux-arm64" | "darwin-x64" | "darwin-arm64" | "win32-x64";

/** One tool's release: where each platform's archive is, its checksum, and the program inside. */
interface Tool {
  readonly name: string;
  readonly version: string;
  /** The official GitHub repository that publishes the release. */
  readonly repository: string;
  readonly files: Readonly<Record<Host, { readonly file: string; readonly sha256: string }>>;
  /** The program's path inside the unpacked archive. */
  readonly program: (host: Host) => string;
}

const ACTIONLINT: Tool = {
  name: "actionlint",
  version: "1.7.12",
  repository: "rhysd/actionlint",
  files: {
    "linux-x64": {
      file: "actionlint_1.7.12_linux_amd64.tar.gz",
      sha256: "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
    },
    "linux-arm64": {
      file: "actionlint_1.7.12_linux_arm64.tar.gz",
      sha256: "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6",
    },
    "darwin-x64": {
      file: "actionlint_1.7.12_darwin_amd64.tar.gz",
      sha256: "5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644",
    },
    "darwin-arm64": {
      file: "actionlint_1.7.12_darwin_arm64.tar.gz",
      sha256: "aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f",
    },
    "win32-x64": {
      file: "actionlint_1.7.12_windows_amd64.zip",
      sha256: "6e7241b51e6817ea6a047693d8e6fed13b31819c9a0dd6c5a726e1592d22f6e9",
    },
  },
  program: (host) => (host === "win32-x64" ? "actionlint.exe" : "actionlint"),
};

const SHELLCHECK: Tool = {
  name: "shellcheck",
  version: "0.11.0",
  repository: "koalaman/shellcheck",
  files: {
    "linux-x64": {
      file: "shellcheck-v0.11.0.linux.x86_64.tar.xz",
      sha256: "8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198",
    },
    "linux-arm64": {
      file: "shellcheck-v0.11.0.linux.aarch64.tar.xz",
      sha256: "12b331c1d2db6b9eb13cfca64306b1b157a86eb69db83023e261eaa7e7c14588",
    },
    "darwin-x64": {
      file: "shellcheck-v0.11.0.darwin.x86_64.tar.xz",
      sha256: "3c89db4edcab7cf1c27bff178882e0f6f27f7afdf54e859fa041fca10febe4c6",
    },
    "darwin-arm64": {
      file: "shellcheck-v0.11.0.darwin.aarch64.tar.xz",
      sha256: "56affdd8de5527894dca6dc3d7e0a99a873b0f004d7aabc30ae407d3f48b0a79",
    },
    "win32-x64": {
      file: "shellcheck-v0.11.0.zip",
      sha256: "8a4e35ab0b331c85d73567b12f2a444df187f483e5079ceffa6bda1faa2e740e",
    },
  },
  program: (host) => (host === "win32-x64" ? "shellcheck.exe" : "shellcheck-v0.11.0/shellcheck"),
};

const CACHE = resolve("node_modules/.cache/actionlint");

const RELEASE = type({
  assets: type({ id: "0 < number.integer <= 9007199254740991", name: "string" }).array(),
});

/** This machine as the tools' releases name it, or a failure naming what they cover. */
function host(): Host {
  const name = `${process.platform}-${process.arch}`;
  const known = Object.keys(ACTIONLINT.files);
  const found = known.find((each): each is Host => each === name);

  if (!found) throw new Error(`actionlint runs here on ${known.join(", ")}, not ${name}.`);

  return found;
}

const extract = promisify(execFile);
const conflict = type({ code: "'EEXIST' | 'ENOTEMPTY' | 'EPERM' | 'EACCES'" });
const missing = type({ code: "'ENOENT'" });
const timeout = type({ name: "'TimeoutError' | 'AbortError'" });

export function sharedCacheDir(platform = process.platform, env = process.env) {
  if (env["MR_STREAMER_ACTIONLINT_CACHE"]) return env["MR_STREAMER_ACTIONLINT_CACHE"];

  const root =
    platform === "win32"
      ? env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local")
      : env["XDG_CACHE_HOME"] ||
        (platform === "darwin" ? join(homedir(), "Library", "Caches") : join(homedir(), ".cache"));

  return join(root, "mrstreamer", "actionlint");
}

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function archiveBytes(url: string, response: Response) {
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}.`);

  return Buffer.from(await response.arrayBuffer());
}

async function download(tool: Tool, on: Host, request: typeof fetch) {
  const { file, sha256 } = tool.files[on];

  const get = (url: string, init?: RequestInit) =>
    request(url, { ...init, signal: AbortSignal.timeout(30_000) });

  const url = `https://github.com/${tool.repository}/releases/download/v${tool.version}/${file}`;
  let archive: Buffer | undefined;

  try {
    const response = await get(url);

    if (response.status === 504) await response.body?.cancel();
    else archive = await archiveBytes(url, response);
  } catch (error) {
    if (!timeout.allows(error)) throw error;
  }

  // The official asset API may still serve the archive when the release download times out.
  if (!archive) {
    const releaseUrl = `https://api.github.com/repos/${tool.repository}/releases/tags/v${tool.version}`;
    const releaseResponse = await get(releaseUrl);

    if (!releaseResponse.ok) {
      throw new Error(`${releaseUrl} answered HTTP ${releaseResponse.status}.`);
    }

    const release = RELEASE(await releaseResponse.json());

    if (release instanceof type.errors)
      throw new Error(`${releaseUrl} has invalid release assets.`);

    const asset = release.assets.find((entry) => entry.name === file);

    if (!asset) throw new Error(`${releaseUrl} has no valid asset named ${file}.`);
    const assetUrl = `https://api.github.com/repos/${tool.repository}/releases/assets/${asset.id}`;
    const response = await get(assetUrl, { headers: { Accept: "application/octet-stream" } });
    archive = await archiveBytes(assetUrl, response);
  }

  const actual = digest(archive);

  if (actual !== sha256) {
    throw new Error(`${file} has SHA-256 ${actual}, not the pinned ${sha256}.`);
  }

  return archive;
}

async function readVerified(path: string, sha256: string) {
  const bytes = await readFile(path).catch(() => undefined);

  return bytes && digest(bytes) === sha256 ? bytes : undefined;
}

async function sweep(dir: string, kind: "file" | "directory") {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);

  for (const entry of entries) {
    if (!entry.name.startsWith(".tmp-")) continue;

    if (kind === "file" ? !entry.isFile() : !entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    const info = await stat(path).catch(() => undefined);

    if (info && info.mtimeMs < cutoff)
      await rm(path, { recursive: kind === "directory" }).catch(() => {});
  }
}

async function archiveFor(tool: Tool, on: Host, sharedDir: string, request: typeof fetch) {
  const { file, sha256 } = tool.files[on];
  const path = join(sharedDir, `${sha256}-${file}`);
  await sweep(sharedDir, "file");
  const cached = await readVerified(path, sha256);

  if (cached) return cached;
  const bytes = await download(tool, on, request);
  const temp = join(sharedDir, `.tmp-${process.pid}-${randomUUID()}`);

  try {
    await mkdir(sharedDir, { recursive: true });
    await writeFile(temp, bytes, { flag: "wx" });
    await rename(temp, path);
  } catch {
    // The verified download is usable even if the shared cache is read-only or another writer won.
  } finally {
    await unlink(temp).catch(() => {});
  }

  return bytes;
}

async function publish(temp: string, folder: string, program: string) {
  const binary = join(folder, program);

  try {
    await rename(temp, folder);

    return;
  } catch (error) {
    if (!conflict.allows(error)) throw error;

    if (existsSync(binary)) return;
  }

  // Move an interrupted install aside so cleanup can't delete a concurrent replacement.
  const partial = `${temp}-partial`;

  try {
    await rename(folder, partial);
  } catch (error) {
    if (conflict.allows(error) && existsSync(binary)) return;

    if (!missing.allows(error)) throw error;
  }

  try {
    await rename(temp, folder);
  } catch (error) {
    if (!conflict.allows(error) || !existsSync(binary)) throw error;
  } finally {
    await rm(partial, { recursive: true, force: true });
  }
}

interface Options {
  cacheDir?: string;
  sharedDir?: string;
  fetch?: typeof globalThis.fetch;
}

export async function installTool(tool: Tool, on: Host, options: Options = {}) {
  const cacheDir = options.cacheDir ?? CACHE;
  const folder = join(cacheDir, `${tool.name}-${tool.version}-${on}`);
  const program = tool.program(on);
  await sweep(cacheDir, "directory");

  if (existsSync(join(folder, program))) return folder;

  const bytes = await archiveFor(
    tool,
    on,
    options.sharedDir ?? sharedCacheDir(),
    options.fetch ?? fetch,
  );

  const { file } = tool.files[on];
  await mkdir(cacheDir, { recursive: true });
  const temp = await mkdtemp(join(cacheDir, ".tmp-"));

  try {
    await writeFile(join(temp, file), bytes);
    // bsdtar on macOS and Windows unpacks ZIP files too.
    await extract("tar", ["-xf", file], { cwd: temp });

    if (!existsSync(join(temp, program))) throw new Error(`${file} is missing ${program}.`);
    await unlink(join(temp, file));

    await publish(temp, folder, program);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }

  return folder;
}

export async function installBoth(on: Host, install = installTool) {
  const [lint, shell] = await Promise.allSettled([
    install(ACTIONLINT, on),
    install(SHELLCHECK, on),
  ]);

  if (lint.status === "rejected") throw lint.reason;

  if (shell.status === "rejected") throw shell.reason;

  return {
    actionlint: join(lint.value, ACTIONLINT.program(on)),
    shellcheck: join(shell.value, SHELLCHECK.program(on)),
  };
}

async function main(): Promise<number> {
  const { actionlint, shellcheck } = await installBoth(host());

  // No step runs Python, and a pyflakes on one machine's PATH alone would make them disagree.
  const { status } = spawnSync(
    actionlint,
    ["-shellcheck", shellcheck, "-pyflakes=", ...process.argv.slice(2)],
    { stdio: "inherit" },
  );

  return status ?? 1;
}

if (import.meta.main) {
  process.exitCode = await main().catch((cause: unknown) => {
    console.error(cause instanceof Error ? cause.message : String(cause));

    return 1;
  });
}
