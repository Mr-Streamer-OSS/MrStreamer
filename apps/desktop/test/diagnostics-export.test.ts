// Export is a public privacy contract: foreign fields and records must never leave the profile,
// and saving an inspected preview must not reread a later log.
import * as fsPromises from "node:fs/promises";
import { mkdtemp, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@mrstreamer/contracts/json";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  diagnosticsExporter,
  type DiagnosticsContext,
} from "../src/main/platform/diagnostics-export.ts";

vi.mock("node:fs/promises", { spy: true });

const actualFs = await vi.importActual<typeof fsPromises>("node:fs/promises");

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  );
});

const context: DiagnosticsContext = {
  version: "0.0.9",
  commit: "a".repeat(40),
  channel: "stable",
  platform: "linux",
  arch: "x64",
  distribution: "direct",
  subscriptions: { xtream: 1, m3u: 2 },
  acceleratedVideoDecodeDisabled: false,
  checked: { at: 1791378000000, failure: "busy" },
};

const entry = (extra: JsonObject = {}) =>
  JSON.stringify({ at: "2026-10-07T12:00:00.000Z", op: "start", ms: 30, outcome: "ok", ...extra }) +
  "\n";

async function setup(build = context) {
  const folder = await mkdtemp(join(tmpdir(), "mrstreamer-export-"));
  folders.push(folder);

  return { folder, exporter: diagnosticsExporter(folder, async () => build) };
}

describe("a local diagnostics export", () => {
  it("keeps only known fields and values, including on damaged and older logs", async () => {
    const { folder, exporter } = await setup({
      ...context,
      version: "/private/viewer/provider-password",
      commit: "secret-token",
      platform: "secret-host",
    });

    await writeFile(
      join(folder, "diagnostics.1.log"),
      entry({
        login: "provider-password",
        url: "https://private-provider/secret-token",
        path: "/private/viewer",
        name: "Private film",
      }),
    );
    await writeFile(
      join(folder, "diagnostics.log"),
      "not JSON\n" +
        entry({ outcome: "provider-password" }) +
        entry({ ms: "secret-token" }) +
        entry({ at: "/private/viewer" }) +
        entry({ op: "call", method: "https://private-provider" }) +
        entry({ op: "call", method: "updates.status", url: "https://private-provider" }) +
        entry({ op: "call", method: "playback.open", outcome: "recording-holds" }) +
        entry({
          op: "update-source",
          source: "github",
          status: 403,
          remaining: 0,
          reset: 1791379000,
          retryAfter: null,
          response: "secret-token",
        }),
    );
    const report = await exporter.preview();
    expect(report.entries).toBe(4);

    for (const secret of [
      "provider-password",
      "secret-token",
      "https://private-provider",
      "/private/viewer",
      "Private film",
    ])
      expect(report.text).not.toContain(secret);
    expect(report.text).toContain('"method":"updates.status"');
    expect(report.text).toContain('"outcome":"recording-holds"');
    expect(report.text).toContain('"status":403');
    expect(report.text).toContain("Last update check:");
    expect(report.version).toBe("unknown");
  });

  it("bounds reads and entries, and saves the inspected snapshot until a new one replaces it", async () => {
    const { folder, exporter } = await setup();
    await writeFile(
      join(folder, "diagnostics.log"),
      "x".repeat(2 * 1024 * 1024) +
        "\n" +
        Array.from({ length: 700 }, (_, ms) => entry({ ms })).join(""),
    );
    const report = await exporter.preview();
    expect(report.entries).toBe(500);
    expect(report.text).not.toContain('"ms":199,');
    expect(report.text).toContain('"ms":200,');
    await appendFile(join(folder, "diagnostics.log"), entry({ ms: 900 }));
    expect(exporter.textOf(report.id)).toBe(report.text);
    expect(report.text).not.toContain('"ms":900,');
    const next = await exporter.preview();
    expect(exporter.textOf(report.id)).toBeNull();
    expect(exporter.textOf(next.id)).toContain('"ms":900,');
    expect(exporter.textOf("unknown")).toBeNull();
  });

  it("exports build and safe counts when no diagnostics exist", async () => {
    const { exporter } = await setup();
    const report = await exporter.preview();
    expect(report.entries).toBe(0);
    expect(report.subscriptions).toEqual({ xtream: 1, m3u: 2 });
    expect(report.text).toContain("Mr. Streamer 0.0.9");
    expect(report.text).toContain("Accelerated video decode disabled: false");
  });

  it("keeps valid recent operations when the log ends with unsupported records", async () => {
    const { folder, exporter } = await setup();
    await writeFile(
      join(folder, "diagnostics.log"),
      Array.from({ length: 600 }, (_, ms) => entry({ ms })).join("") +
        Array.from({ length: 500 }, () => entry({ op: "call", method: "old.removedMethod" })).join(
          "",
        ),
    );
    const report = await exporter.preview();
    expect(report.entries).toBe(500);
    expect(report.text).toContain('"ms":100,');
    expect(report.text).toContain('"ms":599,');
    expect(report.text).not.toContain("old.removedMethod");
  });
});

