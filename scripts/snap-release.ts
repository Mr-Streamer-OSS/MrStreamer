// Run only on a trusted publisher runner. The signed Edge installation is tested in a separate
// job without Store credentials. A retry resolves the Store's current revision before any write.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { compareVersions, formatVersion, parseVersion } from "../packages/contracts/src/version.ts";

const app = "mr-streamer";
const stage = process.argv[2];

const {
  VERSION: version = "",
  SOURCE: source,
  SHA256: digest = "",
  REVISION: tested,
} = process.env;

function stable(text: string) {
  const value = parseVersion(text);

  if (!value || value.nightly || formatVersion(value) !== text) {
    throw new Error(`Invalid stable version ${text}`);
  }

  return value;
}

const target = stable(version);

function github(...args: string[]) {
  return execFileSync("gh", args, { encoding: "utf8" }).trim();
}

function checkRelease() {
  const tag = "v" + version;

  if (github("release", "view", "--json", "tagName", "--jq", ".tagName") !== tag) {
    throw new Error(`${tag} is no longer the latest GitHub release.`);
  }

  if (
    stage !== "check" &&
    (!source ||
      github("api", "repos/Mr-Streamer-OSS/MrStreamer/commits/" + tag, "--jq", ".sha") !== source)
  ) {
    throw new Error(`${tag} does not match the tested source.`);
  }
}

// Snapcraft 9 marks current channels with an asterisk. Historical releases remain in this table.
function revisions(allowClosedEdge = false) {
  const text = execFileSync("snapcraft", ["revisions", app, "--arch", "amd64"], {
    encoding: "utf8",
  });

  const [header, ...lines] = text.trim().split("\n");

  if (header?.trim().split(/\s+/).join(" ") !== "Rev. Uploaded Arches Version Channels") {
    throw new Error("Missing Snap revision history.");
  }

  const rows = lines.map((line) => {
    const [revision, , arch, number, channels, extra] = line.trim().split(/\s+/);

    if (
      !revision ||
      !/^[1-9]\d*$/.test(revision) ||
      arch !== "amd64" ||
      !number ||
      !channels ||
      extra
    ) {
      throw new Error("Unexpected Snap revision data.");
    }

    return { revision, version: number, channels: channels.split(",") };
  });

  function current(channel: string) {
    const matches = rows.filter((row) => row.channels.includes("latest/" + channel + "*"));
    const [row] = matches;

    if (allowClosedEdge && channel === "edge" && !row) return undefined;

    if (!row || matches.length !== 1)
      throw new Error("Expected one current revision on " + channel);

    if (compareVersions(stable(row.version), target) > 0)
      throw new Error("A newer Snap is already on " + channel);

    return row;
  }

  const released = current("stable");

  if (!released) throw new Error("Missing Stable revision.");

  return {
    edge: current("edge"),
    stable: released,
    exists: rows.some((row) => row.version === version),
  };
}

// An accepted change can take a moment to appear. Repeat only the read, never the write.
async function release(channel: "edge" | "stable", ...args: string[]) {
  checkRelease();
  execFileSync("snapcraft", args, { stdio: "inherit" });
  let state = revisions();

  for (const ms of [500, 1000]) {
    if (state[channel]?.version === version) break;
    await delay(ms);
    state = revisions();
  }

  return state;
}

if (!process.env["SNAPCRAFT_STORE_CREDENTIALS"]) throw new Error("Missing Snap Store credentials.");

if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Missing Snap checksum.");

checkRelease();

let state = revisions(stage === "edge");

if (stage === "edge") {
  const file = app + "_" + version + "_amd64.snap";

  if (createHash("sha256").update(readFileSync(file)).digest("hex") !== digest) {
    throw new Error("Snap checksum mismatch before upload.");
  }

  if (!state.exists) {
    state = await release("edge", "upload", "--release=edge", file);
  } else {
    console.log(
      "This version already exists. Verify its installed bytes against the original artifact. Rerun failed jobs only.",
    );
  }
} else if (stage !== "check" && stage !== "stable") {
  throw new Error("Expected edge, stable or check.");
}

const { edge } = state;

if (edge?.version !== version)
  throw new Error(`Check Edge before retrying. ${version} may already be uploaded.`);

if (state.stable.version === version && state.stable.revision !== edge.revision) {
  throw new Error("A different revision is already Stable for this version.");
}

if (stage === "stable") {
  if (edge.revision !== tested) throw new Error("Edge changed after installation.");

  if (state.stable.revision !== tested) {
    state = await release("stable", "release", app, tested, "stable");
  }
}

if (stage === "check") {
  // Check capabilities without printing account details or writing a release.
  const identity = execFileSync("snapcraft", ["whoami"], { encoding: "utf8" });
  const permissions = /^permissions: *(.+)$/m.exec(identity)?.[1]?.trim();
  const channels = /^channels: *(.+)$/m.exec(identity)?.[1]?.trim();

  for (const grant of ["package_push", "package_release"]) {
    if (permissions !== "no restrictions" && !permissions?.split(/,\s*/).includes(grant)) {
      throw new Error("Missing Snapcraft permission " + grant);
    }
  }

  const allowed = channels?.split(/,\s*/).map((name) => name.replace(/^latest\//, ""));

  for (const channel of ["edge", "stable"]) {
    if (channels !== "no restrictions" && !allowed?.includes(channel)) {
      throw new Error("Missing Snapcraft channel " + channel);
    }
  }
}

if (stage !== "edge" && state.stable.revision !== edge.revision) {
  throw new Error("Stable does not match Edge. Inspect the Store before retrying.");
}

const receipt = `mr-streamer ${version}, revision ${edge.revision}, expected SHA-256 ${digest}`;

console.log(receipt);

const output = process.env["GITHUB_OUTPUT"];

if (output) appendFileSync(output, `revision=${edge.revision}\n`);

const summary = process.env["GITHUB_STEP_SUMMARY"];

if (summary) appendFileSync(summary, `Snap Store (${stage}) · ${receipt}\n`);
