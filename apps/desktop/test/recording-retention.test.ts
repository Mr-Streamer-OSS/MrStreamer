// Protected recordings, and those a rule's retention deletes, through the real main runtime.
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as fs from "node:fs/promises";
import type { Recording } from "@mrstreamer/contracts/recordings";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Fiber } from "effect";
import { readRecordings } from "../src/main/recordings/store.ts";
import { Recordings } from "../src/main/services/recordings.ts";
import { collect, demoLogin, fakeProvider, tempDir } from "./support.ts";
import { TRACKS, app, until, MINUTE, DAY } from "./recordings-app.ts";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
}));

describe("recording protection and retention", () => {
  const RULE = "rule-programme";
  const HOUR = 60 * MINUTE;
  const BYTES = 1000;

  /**
   * A data folder holding `count` ended recordings the rule made, a day apart, oldest first, each
   * an hour long, ended `count - i` days ago; a manual recording older than all of them; and the
   * rule, with `kept` as its saved fields.
   */
  async function seeded(
    count: number,
    { kept = {}, protect = [] }: { kept?: object; protect?: readonly number[] } = {},
  ) {
    const dataDir = await tempDir();
    const root = join(dataDir, "recordings");
    const now = Date.now();
    const id = (i: number) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
    const manual = id(99);

    const record = (each: string, start: number) => ({
      id: each,
      file: "a.ts",
      channel: { subscriptionId: "gone", id: "1" },
      channelName: "Channel",
      title: "Programme",
      start,
      stop: start + HOUR,
      ended: start + HOUR,
      bytes: BYTES,
      status: { kind: "complete" },
    });

    const ids = Array.from({ length: count }, (_, i) => id(i));

    for (const each of [...ids, manual]) {
      await mkdir(join(root, each), { recursive: true });
      await writeFile(join(root, each, "a.ts"), Buffer.alloc(BYTES));
    }

    await writeFile(
      join(root, "recordings.json"),
      JSON.stringify({
        version: 1,
        recordings: [
          record(manual, now - (count + 30) * DAY),
          ...ids.map((each, i) => ({
            ...record(each, now - (count - i) * DAY),
            scheduled: {
              schedule: `rule:${each}`,
              rule: RULE,
              from: now - (count - i) * DAY,
              late: null,
            },
            // A mangled value still protects.
            ...(protect.includes(i) && { protected: "mangled" }),
          })),
        ],
      }),
    );

    await writeFile(
      join(root, "rules.json"),
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: RULE,
            plan: {
              title: "Programme",
              channels: [{ subscriptionId: "gone", id: "1" }],
              mode: "every",
              priority: 0,
              padding: { before: 2, after: 5 },
            },
            occurrences: [],
            ...kept,
          },
        ],
      }),
    );

    const listed = async (recordings: { list(): Promise<readonly Recording[]> }) =>
      (await recordings.list()).map((each) => each.id).toSorted();

    return { dataDir, root, ids, manual, listed };
  }

  it("deletes nothing until a rule's retention is turned on, then only what its preview listed, also after a restart", async () => {
    const { dataDir, root, ids, manual, listed } = await seeded(4);
    const first = await app(dataDir);
    onTestFinished(first.quit);
    await first.recordings.check();
    expect(await listed(first.recordings)).toEqual([...ids, manual].toSorted());
    expect((await first.recordings.rules())[0]).not.toHaveProperty("retention");

    // Recordings made before retention is turned on stay unless the viewer takes them in.
    const count = { kind: "count", count: 2 } as const;
    expect(await first.recordings.previewRetention(RULE, count, false)).toEqual({
      remove: [],
      bytes: 0,
      held: [],
    });
    expect(await first.recordings.previewRetention(RULE, count, true)).toEqual({
      remove: [ids[0], ids[1]],
      bytes: 2 * BYTES,
      held: [],
    });

    // Turned on without the preview, it saves and deletes nothing.
    await expect(first.recordings.retain(RULE, count, true, [ids[0]!])).rejects.toMatchObject({
      error: { detail: "The recordings to delete changed. Preview again." },
    });
    expect(await listed(first.recordings)).toEqual([...ids, manual].toSorted());
    expect((await first.recordings.rules())[0]).not.toHaveProperty("retention");

    expect(await first.recordings.retain(RULE, count, true, [ids[0]!, ids[1]!])).toMatchObject({
      id: RULE,
      retention: { ...count, from: 0 },
    });
    expect(await listed(first.recordings)).toEqual([ids[2], ids[3], manual].toSorted());
    expect(existsSync(join(root, ids[0]!))).toBe(false);
    expect((await first.recordings.storage()).used).toBe(3 * BYTES);
    await first.quit();

    const second = await app(dataDir);
    onTestFinished(second.quit);
    expect((await second.recordings.rules())[0]?.retention).toEqual({ ...count, from: 0 });
    await second.recordings.check();
    // The manual recording, older than any of them, stays.
    expect(await listed(second.recordings)).toEqual([ids[2], ids[3], manual].toSorted());

    // Turned off, it deletes nothing more.
    expect(await second.recordings.retain(RULE, null)).not.toHaveProperty("retention");
  });

  it("keeps protected recordings and copies opened after preview", async () => {
    const { dataDir, ids, listed } = await seeded(5, { protect: [0] });
    const first = await app(dataDir);
    onTestFinished(first.quit);
    await first.recordings.protect(ids[2]!, true);
    const keepOne = { kind: "count", count: 1 } as const;

    const preview = await first.recordings.previewRetention(RULE, keepOne, true);
    expect(preview).toEqual({
      remove: [ids[1], ids[3]],
      bytes: 2 * BYTES,
      held: [
        { id: ids[0], why: "protected" },
        { id: ids[2], why: "protected" },
      ],
    });

    // Opened to play after the preview: it stays.
    await first.recordings.copy(ids[1]!);
    await first.recordings.retain(RULE, keepOne, true, preview.remove);
    expect(await listed(first.recordings)).toEqual(
      [ids[0], ids[1], ids[2], ids[4], expect.any(String)].toSorted(),
    );
    const shown = await first.recordings.list();
    expect(shown.find((each) => each.id === ids[0])?.protected).toBe(true);
    expect(shown.find((each) => each.id === ids[1])?.protected).toBeUndefined();
    await expect(first.recordings.remove(ids[2]!)).rejects.toMatchObject({
      error: { detail: "Take protection off before deleting it." },
    });
    await first.quit();

    // Played only counts for the run it was played in; protection is kept.
    const second = await app(dataDir);
    onTestFinished(second.quit);

    const after = await until(
      () => second.recordings.list(),
      (list) => !list.some((each) => each.id === ids[1]),
    );

    expect(after.map((each) => each.id)).not.toContain(ids[1]);
    expect(after.flatMap((each) => (each.protected ? [each.id] : []))).toEqual([ids[2], ids[0]]);

    await second.recordings.protect(ids[2]!, false);
    await second.recordings.check();
    expect(
      (
        await until(
          () => second.recordings.list(),
          (list) => !list.some((each) => each.id === ids[2]),
        )
      ).map((each) => each.id),
    ).not.toContain(ids[2]);
  });

  it("waits for destructive work before Stop following answers and rechecks playback at the final claim", async () => {
    const { dataDir, root, ids } = await seeded(4);
    const { recordings, quit } = await app(dataDir);
    const count = { kind: "count", count: 1 } as const;
    const preview = await recordings.previewRetention(RULE, count, true);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    const original = fs.rm;

    const adapter = vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
      if (path === join(root, ids[0]!)) {
        entered.resolve();
        await release.promise;
      }

      if (ids.some((id) => path === join(root, id))) events.push("delete");

      return original(path, options);
    });

    onTestFinished(async () => {
      release.resolve();
      await saving.catch(() => {});
      await quit();
      adapter.mockRestore();
    });
    const saving = recordings.retain(RULE, count, true, preview.remove);
    await entered.promise;
    await expect(recordings.copy(ids[0]!)).rejects.toMatchObject({
      error: { detail: "This recording is no longer there." },
    });
    // This copy was already selected for deletion, but has not reached its final claim.
    expect(await recordings.copy(ids[1]!)).not.toBeNull();
    const cancelling = recordings.cancelRule(RULE).then(() => events.push("cancel"));
    // A public read lets cancellation run up to its contested permit.
    await recordings.rules();
    release.resolve();
    await Promise.all([saving, cancelling]);
    expect(events).toEqual(["delete", "delete", "cancel"]);
    expect((await recordings.list()).some((each) => each.id === ids[1])).toBe(true);
  });

  it("never expands the approved save sweep when a missing copy returns during policy persistence", async () => {
    const { dataDir, root, ids } = await seeded(4);
    const hidden = join(dataDir, "hidden");
    await rename(join(root, ids[0]!), hidden);
    const { recordings, quit } = await app(dataDir);
    onTestFinished(quit);
    const count = { kind: "count", count: 1 } as const;
    const preview = await recordings.previewRetention(RULE, count, true);
    expect(preview.remove).toEqual([ids[1], ids[2]]);
    const original = fs.rename;

    const adapter = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === join(root, "rules.json") && existsSync(hidden))
        await original(hidden, join(root, ids[0]!));

      return original(from, to);
    });

    onTestFinished(() => adapter.mockRestore());
    await recordings.retain(RULE, count, true, preview.remove);
    expect((await recordings.list()).map((each) => each.id)).toContain(ids[0]);
    expect(existsSync(join(root, ids[0]!, "a.ts"))).toBe(true);
    adapter.mockRestore();
    await recordings.check();
    await until(
      () => recordings.list(),
      (list) => !list.some((each) => each.id === ids[0]),
    );
  });

  it("protects an intact failed deletion persistently without reviving it after retention is disabled", async () => {
    const { dataDir, root, ids } = await seeded(2);
    const first = await app(dataDir);
    onTestFinished(first.quit);
    const id = ids[0]!;
    const original = fs.rm;

    const adapter = vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
      if (path === join(root, id)) throw new Error("folder removal refused");

      return original(path, options);
    });

    onTestFinished(() => adapter.mockRestore());
    const count = { kind: "count", count: 1 } as const;
    const preview = await first.recordings.previewRetention(RULE, count, true);
    await first.recordings.retain(RULE, count, true, preview.remove);
    expect((await first.recordings.list()).find((each) => each.id === id)).toHaveProperty(
      "retentionFailed",
      true,
    );
    await first.recordings.protect(id, true);
    expect((await first.recordings.list()).find((each) => each.id === id)).not.toHaveProperty(
      "retentionFailed",
    );
    await first.recordings.retain(RULE, null);
    await first.quit();
    adapter.mockRestore();
    const second = await app(dataDir);
    onTestFinished(second.quit);
    expect((await second.recordings.list()).find((each) => each.id === id)).toHaveProperty(
      "protected",
      true,
    );
    await second.recordings.protect(id, false);
    await second.recordings.check();
    expect((await second.recordings.list()).find((each) => each.id === id)).not.toHaveProperty(
      "retentionFailed",
    );
    expect(existsSync(join(root, id, "a.ts"))).toBe(true);
    await second.quit();
    const third = await app(dataDir);
    onTestFinished(third.quit);
    expect((await third.recordings.list()).map((each) => each.id)).toContain(id);
  });

  it("holds a played failed deletion without a false error, then recovers its durable intent after restart", async () => {
    const { dataDir, root, ids } = await seeded(2);
    const first = await app(dataDir);
    onTestFinished(first.quit);
    const id = ids[0]!;
    const original = fs.rm;

    const adapter = vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
      if (path === join(root, id)) throw new Error("folder removal refused");

      return original(path, options);
    });

    onTestFinished(() => adapter.mockRestore());
    const count = { kind: "count", count: 1 } as const;
    const preview = await first.recordings.previewRetention(RULE, count, true);
    await first.recordings.retain(RULE, count, true, preview.remove);
    expect((await first.recordings.list()).find((each) => each.id === id)).toHaveProperty(
      "retentionFailed",
      true,
    );

    const opened = await until(
      () => first.recordings.copy(id).catch(() => null),
      (copy) => copy !== null,
    );

    expect(opened).not.toBeNull();
    expect((await first.recordings.list()).find((each) => each.id === id)).not.toHaveProperty(
      "retentionFailed",
    );
    adapter.mockRestore();
    await first.recordings.check();
    expect((await first.recordings.list()).find((each) => each.id === id)).not.toHaveProperty(
      "retentionFailed",
    );
    expect(existsSync(join(root, id, "a.ts"))).toBe(true);
    await first.quit();
    const second = await app(dataDir);
    onTestFinished(second.quit);

    const after = await until(
      () => second.recordings.list(),
      (list) => !list.some((each) => each.id === id),
      2000,
    );

    expect(after.map((each) => each.id)).not.toContain(id);
  });

  it.each(["protect", "play"] as const)(
    "preserves removed-file recovery while %s holds a failed inventory write",
    async (hold) => {
      const { dataDir, root, ids } = await seeded(2);
      const first = await app(dataDir);
      onTestFinished(first.quit);
      const id = ids[0]!;
      const original = fs.rename;

      const adapter = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (to === join(root, "recordings.json")) {
          const replacing = await readRecordings(String(from));

          if (replacing.kind === "read" && !replacing.items.some((each) => each.id === id))
            throw new Error("inventory replacement refused after folder removal");
        }

        return original(from, to);
      });

      onTestFinished(() => adapter.mockRestore());
      const count = { kind: "count", count: 1 } as const;
      const preview = await first.recordings.previewRetention(RULE, count, true);
      await first.recordings.retain(RULE, count, true, preview.remove);
      expect((await first.recordings.list()).find((each) => each.id === id)).toHaveProperty(
        "retentionFailed",
        true,
      );

      if (hold === "protect") await first.recordings.protect(id, true);
      else {
        // Admission may still refuse a retry already claimed by the background check.
        const failure = await until(
          () =>
            first.recordings.copy(id).then(
              () => null,
              (error: { error: { kind: string } }) => error.error.kind,
            ),
          (kind) => kind === "stream",
        );

        expect(failure).toBe("stream");
      }

      await first.recordings.check();
      expect((await first.recordings.list()).find((each) => each.id === id)).not.toHaveProperty(
        "retentionFailed",
      );
      adapter.mockRestore();
      await first.recordings.retain(RULE, null);
      await first.quit();
      const second = await app(dataDir);
      onTestFinished(second.quit);

      if (hold === "protect") await second.recordings.protect(id, false);
      await second.recordings.check();

      const after = await until(
        () => second.recordings.list(),
        (list) => !list.some((each) => each.id === id),
        2000,
      );

      expect(after.map((each) => each.id)).not.toContain(id);
      expect(existsSync(join(root, id))).toBe(false);
    },
  );

  it("keeps metadata deletion failure visible and retries it automatically across restart", async () => {
    const { dataDir, root, ids } = await seeded(2);
    const first = await app(dataDir);
    onTestFinished(first.quit);
    const count = { kind: "count", count: 1 } as const;
    const preview = await first.recordings.previewRetention(RULE, count, true);
    const original = fs.rename;

    const adapter = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === join(root, "recordings.json") && !existsSync(join(root, ids[0]!)))
        throw new Error("inventory replacement refused after folder removal");

      return original(from, to);
    });

    onTestFinished(() => adapter.mockRestore());
    await first.recordings.retain(RULE, count, true, preview.remove);
    expect((await first.recordings.list()).find((each) => each.id === ids[0])).toMatchObject({
      retentionFailed: true,
    });
    await first.recordings.check();
    expect((await first.recordings.list()).find((each) => each.id === ids[0])).toMatchObject({
      retentionFailed: true,
    });
    expect((await first.recordings.storage()).used).toBe(2 * BYTES);
    await first.quit();
    const second = await app(dataDir);
    onTestFinished(second.quit);
    await second.recordings.check();
    expect((await second.recordings.list()).find((each) => each.id === ids[0])).toMatchObject({
      retentionFailed: true,
    });
    adapter.mockRestore();
    await second.recordings.check();
    await until(
      () => second.recordings.list(),
      (list) => !list.some((each) => each.id === ids[0]),
    );
    expect((await second.recordings.storage()).used).toBe(2 * BYTES);
    await second.quit();
    const third = await app(dataDir);
    onTestFinished(third.quit);
    expect((await third.recordings.list()).map((each) => each.id)).not.toContain(ids[0]);
  });

  it("keeps a recording listed while its metadata deletion is in flight", async () => {
    const { dataDir, root, ids } = await seeded(2);
    const first = await app(dataDir);
    onTestFinished(first.quit);
    const id = ids[0]!;
    const count = { kind: "count", count: 1 } as const;
    const preview = await first.recordings.previewRetention(RULE, count, true);
    const original = fs.rename;
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    // The inventory write after the folder went stalls, as on a slow drive, then fails.
    const adapter = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === join(root, "recordings.json") && !existsSync(join(root, id))) {
        writing.resolve();
        await release.promise;
        throw new Error("inventory replacement refused after folder removal");
      }

      return original(from, to);
    });

    onTestFinished(() => adapter.mockRestore());
    const retaining = first.recordings.retain(RULE, count, true, preview.remove);

    try {
      await writing.promise;
      expect((await first.recordings.list()).find((each) => each.id === id)).toMatchObject({
        status: { kind: "missing" },
      });
    } finally {
      release.resolve();
      await retaining;
    }

    expect((await first.recordings.list()).find((each) => each.id === id)).toMatchObject({
      retentionFailed: true,
    });
  });

  it("does not resurrect a deleted recording when manual deletion is interrupted during its write", async () => {
    const { dataDir, root, ids } = await seeded(2);
    const first = await app(dataDir);
    onTestFinished(first.quit);
    const id = ids[0]!;
    const service = await first.runtime.runPromise(Recordings);
    const original = fs.rename;
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const committed = Promise.withResolvers<void>();

    const adapter = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === join(root, "recordings.json") && !existsSync(join(root, id))) {
        writing.resolve();
        await release.promise;
        await original(from, to);
        committed.resolve();

        return;
      }

      return original(from, to);
    });

    onTestFinished(() => adapter.mockRestore());
    const deleting = first.runtime.runFork(service.remove(id));

    try {
      await writing.promise;
      // Request cancellation while the filesystem still owns an unfinished write.
      first.runtime.runFork(Fiber.interrupt(deleting));
    } finally {
      release.resolve();
      await committed.promise;
      await first.runtime.runPromise(Fiber.await(deleting));
      adapter.mockRestore();
    }

    // Another inventory save must not put the deleted row back, including after restart.
    await first.recordings.protect(ids[1]!, true);
    expect((await first.recordings.list()).map((each) => each.id)).not.toContain(id);
    await first.quit();
    const second = await app(dataDir);
    onTestFinished(second.quit);
    expect((await second.recordings.list()).map((each) => each.id)).not.toContain(id);
  });

  it("keeps a deleted recording missing when a list read before its deletion answers late", async () => {
    const { dataDir, root, ids } = await seeded(2);
    const first = await app(dataDir);
    onTestFinished(first.quit);
    const id = ids[0]!;
    const heard = await collect(first.runtime, first.recordings.changes);
    const originalStat = fs.stat;
    const originalRename = fs.rename;
    const statted = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let hold = true;

    // A list's look finds the file there, then answers only after the deletion took it.
    const looking = vi.spyOn(fs, "stat").mockImplementation(async (path, options) => {
      const found = await originalStat(path, options);

      if (hold && path === join(root, id, "a.ts")) {
        hold = false;
        statted.resolve();
        await answer.promise;
      }

      return found;
    });

    // The inventory write after the folder went stalls, then fails.
    const adapter = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === join(root, "recordings.json") && !existsSync(join(root, id))) {
        writing.resolve();
        await release.promise;
        throw new Error("inventory replacement refused after folder removal");
      }

      return originalRename(from, to);
    });

    onTestFinished(() => {
      looking.mockRestore();
      adapter.mockRestore();
    });
    const reading = first.recordings.list();
    await statted.promise;
    const removing = first.recordings.remove(id);
    removing.catch(() => {});

    try {
      await writing.promise;
    } finally {
      answer.resolve();
      await reading;
      release.resolve();
    }

    await expect(removing).rejects.toMatchObject({
      error: { detail: "Recordings could not be saved." },
    });
    // What the window was told last, without a list read since, says its file is gone.
    expect(heard.at(-1)?.find((each) => each.id === id)).toMatchObject({
      status: { kind: "missing" },
    });
  });

  it("keeps a newer missing observation when the recording was already missing", async () => {
    const { dataDir, root, ids } = await seeded(2);
    const first = await app(dataDir);
    onTestFinished(first.quit);
    const id = ids[0]!;
    const file = join(root, id, "a.ts");
    const bytes = await readFile(file);
    await rm(file);
    expect((await first.recordings.list()).find((each) => each.id === id)?.status.kind).toBe(
      "missing",
    );
    await writeFile(file, bytes);
    const original = fs.stat;
    const statted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let hold = true;

    const adapter = vi.spyOn(fs, "stat").mockImplementation(async (path, options) => {
      const found = await original(path, options);

      if (hold && path === file) {
        hold = false;
        statted.resolve();
        await release.promise;
      }

      return found;
    });

    onTestFinished(() => {
      release.resolve();
      adapter.mockRestore();
    });
    const reading = first.recordings.list();
    await statted.promise;
    await rm(file);
    expect((await first.recordings.list()).find((each) => each.id === id)?.status.kind).toBe(
      "missing",
    );
    release.resolve();
    expect((await reading).find((each) => each.id === id)?.status.kind).toBe("missing");
  });

  it.each(["startup", "resume", "expired", "returned"] as const)(
    "keeps a failed start listed until recordings.json is written without it (%s)",
    async (when) => {
      const { dataDir, root, ids } = await seeded(2);
      const manifest = join(root, "recordings.json");
      const id = ids[0]!;
      const provider = await fakeProvider({ live: true, slotReleaseMs: 0 });
      const setup = await app(dataDir);
      const { id: subscriptionId } = await setup.subscriptions.add(demoLogin(provider));
      await setup.library.refresh(subscriptionId);
      await setup.quit();
      const source = provider.catalogue.channels.find((each) => each.name === TRACKS)!;
      const kept = await readRecordings(manifest);

      if (kept.kind !== "read") throw new Error("Seed inventory unreadable");
      // Recordings.json still lists a start whose folder was marked failed, as the app quit.
      await writeFile(
        manifest,
        JSON.stringify({
          version: 1,
          recordings: kept.items.map((each) =>
            each.id === id
              ? {
                  ...each,
                  channel: { subscriptionId, id: String(source.streamId) },
                  status: { kind: "recording" },
                  ended: null,
                  stop: Date.now() + (when === "expired" ? -MINUTE : HOUR),
                }
              : each,
          ),
        }),
      );
      await writeFile(join(root, id, ".mrstreamer-failed"), "");
      const originalStat = fs.stat;
      let exposed = when === "startup";
      let unreadReckon = when === "resume" || when === "expired";

      const marker = vi.spyOn(fs, "stat").mockImplementation(async (path, options) => {
        if (path === join(root, id, ".mrstreamer-failed")) {
          if (!exposed || unreadReckon) {
            if (exposed) unreadReckon = false;
            throw Object.assign(new Error("marker unreadable"), { code: "EACCES" });
          }
        }

        return originalStat(path, options);
      });

      onTestFinished(() => marker.mockRestore());
      const original = fs.rename;
      let writing = Promise.withResolvers<void>();
      let release = Promise.withResolvers<void>();
      let refuse = true;
      let stalled = false;

      // The first write without it stalls, as on a slow drive, then fails.
      const adapter = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (refuse && to === manifest && !(await fs.readFile(from, "utf8")).includes(id)) {
          if (!stalled) {
            stalled = true;
            writing.resolve();
            await release.promise;
          }

          throw new Error("inventory replacement refused");
        }

        return original(from, to);
      });

      onTestFinished(() => adapter.mockRestore());
      const first = await app(dataDir);
      onTestFinished(first.quit);
      exposed = true;
      const checking = first.recordings.check();

      try {
        await writing.promise;
        expect(provider.streamRequests()).toBe(0);
        expect((await first.recordings.list()).find((each) => each.id === id)).toMatchObject({
          status: { kind: "missing" },
          unsaved: true,
        });
      } finally {
        release.resolve();
        await checking;
      }

      expect((await first.recordings.list()).map((each) => each.id)).toContain(id);
      expect(existsSync(join(root, id))).toBe(true);
      expect(provider.streamRequests()).toBe(0);
      expect(await first.recordings.live()).toMatchObject({ recording: false });
      expect(await first.recordings.holdStarts(true)).toBe(true);
      await first.recordings.holdStarts(false);
      const heard = await collect(first.runtime, first.recordings.changes);

      for (const action of [first.recordings.stop, first.recordings.remove]) {
        writing = Promise.withResolvers<void>();
        release = Promise.withResolvers<void>();
        stalled = false;
        const acting = action(id);

        const settled = acting.then(
          () => "succeeded",
          () => "failed",
        );

        try {
          expect(await Promise.race([writing.promise.then(() => "writing"), settled])).toBe(
            "writing",
          );
          expect((await first.recordings.list()).map((each) => each.id)).toContain(id);
        } finally {
          release.resolve();
        }

        await expect(acting).rejects.toMatchObject({
          error: { detail: "Recordings could not be saved." },
        });
        expect(heard.at(-1)?.find((each) => each.id === id)).toMatchObject({ unsaved: true });
      }

      // A viewer retry writes it out, and its folder goes.
      refuse = false;
      await first.recordings.remove(id);
      expect(heard.at(-1)?.some((each) => each.id === id)).toBe(false);
      expect((await first.recordings.list()).map((each) => each.id)).not.toContain(id);
      expect(
        await until(
          async () => existsSync(join(root, id)),
          (there) => !there,
        ),
      ).toBe(false);
      await first.quit();
      const second = await app(dataDir);
      onTestFinished(second.quit);
      expect((await second.recordings.list()).map((each) => each.id)).not.toContain(id);
    },
  );

  it("starts a scheduled recording while retention waits on a stalled recording drive", async () => {
    const { dataDir, root } = await seeded(2);
    const provider = await fakeProvider({ live: true, maxConnections: 2 });
    const first = await app(dataDir);
    const { id: subscriptionId } = await first.subscriptions.add(demoLogin(provider));
    await first.library.refresh(subscriptionId);
    const source = provider.catalogue.channels.find((each) => each.name === TRACKS)!;
    const channel = { subscriptionId, id: String(source.streamId) };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = fs.rm;

    const adapter = vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
      if (String(path).startsWith(root) && !String(path).endsWith(".tmp")) {
        entered.resolve();
        await release.promise;
      }

      return original(path, options);
    });

    const count = { kind: "count", count: 1 } as const;
    const preview = await first.recordings.previewRetention(RULE, count, true);
    const saving = first.recordings.retain(RULE, count, true, preview.remove);
    onTestFinished(async () => {
      release.resolve();
      await saving;
      adapter.mockRestore();
      await first.quit();
    });
    await entered.promise;
    const start = Math.ceil((Date.now() + MINUTE) / MINUTE) * MINUTE;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start - 1000);
    onTestFinished(() => clock.mockRestore());
    const when = new Date(start);
    await first.recordings.schedule({
      kind: "slot",
      channel,
      days: [when.getDay()],
      at: when.getHours() * 60 + when.getMinutes(),
      minutes: 5,
      title: "While deleting",
      padding: { before: 0, after: 0 },
    });
    clock.mockReturnValue(start + 1);
    // A library event wakes scheduling, independently of the retention permit.
    await first.library.refresh(subscriptionId);
    // Date.now is held still, so bound this observation by reads instead of a clock deadline.
    let recorded = false;

    for (let attempt = 0; attempt < 30 && !recorded; attempt++) {
      recorded = (await first.recordings.list()).some(
        (each) =>
          each.channel.subscriptionId === subscriptionId && each.status.kind === "recording",
      );

      if (!recorded) await new Promise((resolve) => setTimeout(resolve, 50));
    }

    release.resolve();
    await saving;
    await first.quit();
    expect(recorded).toBe(true);
  });

  it("bounds shutdown during a stalled removal and recovers its durable intent", async () => {
    const { dataDir, root, ids } = await seeded(2, {
      kept: { retention: { kind: "count", count: 1, from: 0 } },
    });

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    const originalRm = fs.rm;
    const originalRename = fs.rename;
    const refused = Promise.withResolvers<void>();

    const removal = vi.spyOn(fs, "rm").mockImplementation(async (path, options) => {
      if (path === join(root, ids[0]!)) {
        entered.resolve();
        await release.promise;
        await originalRm(path, options);
        events.push("removed");

        return;
      }

      return originalRm(path, options);
    });

    const writes = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === join(root, "recordings.json") && !existsSync(join(root, ids[0]!))) {
        refused.resolve();
        throw new Error("inventory replacement refused");
      }

      return originalRename(from, to);
    });

    const first = await app(dataDir);
    onTestFinished(async () => {
      release.resolve();
      await first.quit();
      removal.mockRestore();
      writes.mockRestore();
    });
    await entered.promise;
    await expect(first.recordings.copy(ids[0]!)).rejects.toMatchObject({
      error: { detail: "This recording is no longer there." },
    });
    const quitting = first.quit().then(() => events.push("quit"));

    const stopped = await Promise.race([
      quitting.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500)),
    ]);

    release.resolve();
    await quitting;
    await refused.promise;
    expect(stopped).toBe(true);
    removal.mockRestore();
    writes.mockRestore();
    const second = await app(dataDir);
    onTestFinished(second.quit);

    const recovered = await until(
      () => second.recordings.list(),
      (list) => !list.some((each) => each.id === ids[0]),
    );

    expect(recovered.some((each) => each.id === ids[0])).toBe(false);
  });

  it("keeps failed unprotection out of other queued inventory saves across restart", async () => {
    const { dataDir, root, ids, manual } = await seeded(2);
    const manifest = join(root, "recordings.json");
    const kept = await readRecordings(manifest);

    if (kept.kind !== "read") throw new Error("Seed inventory unreadable");
    await writeFile(
      manifest,
      JSON.stringify({
        version: 1,
        recordings: kept.items.map((each) =>
          each.id === manual
            ? { ...each, protected: true }
            : { ...each, status: { kind: "recording" }, ended: null, stop: Date.now() + HOUR },
        ),
      }),
    );
    const first = await app(dataDir);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = fs.rename;
    let writes = 0;

    const adapter = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === manifest) {
        writes++;

        if (writes === 1) {
          entered.resolve();
          await release.promise;
        }

        if (writes === 3) throw new Error("protection replacement refused");
      }

      return original(from, to);
    });

    onTestFinished(async () => {
      release.resolve();
      adapter.mockRestore();
      await first.quit();
    });
    const stopping = first.recordings.stop(ids[0]!);
    await entered.promise;
    const other = first.recordings.stop(ids[1]!);
    // Give the second public Stop time to queue behind the blocked filesystem write.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const unprotecting = first.recordings.protect(manual, false);
    await first.recordings.list();
    release.resolve();
    await expect(unprotecting).rejects.toMatchObject({
      error: { detail: "Recordings could not be saved." },
    });
    await Promise.all([stopping, other]);
    expect((await first.recordings.list()).find((each) => each.id === manual)?.protected).toBe(
      true,
    );
    adapter.mockRestore();
    await first.quit();
    const second = await app(dataDir);
    onTestFinished(second.quit);
    expect((await second.recordings.list()).find((each) => each.id === manual)?.protected).toBe(
      true,
    );
  });

  it("wakes a pending removed-copy cleanup when protection is taken off the last stopped rule", async () => {
    const { dataDir, root, ids } = await seeded(1, { protect: [0] });
    const id = ids[0]!;
    const manifest = join(root, "recordings.json");
    const kept = await readRecordings(manifest);

    if (kept.kind !== "read") throw new Error("Seed inventory unreadable");
    await writeFile(
      manifest,
      JSON.stringify({
        version: 1,
        recordings: kept.items.map((each) =>
          each.id === id ? { ...each, retentionDeleting: true } : each,
        ),
      }),
    );
    await rm(join(root, id), { recursive: true });
    const first = await app(dataDir);
    onTestFinished(first.quit);
    await first.recordings.cancelRule(RULE);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await first.recordings.protect(id, false);

    const after = await until(
      () => first.recordings.list(),
      (list) => !list.some((each) => each.id === id),
      1000,
    );

    expect(after.some((each) => each.id === id)).toBe(false);
  });

  it("holds an ended recording until its end can be saved", async () => {
    const { dataDir, root, ids } = await seeded(2);
    const manifest = join(root, "recordings.json");
    const kept = await readRecordings(manifest);

    if (kept.kind !== "read") throw new Error("Seed inventory unreadable");
    await writeFile(
      manifest,
      JSON.stringify({
        version: 1,
        recordings: kept.items.map((each) =>
          each.id === ids[0]
            ? { ...each, status: { kind: "recording" }, ended: null, stop: Date.now() + HOUR }
            : each,
        ),
      }),
    );
    const { recordings, quit } = await app(dataDir);
    onTestFinished(quit);
    const original = fs.rename;

    const adapter = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === manifest) throw new Error("inventory replacement refused");

      return original(from, to);
    });

    onTestFinished(() => adapter.mockRestore());
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * HOUR);
    onTestFinished(() => clock.mockRestore());
    await recordings.check();
    await until(
      () => recordings.list(),
      (list) => list.some((each) => each.id === ids[0] && each.unsaved),
    );
    const count = { kind: "count", count: 1 } as const;
    expect(await recordings.previewRetention(RULE, count, true)).toMatchObject({
      remove: [],
      held: [{ id: ids[0], why: "unsaved" }],
    });
    expect(existsSync(join(root, ids[0]!, "a.ts"))).toBe(true);
    adapter.mockRestore();
    await recordings.check();
    expect((await recordings.previewRetention(RULE, count, true)).remove).toEqual([ids[0]]);
  });

  it("deletes by age only those that ended more than its days ago", async () => {
    const { dataDir, ids, manual, listed } = await seeded(4);
    const { recordings, quit } = await app(dataDir);
    onTestFinished(quit);
    const twoDays = { kind: "days", days: 2 } as const;
    const { remove } = await recordings.previewRetention(RULE, twoDays, true);
    expect(remove).toEqual([ids[0], ids[1]]);
    await recordings.retain(RULE, twoDays, true, remove);
    expect(await listed(recordings)).toEqual([ids[2], ids[3], manual].toSorted());
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "lists one it couldn't delete, still counting its room, and deletes it once it can",
    async () => {
      const { dataDir, root, ids } = await seeded(3);
      const { recordings, quit } = await app(dataDir);
      onTestFinished(quit);
      // Its file can't be taken out of its folder.
      const held = join(root, ids[0]!);
      await chmod(held, 0o555);
      const keepOne = { kind: "count", count: 1 } as const;

      try {
        const { remove } = await recordings.previewRetention(RULE, keepOne, true);
        await recordings.retain(RULE, keepOne, true, remove);

        const failed = (await recordings.list()).find((each) => each.id === ids[0]);
        expect(failed).toMatchObject({ status: { kind: "complete" }, retentionFailed: true });
        expect((await recordings.list()).some((each) => each.id === ids[1])).toBe(false);
        // What it couldn't delete still takes its room, beside the manual and newest ones.
        expect((await recordings.storage()).used).toBe(3 * BYTES);
      } finally {
        await chmod(held, 0o755);
      }

      await recordings.check();

      const after = await until(
        () => recordings.list(),
        (list) => !list.some((each) => each.id === ids[0]),
      );

      expect(after.some((each) => each.id === ids[0])).toBe(false);
      expect(after.some((each) => each.retentionFailed)).toBe(false);
      expect((await recordings.storage()).used).toBe(2 * BYTES);
    },
  );

  it("deletes nothing while the rules it keeps can't be read", async () => {
    const { dataDir, ids, manual, listed } = await seeded(3, {
      kept: { retention: { kind: "count", count: 0, from: 0 } },
    });

    const { recordings, quit } = await app(dataDir);
    onTestFinished(quit);
    await recordings.check();
    await expect(recordings.rules()).rejects.toBeTruthy();
    await expect(
      recordings.previewRetention(RULE, { kind: "count", count: 1 }, true),
    ).rejects.toBeTruthy();
    expect(await listed(recordings)).toEqual([...ids, manual].toSorted());
  });
});