it("names pacman as the owner in an Arch diagnostics export", async () => {
  const { exporter } = await setup({ ...context, distribution: "pacman" });
  const preview = await exporter.preview();
  expect(preview.distribution).toBe("pacman");
  expect(preview.text).toContain("AUR (pacman)");
  expect(preview.text).not.toContain("Direct install");
});

it("includes catch-up and reminder call failures in preview, counts and export while stripping private fields", async () => {
  const { folder, exporter } = await setup();
  await writeFile(
    join(folder, "diagnostics.log"),
    entry({
      op: "call",
      method: "playback.open",
      outcome: "catch-up",
      url: "https://private-provider/secret",
      name: "Private programme",
    }) +
      entry({
        op: "call",
        method: "reminders.set",
        outcome: "reminder",
        path: "/private/viewer",
      }),
  );

  const report = await exporter.preview();
  expect(report.entries).toBe(2);
  expect(report.failures).toBe(2);
  expect(report.text).toContain('"method":"playback.open","outcome":"catch-up"');
  expect(report.text).toContain('"method":"reminders.set","outcome":"reminder"');
  expect(report.text).not.toContain("private-provider");
  expect(report.text).not.toContain("Private programme");
  expect(report.text).not.toContain("/private/viewer");
});

it("surfaces read failures when diagnostics.log or diagnostics.1.log exists but cannot be opened or read", async () => {
  // Unreadable rotated log (EACCES on open — injected at fs boundary so it works on all OSes/UIDs).
  const first = await setup();
  const rotated = join(first.folder, "diagnostics.1.log");
  await writeFile(rotated, entry({ outcome: "unexpected" }));

  const denied = vi.spyOn(fsPromises, "open").mockImplementation(async (path, flags) => {
    if (String(path) === rotated) {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }

    return actualFs.open(path, flags);
  });

  try {
    await expect(first.exporter.preview()).rejects.toMatchObject({ code: "EACCES" });
  } finally {
    denied.mockRestore();
  }

  // Unreadable current log (EIO on read after open) closes its handle and rejects.
  const second = await setup();
  const current = join(second.folder, "diagnostics.log");
  await writeFile(current, entry({ outcome: "unexpected" }));
  let closed = false;

  const readFailed = vi.spyOn(fsPromises, "open").mockImplementation(async (path, flags) => {
    const handle = await actualFs.open(path, flags);

    if (String(path) === current) {
      const realClose = handle.close.bind(handle);

      vi.spyOn(handle, "read").mockRejectedValueOnce(
        Object.assign(new Error("I/O error"), { code: "EIO" }),
      );
      vi.spyOn(handle, "close").mockImplementation(async () => {
        closed = true;

        return realClose();
      });
    }

    return handle;
  });

  try {
    await expect(second.exporter.preview()).rejects.toMatchObject({ code: "EIO" });
    expect(closed).toBe(true);
  } finally {
    readFailed.mockRestore();
  }
});

it("loops short FileHandle.read calls until the full bounded diagnostics tail is read", async () => {
  const { folder, exporter } = await setup();
  const current = join(folder, "diagnostics.log");
  await writeFile(
    current,
    entry({ ms: 11, outcome: "ok" }) +
      entry({ op: "call", method: "reminders.set", outcome: "reminder" }) +
      entry({ op: "call", method: "playback.open", outcome: "catch-up" }),
  );

  let readCalls = 0;

  const shortReads = vi.spyOn(fsPromises, "open").mockImplementation(async (path, flags) => {
    const handle = await actualFs.open(path, flags);

    if (String(path) === current) {
      const realRead = handle.read.bind(handle);

      vi.spyOn(handle, "read").mockImplementation((async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ) => {
        readCalls++;

        return realRead(buffer, offset, Math.min(length, 16), position);
      }) as typeof handle.read);
    }

    return handle;
  });

  try {
    const report = await exporter.preview();
    expect(readCalls).toBeGreaterThan(3);
    expect(report.entries).toBe(3);
    expect(report.failures).toBe(2);
    expect(report.text).toContain('"ms":11');
    expect(report.text).toContain('"outcome":"reminder"');
    expect(report.text).toContain('"outcome":"catch-up"');
  } finally {
    shortReads.mockRestore();
  }
});
