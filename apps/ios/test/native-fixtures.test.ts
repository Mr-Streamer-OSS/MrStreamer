import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Agent, request, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { xtreamProvider } from "@mrstreamer/core/xtream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { peak } from "../scripts/native-fixtures/media.ts";

// The simulator fixture (scripts/fixture-server.ts) as native verification journeys reach it: its
// panel through core's Xtream adapter, its media through ffprobe, and its control port, run as a
// command in a session directory of its own.

const login = { username: "fixture", password: "fixture-pass" };
const root = join(import.meta.dirname, "../../..");
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** Every byte of `url` that arrives, and whether the answer broke off before its end. */
function download(url: string, headers: Record<string, string> = {}, agent?: Agent) {
  return new Promise<{
    status: number;
    headers: IncomingHttpHeaders;
    body: Buffer;
    broke: boolean;
  }>((resolve, reject) => {
    request(url, { headers, agent }, (response) => {
      const chunks: Buffer[] = [];
      let broke = false;
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("aborted", () => (broke = true));
      response.on("error", () => (broke = true));
      response.on("close", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
          broke: broke || !response.complete,
        }),
      );
    })
      .on("error", reject)
      .end();
  });
}

describe("the native verification fixture", () => {
  let server: ChildProcess;
  let out: string;
  let panel: string;
  let control: string;

  const provider = () =>
    xtreamProvider({ server: panel, ...login }, { userAgent: "fixture", live: "hls" });

  beforeAll(async () => {
    mkdirSync(join(root, ".local"), { recursive: true });
    out = mkdtempSync(join(root, ".local/native-fixture-"));

    // The default fixture, whatever FIXTURE_ settings the shell running the tests has, but for
    // the media cache CI gives, which serves the same media without encoding it again.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith("FIXTURE_") || name === "FIXTURE_MEDIA_CACHE",
      ),
    );

    server = spawn(process.execPath, [join(root, "apps/ios/scripts/fixture-server.ts"), "0", "0"], {
      // Filtering drops the NODE_ENV type the app's ProcessEnv requires, though not its value.
      env: { ...env, NODE_ENV: process.env.NODE_ENV, FIXTURE_OUT: out, FIXTURE_TITLES: "30" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    // Reads the addresses the server holds from its readiness line, and keeps draining its output.
    const lines = createInterface({ input: server.stdout! });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.once("exit", (code, signal) =>
        reject(new Error(`fixture server exited with ${code ?? signal}`)),
      );
      lines.on("line", (line) => {
        const addresses =
          /^fixture panel (http:\/\/127\.0\.0\.1:\d+) .*; control (http:\/\/127\.0\.0\.1:\d+)$/.exec(
            line,
          );

        if (!addresses) return;
        panel = addresses[1]!;
        control = addresses[2]!;
        resolve();
      });
    });
  }, 300_000);
  // Vitest runs this after a failed beforeAll too, so a fixture that never got ready is stopped.
  afterAll(async () => {
    if (server?.pid && server.exitCode === null && server.signalCode === null) {
      const exited = new Promise((resolve) => server.once("exit", resolve));
      server.kill();
      await exited;
    }

    if (out) rmSync(out, { recursive: true, force: true });
  });

  it("serves silence in the tracks and codecs its media has, and TEST clips already silent as they are", async () => {
    const { channels } = await provider().liveCatalogue();
    const { movies } = await provider().onDemandCatalogue();

    const titleUrl = async (name: string) => {
      const movie = movies.find((each) => each.name === name);

      if (!movie?.container) throw new Error(`no movie ${name}`);

      return (await provider().titleFile("movie", movie.id, movie.container)).url;
    };

    const ac3 = channels.find((channel) => channel.name === "TEST | H.264 + AC-3");
    const ordinary = movies.find((movie) => !movie.name.startsWith("TEST"));
    const tracks = await titleUrl("TEST | Two sound tracks and subtitles (MULTI)");

    for (const url of [
      `${panel}/hls/2014/0.ts`,
      `${panel}/hls/1000/past/0.ts`,
      `${panel}/hls/7999/sound-en/0.ts`,
      `${panel}/hls/${ac3?.id}/0.ts`,
      await titleUrl(ordinary?.name ?? ""),
      tracks,
    ]) {
      expect(peak(url), url).toBeLessThanOrEqual(-60);
    }

    /** What a player chooses between in `file`: each stream's kind, codec, language and flags. */
    const streams = (file: string) =>
      execFileSync(
        "ffprobe",
        [
          ...["-v", "error", "-of", "compact", "-show_entries"],
          "stream=codec_type,codec_name,profile,sample_rate,channels:stream_tags=language:stream_disposition=default,forced",
          file,
        ],
        { encoding: "utf8" },
      );

    const fixtures = join(root, "apps/desktop/test/fixtures");
    expect(streams(tracks)).toBe(streams(join(fixtures, "title-h264-eac3-subs.mkv")));
    expect(streams(`${panel}/hls/${ac3?.id}/0.ts`)).toMatch(/codec_name=ac3\|.*codec_type=audio/);
    // A clip whose index is the test, with no sound to hear, goes byte for byte.
    const gap = await download(await titleUrl("TEST | Index with a gap (MULTI)"));
    expect(sha256(gap.body)).toBe(
      sha256(readFileSync(join(fixtures, "title-long-subs-uncued.mkv"))),
    );
  }, 90_000);

  it("declares the source, commands and hashes of every piece of media it serves", async () => {
    const declared = (await (await fetch(`${control}/provenance`)).json()) as {
      source: { commit: string | null };
      artifacts: {
        inputs: ({ lavfi: string } | { file: string; sha256: string })[];
        command: string[] | string;
        files: { sha256: string }[];
      }[];
    };

    expect(declared.source.commit).toBe(
      execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    );
    expect(JSON.parse(readFileSync(join(out, "provenance.json"), "utf8"))).toEqual(declared);

    for (const { inputs } of declared.artifacts) {
      for (const input of inputs) {
        if ("file" in input) {
          expect(input.file).toMatch(/^apps\/desktop\/test\/fixtures\//);
          expect(sha256(readFileSync(join(root, input.file)))).toBe(input.sha256);
        }
      }
    }

    const hashes = new Set(
      declared.artifacts.flatMap(({ files }) => files.map((file) => file.sha256)),
    );

    // A TEST movie's clip, which the server sends as a copy whose sound is silent.
    const { movies } = await provider().onDemandCatalogue();
    const clip = movies.find((each) => each.name === "TEST | Index at the end (NL)");

    if (!clip?.container) throw new Error("no TEST movie");
    const { url } = await provider().titleFile("movie", clip.id, clip.container);

    for (const path of [
      "/hls/7999/subtitles-nl/0.vtt",
      "/hls/7999/sound-nl/0.ts",
      "/hls/1000/past/0.ts",
      "/hls/2014/0.ts",
      url.slice(panel.length),
    ]) {
      expect([...hashes]).toContain(
        sha256(Buffer.from(await (await fetch(`${panel}${path}`)).arrayBuffer())),
      );
    }
  });
});
