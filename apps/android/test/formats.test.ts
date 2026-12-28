import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { startFormats } from "./formats-server.ts";

/** How long a server that isn't told otherwise keeps an idle connection here. Node's own is 6 s. */
const IDLE_MS = 3000;

vi.mock("node:http", async (original) => {
  const http = await original<typeof import("node:http")>();

  return {
    ...http,
    createServer: (...args: Parameters<typeof http.createServer>) =>
      Object.assign(http.createServer(...args), {
        keepAliveTimeout: IDLE_MS,
        keepAliveTimeoutBuffer: 0,
      }),
  };
});

let fixture: Awaited<ReturnType<typeof startFormats>>;
let out: string;

beforeAll(async () => {
  mkdirSync(resolve(".local/699"), { recursive: true });
  out = mkdtempSync(resolve(".local/699/http-"));
  fixture = await startFormats({ out });
}, 120000);

afterAll(async () => {
  await fixture?.close();

  if (out) rmSync(out, { recursive: true, force: true });
});

const state = async () => await (await fetch(`${fixture.control}/state`)).json();
const conditions = (query: string) => fetch(`${fixture.control}/link?${query}`, { method: "POST" });

test("network source continues beyond old exhaustion, stalls and resumes with correlated redacted events", async () => {
  const abort = new AbortController();
  await conditions("startupMs=300&kbps=512&stalled=false");
  const started = performance.now();

  try {
    const response = await fetch(`${fixture.url}/live/fixture/fixture-pass/7998.ts`, {
      signal: abort.signal,
    });

    expect(response.status).toBe(200);
    expect(performance.now() - started).toBeGreaterThanOrEqual(280);
    const reader = response.body!.getReader();
    let received = 0;

    while (received < 130000) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      received += chunk.value!.length;
    }

    expect(performance.now() - started).toBeGreaterThan(1750);
    await conditions("startupMs=0&kbps=512&stalled=true");
    await expect.poll(async () => (await state()).held).toBe(1);
    const snapshot = await state();

    const request = snapshot.events.findLast(
      (event: { event: string }) => event.event === "request",
    );

    expect(request.fixture).toBe("live/network/continuing.ts");
    expect(request.epochMs).toBeGreaterThan(1700000000000);
    await conditions("startupMs=0&kbps=0&stalled=false");
    expect((await reader.read()).done).toBe(false);
    // A concurrent range read must not become a synthetic provider-capacity refusal.
    const title = fixture.files.find((row) => row.name === "network/continuing.mpegts")!;

    const part = await fetch(`${fixture.url}/movie/fixture/fixture-pass/${title.id}.ts`, {
      headers: { Range: "bytes=0-187" },
    });

    expect(part.status).toBe(206);
    expect((await part.arrayBuffer()).byteLength).toBe(188);
  } finally {
    abort.abort();
    await conditions("startupMs=0&kbps=0&stalled=false");
  }

  await expect.poll(async () => (await state()).active).toBe(0);
  const events = (await state()).events;

  const closed = events.findLast(
    (event: { fixture: string; event: string }) =>
      event.fixture === "live/network/continuing.ts" && event.event === "closed",
  );

  expect(closed.status).toBe(200);
  expect(closed.bytes).toBeGreaterThan(130000);
  expect(closed.exhausted).toBe(false);
  expect(JSON.stringify(events)).not.toMatch(/fixture-pass|http:|authorization|username/);
  const session = JSON.parse(readFileSync(resolve(out, "session.json"), "utf8"));
  expect(session.network.durationSeconds).toBeGreaterThanOrEqual(300);
  expect(session.network.bitrateKbps).toBeGreaterThan(1000);

  const probe = JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration,bit_rate",
        "-of",
        "json",
        session.network.file,
      ],
      { encoding: "utf8" },
    ),
  );

  expect(Number(probe.format.duration)).toBeGreaterThanOrEqual(300);
}, 20000);
