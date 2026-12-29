// Where downloads are kept, through the real main runtime: the folder chosen for them, copies moved
// and deleted, and drives that go, come back or are another.
import { type as arkType } from "arktype";
import { JsonValue } from "../../../packages/contracts/src/json-value.ts";
import { randomUUID } from "node:crypto";
import * as streams from "node:stream/promises";
import * as files from "node:fs/promises";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join, sep } from "node:path";
import { Writable } from "node:stream";
import { fileDisk, type Disk } from "../src/main/downloads/transfer.ts";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";
import { Downloads } from "../src/main/services/downloads.ts";
import { collect, tempDir } from "./support.ts";
import {
  DECODERS,
  LONG,
  actualFiles,
  actualStreams,
  app,
  connected,
  copyFolders,
  copyOf,
  digest,
  episode,
  hasTools,
  movie,
} from "./downloads-app.ts";

vi.mock("node:fs/promises", { spy: true });

vi.mock("node:stream/promises", { spy: true });

describe.skipIf(!hasTools)("downloads", () => {
  it.each(["copy", "cleanup"])(
    "tracks interrupted cleanup when its drive disappears during %s while allowing later move and deletion",
    async (phase) => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const destination = await tempDir();

      await downloads.setFolder(destination);
      const before = await downloads.copy(saved.id);
      const disconnected = destination + "-disconnected";

      const copying = vi.spyOn(streams, "pipeline").mockImplementationOnce(async (...args) => {
        await actualStreams.pipeline(...args);

        if (phase === "copy") await actualFiles.rename(destination, disconnected);
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      });

      const removing = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        await actualFiles.rm(path, options);

        if (phase === "cleanup" && String(path).startsWith(destination + "/"))
          await actualFiles.rename(destination, disconnected);
      });

      try {
        expect((await downloads.bulk([saved.id], "move")).failed).toHaveLength(1);
      } finally {
        copying.mockRestore();
        removing.mockRestore();
      }

      await started.quit();
      const again = await app(dataDir);

      try {
        expect(await again.downloads.copy(saved.id)).toEqual(before);
        const healthy = await tempDir();
        await again.downloads.setFolder(healthy);
        expect((await again.downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
        await again.downloads.remove(saved.id);
        expect(await again.find(saved.id)).toBeUndefined();
        await actualFiles.rename(disconnected, destination);
      } finally {
        await again.quit();
      }

      const recovered = await app(dataDir);
      expect(await copyFolders(destination)).toEqual([]);
      await recovered.quit();
    },
    LONG,
  );

  it.each(["ENOSPC", "EROFS", "missing"])(
    "keeps a playable copy when moving fails with %s",
    async (failure) => {
      const started = await connected();
      const { provider, subscriptionId, downloads, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const before = await downloads.copy(saved.id);

      if (failure === "missing") await rm(destination, { recursive: true });
      const copying = vi.spyOn(streams, "pipeline");

      if (failure !== "missing")
        copying.mockImplementationOnce(async (...args) => {
          await actualStreams.pipeline(...args);
          throw Object.assign(new Error(failure), { code: failure });
        });

      try {
        expect((await downloads.bulk([saved.id], "move")).failed).toMatchObject([{ id: saved.id }]);
        expect(await downloads.copy(saved.id)).toEqual(before);
        expect(await readFile(before.path)).not.toHaveLength(0);
      } finally {
        copying.mockRestore();
      }

      await started.quit();
      const again = await app(dataDir);
      expect(await again.downloads.copy(saved.id)).toEqual(before);
      await again.quit();
    },
  );

  it.each(["source", "destination"])(
    "names the unavailable %s without leaking filesystem paths",
    async (which) => {
      const { downloads, provider, subscriptionId, find } = await connected();
      const source = await tempDir();

      await downloads.setFolder(source);

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const absent = which === "source" ? source : destination;
      await files.rename(absent, absent + "-offline");

      try {
        expect((await downloads.bulk([saved.id], "move")).failed).toEqual([
          {
            id: saved.id,
            error: {
              kind: "unexpected",
              detail:
                which === "source"
                  ? "Source copy is missing or changed"
                  : "Destination unavailable",
            },
          },
        ]);
      } finally {
        await files.rename(absent + "-offline", absent);
      }

      expect(await downloads.copy(saved.id)).toMatchObject({ id: saved.id });
    },
    LONG,
  );

  it(
    "cancels a move and recovers an interrupted target on relaunch",
    async () => {
      const started = await connected();
      const { provider, subscriptionId, downloads, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const second = await downloads.add(episode(provider, subscriptionId).ref);
      await vi.waitFor(async () => expect((await find(second.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const secondBefore = await downloads.copy(second.id);
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const before = await downloads.copy(saved.id);
      let arrived!: () => void;
      let release!: () => void;

      const copyingStarted = new Promise<void>((resolve) => {
        arrived = resolve;
      });

      const copyingReleased = new Promise<void>((resolve) => {
        release = resolve;
      });

      const originalCopy = actualStreams.pipeline;
      const originalRemove = actualFiles.rm;

      const copying = vi.spyOn(streams, "pipeline").mockImplementationOnce(async (...args) => {
        arrived();
        await copyingReleased;

        return originalCopy(...args);
      });

      // Model a disk disappearing during cancellation cleanup: the persisted recovery marker stays.
      let disconnected = false;

      const removing = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (disconnected && String(path).startsWith(destination + "/"))
          throw new Error("Destination disconnected");

        return originalRemove(path, options);
      });

      try {
        const moving = downloads.bulk([saved.id, second.id], "move");

        await copyingStarted;
        expect((await downloads.folder()).moving).toEqual([saved.id]);
        const cancelling = downloads.cancelMove(saved.id);
        release();
        await cancelling;
        expect(await moving).toEqual({
          succeeded: [],
          failed: [
            {
              id: saved.id,
              error: expect.objectContaining({ detail: "Move cancelled; original copy kept" }),
            },
            {
              id: second.id,
              error: expect.objectContaining({ detail: "Move cancelled; original copy kept" }),
            },
          ],
        });
        expect(await downloads.copy(saved.id)).toEqual(before);
        expect(await downloads.copy(second.id)).toEqual(secondBefore);
        disconnected = true;
        copying.mockImplementationOnce(async (...args) => {
          await actualStreams.pipeline(...args);
          throw new Error("Disk full during copy");
        });
        expect((await downloads.bulk([saved.id], "move")).failed).toMatchObject([{ id: saved.id }]);
        expect(await downloads.copy(saved.id)).toEqual(before);
      } finally {
        release();
        copying.mockRestore();
        removing.mockRestore();
      }

      await started.quit();
      const again = await app(dataDir);
      expect(await again.downloads.copy(saved.id)).toEqual(before);
      expect((await again.downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
      expect((await again.downloads.copy(saved.id)).path.startsWith(destination + "/")).toBe(true);
      await again.quit();
    },
    LONG,
  );

  it.each([false, true])(
    "settles a refused Move destination with cancellation %s",
    async (cancelled) => {
      const started = await connected();
      const { provider, subscriptionId, downloads, find } = started;

      const first = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      const second = await downloads.add(episode(provider, subscriptionId).ref);

      await vi.waitFor(
        async () => {
          expect((await find(first.id))?.status.kind).toBe("complete");
          expect((await find(second.id))?.status.kind).toBe("complete");
        },
        { timeout: LONG },
      );
      const before = [await downloads.copy(first.id), await downloads.copy(second.id)];
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const arrived = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      let waiting = true;

      const checking = vi.spyOn(files, "stat").mockImplementation(async (...args) => {
        const result = await actualFiles.stat(...args);

        if (waiting && String(args[0]) === destination) {
          waiting = false;
          arrived.resolve();
          await released.promise;
          throw Object.assign(new Error("Destination disconnected"), { code: "ENOENT" });
        }

        return result;
      });

      try {
        const moving = downloads.bulk([first.id, second.id], "move");
        await arrived.promise;
        const cancellation = cancelled ? downloads.cancelMove(first.id) : Promise.resolve();
        released.resolve();
        await cancellation;
        const result = await moving;

        expect(result.succeeded).toEqual(cancelled ? [] : [second.id]);
        expect(result.failed).toEqual(
          (cancelled ? [first.id, second.id] : [first.id]).map((id) => ({
            id,
            error: {
              kind: "unexpected",
              detail: cancelled ? "Move cancelled; original copy kept" : "Destination unavailable",
            },
          })),
        );
        expect(await downloads.copy(first.id)).toEqual(before[0]);

        if (cancelled) expect(await downloads.copy(second.id)).toEqual(before[1]);
        else
          expect((await downloads.copy(second.id)).path.startsWith(destination + "/")).toBe(true);
      } finally {
        released.resolve();
        checking.mockRestore();
        await started.quit();
      }
    },
    LONG,
  );

  it.each([false, true])(
    "settles a refused Move destination realpath with cancellation %s",
    async (cancelled) => {
      const started = await connected();
      const { provider, subscriptionId, downloads, find } = started;

      const first = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      const second = await downloads.add(episode(provider, subscriptionId).ref);

      await vi.waitFor(
        async () => {
          expect((await find(first.id))?.status.kind).toBe("complete");
          expect((await find(second.id))?.status.kind).toBe("complete");
        },
        { timeout: LONG },
      );
      const before = [await downloads.copy(first.id), await downloads.copy(second.id)] as const;
      const bytes = await Promise.all(before.map((copy) => readFile(copy.path)));
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const arrived = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      let waiting = true;

      const checking = vi.spyOn(files, "realpath").mockImplementation(async (...args) => {
        const result = await actualFiles.realpath(...args);

        if (waiting && String(args[0]) === destination) {
          waiting = false;
          arrived.resolve();
          await released.promise;
          throw Object.assign(new Error("Destination disconnected"), { code: "ENOENT" });
        }

        return result;
      });

      try {
        const moving = downloads.bulk([first.id, second.id], "move");
        await arrived.promise;
        const cancellation = cancelled ? downloads.cancelMove(first.id) : Promise.resolve();
        released.resolve();
        await cancellation;
        const result = await moving;

        expect(result.succeeded).toEqual(cancelled ? [] : [second.id]);
        expect(result.failed).toEqual(
          (cancelled ? [first.id, second.id] : [first.id]).map((id) => ({
            id,
            error: {
              kind: "unexpected",
              detail: cancelled ? "Move cancelled; original copy kept" : "Destination unavailable",
            },
          })),
        );
        expect(await downloads.copy(first.id)).toEqual(before[0]);

        expect(await readFile(before[0].path)).toEqual(bytes[0]);

        if (cancelled) {
          expect(await downloads.copy(second.id)).toEqual(before[1]);
          expect(await readFile(before[1].path)).toEqual(bytes[1]);
          expect(await copyFolders(destination)).toEqual([]);
        } else {
          const moved = await downloads.copy(second.id);
          expect(moved.path.startsWith(destination + sep)).toBe(true);
          expect(await readFile(moved.path)).toEqual(bytes[1]);
          await expect(stat(before[1].path)).rejects.toMatchObject({ code: "ENOENT" });
        }
      } finally {
        released.resolve();
        checking.mockRestore();
        await started.quit();
      }
    },
    LONG,
  );

  it(
    "excludes the whole delete selection before stopping the active transfer",
    async () => {
      const { downloads, provider, subscriptionId, find, dataDir } = await connected();
      const film = movie(provider, subscriptionId, "TEST | Two sound tracks");
      provider.stallMovieFile(film.id, 30_000, 60_000);
      const active = await downloads.add(film.ref);
      // Held at its stall, the active transfer has made every request it will: transferring alone
      // is shown before its redirect and file request reach the provider.
      await vi.waitFor(
        async () =>
          expect((await find(active.id))?.status).toMatchObject({
            kind: "transferring",
            received: 30_000,
          }),
        { timeout: LONG },
      );
      const queued = await downloads.add(episode(provider, subscriptionId).ref);
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();

      const removing = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (String(path) === join(dataDir, "downloads", active.id)) {
          arrived.resolve();
          await release.promise;
        }

        return actualFiles.rm(path, options);
      });

      const requests = provider.fileRequests();
      const deletion = downloads.bulk([active.id, queued.id], "remove");

      try {
        await arrived.promise;
        expect((await find(queued.id))?.status.kind).not.toBe("transferring");
        expect(provider.fileRequests()).toBe(requests);
      } finally {
        release.resolve();
        removing.mockRestore();
        // Settled before teardown, so a failed check above never interrupts the deletion.
        await Promise.allSettled([deletion]);
      }

      const result = await deletion;
      expect(result.failed).toEqual([]);
      expect(result.succeeded.toSorted()).toEqual([active.id, queued.id].toSorted());
      expect(await find(queued.id)).toBeUndefined();
    },
    LONG,
  );

  it(
    "retries committed source cleanup on relaunch without changing the playable destination",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const before = await downloads.copy(saved.id);
      const source = join(before.path, "..");
      await downloads.setFolder(await tempDir());

      const denied = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (String(path) === source) throw new Error("locked");

        return actualFiles.rm(path, options);
      });

      try {
        expect((await downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
      } finally {
        denied.mockRestore();
      }

      const moved = await downloads.copy(saved.id);
      expect(await readFile(before.path)).toEqual(await readFile(moved.path));
      await started.quit();
      const again = await app(dataDir);

      try {
        expect(await again.downloads.copy(saved.id)).toEqual(moved);
        await expect(stat(before.path)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await again.quit();
      }
    },
    LONG,
  );

  it(
    "deletes the committed destination while a disconnected source remains tracked for cleanup",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;
      const old = await tempDir();
      await downloads.setFolder(old);

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const unplugged = old + "-offline";

      const disconnect = vi.spyOn(files, "rm").mockImplementationOnce(async () => {
        await files.rename(old, unplugged);
        throw new Error("disconnected");
      });

      try {
        expect((await downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
      } finally {
        disconnect.mockRestore();
      }

      await downloads.remove(saved.id);
      expect(await find(saved.id)).toBeUndefined();
      expect(await copyFolders(destination)).toEqual([]);
      await started.quit();
      await files.rename(unplugged, old);
      const again = await app(dataDir);

      try {
        expect(await copyFolders(old)).toEqual([]);
      } finally {
        await again.quit();
      }
    },
    LONG,
  );

  it.each([false, true])(
    "recovers an interrupted target after parent identity changes, respecting ownership (%s)",
    async (replaced) => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;
      await downloads.setFolder(await tempDir());

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const destination = join(dataDir, "downloads");
      await mkdir(destination, { recursive: true });
      await downloads.setFolder(destination);
      const failed = vi.spyOn(streams, "pipeline").mockRejectedValueOnce(new Error("copy failed"));

      const denied = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (String(path).startsWith(destination + "/")) throw new Error("locked");

        return actualFiles.rm(path, options);
      });

      try {
        expect((await downloads.bulk([saved.id], "move")).failed).toHaveLength(1);
      } finally {
        failed.mockRestore();
        denied.mockRestore();
      }

      await started.quit();
      const target = join(destination, (await readdir(destination))[0]!);

      if (replaced) await writeFile(join(target, ".mrstreamer-owner"), "unrelated owner");

      const statChanged = vi.spyOn(files, "stat").mockImplementation(async (...args) => {
        const result = await actualFiles.stat(...args);

        if (String(args[0]) === join(target, ".."))
          Object.defineProperty(result, "ino", { value: 123456789 });

        return result;
      });

      try {
        const again = await app(dataDir);

        try {
          await again.downloads.setFolder(await tempDir());
          expect((await again.downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
          await again.downloads.remove(saved.id);

          if (replaced)
            expect(await readFile(join(target, ".mrstreamer-owner"), "utf8")).toBe(
              "unrelated owner",
            );
          else await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
        } finally {
          await again.quit();
        }
      } finally {
        statChanged.mockRestore();
      }
    },
    LONG,
  );

  it(
    "treats a real symlink to the default root as the same destination",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;
      const root = join(dataDir, "downloads");
      const backing = await tempDir();
      await rm(root, { recursive: true, force: true });
      await actualFiles.symlink(backing, root, "dir");

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const before = await downloads.copy(saved.id);
      await downloads.setFolder(backing);
      expect((await downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
      expect(await downloads.copy(saved.id)).toEqual(before);
      await started.quit();
    },
    LONG,
  );

  it(
    "Quit aborts an in-flight move and preserves the original across relaunch",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const before = await downloads.copy(saved.id);
      await downloads.setFolder(await tempDir());
      const arrived = Promise.withResolvers<void>();

      const copying = vi.spyOn(streams, "pipeline").mockImplementationOnce(async (...args) => {
        arrived.resolve();
        const options = args.at(-1);

        if (
          !options ||
          !(options instanceof Object) ||
          !("signal" in options) ||
          !(options.signal instanceof AbortSignal)
        )
          throw new Error("Missing move cancellation signal");
        const signal = options.signal;

        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );

        return actualStreams.pipeline(...args);
      });

      const service = await started.runtime.runPromise(Downloads);
      const moving = Effect.runPromise(service.bulk([saved.id], "move"));

      try {
        await arrived.promise;
        await expect(downloads.remove(saved.id)).rejects.toBeDefined();
        expect((await downloads.bulk([saved.id], "move")).failed).toHaveLength(1);
        await started.quit();
        expect((await moving).failed).toMatchObject([
          { id: saved.id, error: { detail: "Move cancelled; original copy kept" } },
        ]);
      } finally {
        copying.mockRestore();
      }

      const again = await app(dataDir);
      expect(await again.downloads.copy(saved.id)).toEqual(before);
      expect(await readFile(before.path)).not.toHaveLength(0);
      await again.quit();
    },
    LONG,
  );

  it(
    "creates no untracked target when move intent cannot be saved",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const before = await downloads.copy(saved.id);
      const destination = await tempDir();
      await downloads.setFolder(destination);
      const database = new DatabaseSync(join(dataDir, "mrstreamer.db"));
      database.exec("begin immediate");

      try {
        expect((await downloads.bulk([saved.id], "move")).failed).toHaveLength(1);
        expect(await copyFolders(destination)).toEqual([]);
        expect(await downloads.copy(saved.id)).toEqual(before);
      } finally {
        database.exec("rollback");
        database.close();
      }
    },
    LONG,
  );

  it(
    "reports failed subscription cleanup without counting it as ended",
    async () => {
      const { downloads, provider, subscriptionId, find, dataDir } = await connected();
      const film = movie(provider, subscriptionId, "TEST | Two sound tracks");
      provider.stallMovieFile(film.id, 30_000, 60_000);
      const saved = await downloads.add(film.ref);
      await downloads.pause(saved.id);

      const denied = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (String(path) === join(dataDir, "downloads", saved.id))
          throw Object.assign(new Error("denied"), { code: "EACCES" });

        return actualFiles.rm(path, options);
      });

      try {
        await expect(downloads.subscriptionGone(subscriptionId)).rejects.toMatchObject({
          error: { kind: "unexpected" },
        });
        expect((await downloads.list()).ended).toBe(0);
        expect((await find(saved.id))?.status.kind).toBe("failed");
      } finally {
        denied.mockRestore();
      }

      await downloads.remove(saved.id);
      expect(await find(saved.id)).toBeUndefined();
    },
    LONG,
  );

  it(
    "selects a healthy folder while an older copy parent is disconnected",
    async () => {
      const { provider, subscriptionId, downloads, find } = await connected();
      const old = await tempDir();
      await downloads.setFolder(old);

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      const before = await downloads.copy(saved.id);
      const unplugged = old + "-offline";
      await files.rename(old, unplugged);

      try {
        const healthy = await tempDir();
        await downloads.setFolder(healthy);
        expect((await downloads.folder()).path).toBe(healthy);
      } finally {
        await files.rename(unplugged, old);
      }

      expect(await downloads.copy(saved.id)).toEqual(before);
    },
    LONG,
  );

  it.each(["direct", "bulk"])(
    "publishes retained paused deletion failure through changes (%s)",
    async (mode) => {
      const { runtime, provider, subscriptionId, downloads, find, dataDir } = await connected();
      const film = movie(provider, subscriptionId, "TEST | Two sound tracks");
      provider.stallMovieFile(film.id, 30_000, 60_000);
      const saved = await downloads.add(film.ref);
      await downloads.pause(saved.id);
      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("paused"));
      const told = await collect(runtime, downloads.changes);
      await vi.waitFor(() =>
        expect(told.at(-1)?.items.find((item) => item.id === saved.id)?.status.kind).toBe("paused"),
      );

      const denied = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
        if (String(path).endsWith(saved.id))
          throw Object.assign(new Error("denied"), { code: "EACCES" });

        return actualFiles.rm(path, options);
      });

      const lock = mode === "bulk" ? new DatabaseSync(join(dataDir, "mrstreamer.db")) : null;
      lock?.exec("begin immediate");

      try {
        if (mode === "direct") await expect(downloads.remove(saved.id)).rejects.toBeDefined();
        else expect((await downloads.bulk([saved.id], "remove")).failed).toHaveLength(1);
        await vi.waitFor(() =>
          expect(told.at(-1)?.items.find((item) => item.id === saved.id)?.status.kind).toBe(
            "failed",
          ),
        );
      } finally {
        lock?.exec("rollback");
        lock?.close();
        denied.mockRestore();
      }
    },
    LONG,
  );

  it("reports bulk deletion failures and only removes explicitly selected copies", async () => {
    const { provider, subscriptionId, downloads, find } = await connected();

    const first = await downloads.add(
      movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
    );

    const second = await downloads.add(episode(provider, subscriptionId).ref);
    await vi.waitFor(
      async () => {
        expect((await find(first.id))?.status.kind).toBe("complete");
        expect((await find(second.id))?.status.kind).toBe("complete");
      },
      { timeout: LONG },
    );
    await downloads.recordProgress(second.id, 3, 10);
    const original = actualFiles.rm;

    const denied = vi.spyOn(files, "rm").mockImplementation(async (path, options) => {
      if (String(path).endsWith(first.id)) throw new Error("Read-only disk");

      return original(path, options);
    });

    try {
      const failed = await downloads.bulk([first.id], "remove");
      expect(failed.succeeded).toEqual([]);
      expect(failed.failed.map((each) => each.id)).toEqual([first.id]);
      expect((await find(first.id))?.status.kind).toBe("complete");
    } finally {
      denied.mockRestore();
    }

    expect((await downloads.bulk([first.id, first.id], "remove")).succeeded).toEqual([first.id]);
    expect(await find(first.id)).toBeUndefined();
    expect((await find(second.id))?.progress).toEqual({ position: 3, duration: 10 });
    expect(await downloads.copy(second.id)).toMatchObject({ id: second.id });
  });

  it(
    "keeps a copy moved back to the default folder across relaunch",
    async () => {
      const started = await connected();
      const { downloads, provider, subscriptionId, find, dataDir } = started;
      await downloads.setFolder(await tempDir());

      const saved = await downloads.add(
        movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
      );

      await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
        timeout: LONG,
      });
      await mkdir(join(dataDir, "downloads"), { recursive: true });
      await downloads.setFolder(join(dataDir, "downloads"));
      expect((await downloads.bulk([saved.id], "move")).succeeded).toEqual([saved.id]);
      const moved = await downloads.copy(saved.id);
      const bytes = await readFile(moved.path);
      await started.quit();
      const again = await app(dataDir);

      try {
        expect(await again.downloads.copy(saved.id)).toEqual(moved);
        expect(await readFile(moved.path)).toEqual(bytes);
      } finally {
        await again.quit();
      }
    },
    LONG,
  );

  it("moves the exact copy with details, artwork and private progress across relaunch", async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks and subtitles (MULTI)");
    const saved = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await downloads.recordProgress(saved.id, 3, 10);
    await vi.waitFor(async () => expect((await find(saved.id))?.posterUrl).not.toBeNull());
    const before = await find(saved.id);
    const destination = await tempDir();
    await downloads.setFolder(destination);
    expect(await downloads.bulk([saved.id], "move")).toEqual({ succeeded: [saved.id], failed: [] });
    expect(await find(saved.id)).toEqual(before);
    const copy = await downloads.copy(saved.id);
    expect(copy.path.startsWith(destination + "/")).toBe(true);
    expect(digest(await readFile(copy.path))).toBe(digest(film.bytes));
    const played = await started.playback.openCopy(copy, DECODERS);
    expect(played.subtitles.length).toBeGreaterThan(0);
    expect(played.progress).toEqual({ position: 3, duration: 10 });
    await started.quit();
    const again = await app(dataDir);
    expect(await again.find(saved.id)).toEqual(before);
    expect((await again.downloads.copy(saved.id)).path).toBe(copy.path);
    const artwork = await again.downloads.artwork(saved.id, "poster");
    expect(await readFile(artwork!.path)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await again.quit();
  });

  it("keeps the selected folder across relaunch and rejects missing folders", async () => {
    const first = await connected();
    const { dataDir, provider, subscriptionId } = first;
    const destination = await tempDir();
    await expect(first.downloads.setFolder(join(destination, "missing"))).rejects.toBeDefined();
    await first.downloads.setFolder(destination);
    expect((await first.downloads.folder()).path).toBe(destination);

    const saved = await first.downloads.add(
      movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
    );

    await vi.waitFor(
      async () => expect((await first.find(saved.id))?.status.kind).toBe("complete"),
      { timeout: LONG },
    );
    expect((await first.downloads.copy(saved.id)).path).toBe(
      join(destination, saved.id, "media.mkv"),
    );
    await first.quit();
    const again = await app(dataDir);
    expect((await again.downloads.folder()).path).toBe(destination);
    await again.quit();
  });
});

it(
  "refuses to drop a missing copy on an unplugged chosen drive and deletes it once reconnected",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find } = started;
    const external = await tempDir();
    await downloads.setFolder(external);

    const saved = await downloads.add(
      movie(provider, subscriptionId, "TEST | Two sound tracks").ref,
    );

    await vi.waitFor(async () => expect((await find(saved.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });

    const unplugged = external + "-unplugged";
    await files.rename(external, unplugged);

    try {
      expect((await find(saved.id))?.status.kind).toBe("missing");

      await expect(downloads.remove(saved.id)).rejects.toMatchObject({
        error: {
          kind: "unexpected",
          detail: "Download folder unavailable. Reconnect it and try again.",
        },
      });

      // Recreate an empty mount directory at the same path (simulating an unmounted POSIX mount
      // point or a reused Windows drive letter): deletion must still be refused.
      await mkdir(external, { recursive: true });
      await expect(downloads.remove(saved.id)).rejects.toMatchObject({
        error: {
          kind: "unexpected",
          detail: "Download folder unavailable. Reconnect it and try again.",
        },
      });

      // Even a different `.mrstreamer-storage` marker on a replacement drive must be refused.
      await writeFile(join(external, ".mrstreamer-storage"), randomUUID());

      expect(await downloads.bulk([saved.id], "remove")).toEqual({
        succeeded: [],
        failed: [
          {
            id: saved.id,
            error: {
              kind: "unexpected",
              detail: "Download folder unavailable. Reconnect it and try again.",
            },
          },
        ],
      });

      // Row stays tracked while the drive is unplugged.
      expect((await find(saved.id))?.status.kind).toBe("missing");
    } finally {
      await rm(external, { recursive: true, force: true });
      await files.rename(unplugged, external);
    }

    // Reconnected: the copy is back, and deleting now removes both the files on disk and the row.
    expect((await find(saved.id))?.status.kind).toBe("complete");
    await downloads.remove(saved.id);
    expect(await find(saved.id)).toBeUndefined();
    expect(await copyFolders(external)).toEqual([]);

    // When the chosen drive IS connected and only the copy's own folder was removed, Delete still cleans up the row.
    const second = await downloads.add(
      movie(provider, subscriptionId, "TEST | Index at the end").ref,
    );

    await vi.waitFor(async () => expect((await find(second.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await rm(join(external, second.id), { recursive: true, force: true });
    expect((await find(second.id))?.status.kind).toBe("missing");
    await downloads.remove(second.id);
    expect(await find(second.id)).toBeUndefined();

    await started.quit();
  },
  LONG,
);

it(
  "defers unfinished download folder cleanup during subscription removal when a chosen drive is unplugged",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, roster, subscriptions, find, dataDir } = started;
    const external = await tempDir();
    await downloads.setFolder(external);
    const film = movie(provider, subscriptionId, "TEST | Two sound tracks");
    provider.stallMovieFile(film.id, 30_000, 60_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () =>
        expect((await find(queued.id))?.status).toMatchObject({
          kind: "transferring",
          received: 30_000,
        }),
      { timeout: LONG },
    );
    await downloads.pause(queued.id);
    expect((await find(queued.id))?.status.kind).toBe("paused");
    expect(await copyFolders(external)).toEqual([queued.id]);

    const unplugged = external + "-unplugged";
    await files.rename(external, unplugged);
    // Simulate a surviving empty mount point at the unplugged path.
    await mkdir(external, { recursive: true });

    try {
      await roster.remove(subscriptionId, false);
      expect(await subscriptions.list()).toEqual([]);
      expect((await downloads.list()).items).toEqual([]);
    } finally {
      await started.quit();
      await rm(external, { recursive: true, force: true });
      await files.rename(unplugged, external);
    }

    // Reconnected on relaunch: the deferred partial folder is swept automatically.
    const again = await app(dataDir);

    try {
      expect((await again.downloads.list()).items).toEqual([]);
      expect(await copyFolders(external)).toEqual([]);
    } finally {
      await again.quit();
    }
  },
  LONG,
);

it(
  "keeps startup completion recovery pending on a transient stat error without redownloading over the copy",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await started.quit();

    // Simulate a crash after renaming media.mp4 into place, before writing state: "complete".
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      const row = db.prepare("select record from downloads where id = ?").get(done.id);
      const parsed = arkType({ "[string]": JsonValue }).assert(JSON.parse(String(row?.["record"])));
      const { completedAt: _completedAt, ...rest } = parsed;
      db.prepare("update downloads set record = ? where id = ?").run(
        JSON.stringify({ ...rest, state: "queued", completedAt: null, size: film.bytes.length }),
        done.id,
      );
    } finally {
      db.close();
    }

    const beforeRequests = provider.fileRequests();

    const broken = await app(dataDir, {
      ...fileDisk,
      size: async (path) => {
        if (path.endsWith("media.mp4")) {
          throw Object.assign(new Error("transient EIO"), { code: "EIO" });
        }

        return fileDisk.size(path);
      },
    });

    try {
      await expect(broken.downloads.list()).rejects.toMatchObject({
        error: { kind: "unexpected" },
      });
      // Queue stays halted; no redownload overwrites the recovered copy.
      expect(provider.fileRequests()).toBe(beforeRequests);
      expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
    } finally {
      await broken.quit();
    }

    // Next healthy restart completes recovery without touching the provider.
    const recovered = await app(dataDir);

    try {
      expect((await recovered.find(done.id))?.status.kind).toBe("complete");
      expect(provider.fileRequests()).toBe(beforeRequests);
      expect(digest(await copyOf(dataDir, done.id))).toBe(digest(film.bytes));
    } finally {
      await recovered.quit();
    }
  },
  LONG,
);

it(
  "does not mint markers on an empty mount at launch or relocate, and captures the real marker after reconnecting",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;

    // Keep one copy in the default root so we can test relocate against an empty mount point.
    const firstFilm = movie(provider, subscriptionId, "TEST | Index at the end");
    const inDefault = await downloads.add(firstFilm.ref);
    await vi.waitFor(async () => expect((await find(inDefault.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });

    const external = await tempDir();
    await downloads.setFolder(external);
    await started.quit();

    // Unplug the chosen drive and leave an empty mount directory at its path before launch.
    const unplugged = external + "-unplugged";
    await files.rename(external, unplugged);
    await mkdir(external, { recursive: true });

    const launched = await app(dataDir);

    try {
      // Startup must NOT mint `.mrstreamer-storage` inside the empty mount directory.
      expect(await readdir(external)).toEqual([]);

      // Moving a copy onto the unmarked empty mount must refuse and still leave it untouched.
      expect(await launched.downloads.bulk([inDefault.id], "move")).toEqual({
        succeeded: [],
        failed: [
          {
            id: inDefault.id,
            error: { kind: "unexpected", detail: "Destination unavailable" },
          },
        ],
      });
      expect(await readdir(external)).toEqual([]);

      // Reconnect the real chosen drive, then add a new download and delete it cleanly.
      await rm(external, { recursive: true, force: true });
      await files.rename(unplugged, external);

      const secondFilm = movie(provider, subscriptionId, "TEST | Two sound tracks");
      const added = await launched.downloads.add(secondFilm.ref);
      await vi.waitFor(
        async () => expect((await launched.find(added.id))?.status.kind).toBe("complete"),
        { timeout: LONG },
      );

      // Unplugging again with an empty mount proves the newly added download captured the real marker.
      await files.rename(external, unplugged);
      await mkdir(external, { recursive: true });

      try {
        await expect(launched.downloads.remove(added.id)).rejects.toMatchObject({
          error: {
            kind: "unexpected",
            detail: "Download folder unavailable. Reconnect it and try again.",
          },
        });
      } finally {
        await rm(external, { recursive: true, force: true });
        await files.rename(unplugged, external);
      }

      await launched.downloads.remove(added.id);
      expect(await launched.find(added.id)).toBeUndefined();
      expect(await copyFolders(external)).toEqual([]);
    } finally {
      await launched.quit();
    }
  },
  LONG,
);

it(
  "treats EACCES on a chosen folder or its marker as a retryable error rather than a disconnected drive",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, roster, subscriptions, find } = started;
    const external = await tempDir();
    await downloads.setFolder(external);

    const film = movie(provider, subscriptionId, "TEST | Two sound tracks");
    provider.stallMovieFile(film.id, 30_000, 60_000);
    const queued = await downloads.add(film.ref);
    await vi.waitFor(
      async () =>
        expect((await find(queued.id))?.status).toMatchObject({
          kind: "transferring",
          received: 30_000,
        }),
      { timeout: LONG },
    );
    await downloads.pause(queued.id);

    // EACCES while reading `.mrstreamer-storage` must fail both remove and roster.remove (never defer/succeed).
    const markerDenied = vi.spyOn(files, "readFile").mockImplementation(async (path, options) => {
      if (String(path) === join(external, ".mrstreamer-storage")) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }

      return actualFiles.readFile(path, options);
    });

    try {
      await expect(downloads.remove(queued.id)).rejects.toMatchObject({
        error: {
          kind: "unexpected",
          detail: "The downloads folder can't be written. Retry, or check the disk.",
        },
      });
      await expect(roster.remove(subscriptionId, false)).rejects.toMatchObject({
        error: {
          kind: "unexpected",
          detail: "The downloads folder can't be written. Retry, or check the disk.",
        },
      });
      expect(await subscriptions.list()).toHaveLength(1);
      expect((await find(queued.id))?.status.kind).toBe("failed");
    } finally {
      markerDenied.mockRestore();
    }

    // Once EACCES clears, retrying subscription removal deletes both the partial folder and login.
    await roster.remove(subscriptionId, false);
    expect(await subscriptions.list()).toEqual([]);
    expect((await downloads.list()).items).toEqual([]);
    expect(await copyFolders(external)).toEqual([]);
    await started.quit();
  },
  LONG,
);

it(
  "holds back only the chosen-folder record on a transient startup stat error without locking Downloads or blocking roster.remove",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;
    const external = await tempDir();
    await downloads.setFolder(external);

    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await started.quit();

    // Simulate a crash after renaming media.mp4 on the chosen drive, before writing state: "complete".
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      const row = db.prepare("select record from downloads where id = ?").get(done.id);
      const parsed = arkType({ "[string]": JsonValue }).assert(JSON.parse(String(row?.["record"])));
      const { completedAt: _completedAt, ...rest } = parsed;
      db.prepare("update downloads set record = ? where id = ?").run(
        JSON.stringify({ ...rest, state: "queued", completedAt: null, size: film.bytes.length }),
        done.id,
      );
    } finally {
      db.close();
    }

    const beforeRequests = provider.fileRequests();

    const degraded = await app(dataDir, {
      ...fileDisk,
      size: async (path) => {
        if (path.startsWith(external)) {
          throw Object.assign(new Error("stale NFS handle"), { code: "ESTALE" });
        }

        return fileDisk.size(path);
      },
    });

    try {
      // Downloads stays usable; only the chosen-folder record is held failed and not redownloaded.
      const listed = await degraded.downloads.list();
      expect(listed.items).toMatchObject([{ id: done.id, status: { kind: "failed" } }]);
      expect(provider.fileRequests()).toBe(beforeRequests);
      expect(digest(await readFile(join(external, done.id, "media.mp4")))).toBe(digest(film.bytes));

      // Removing the subscription still works even while that chosen-folder record failed startup stat.
      await degraded.roster.remove(subscriptionId, false);
      expect(await degraded.subscriptions.list()).toEqual([]);
      expect((await degraded.downloads.list()).items).toEqual([]);
      expect(await copyFolders(external)).toEqual([]);
    } finally {
      await degraded.quit();
    }
  },
  LONG,
);

it(
  "backfills `.mrstreamer-storage` onto legacy unmarked chosen-folder records once seen on disk at launch",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;
    const external = await tempDir();
    await downloads.setFolder(external);

    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const done = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(done.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });
    await started.quit();

    // Simulate a legacy pre-marker record and folder: strip directoryMark and remove `.mrstreamer-storage`.
    await rm(join(external, ".mrstreamer-storage"), { force: true });
    const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

    try {
      const row = db.prepare("select record from downloads where id = ?").get(done.id);
      const parsed = arkType({ "[string]": JsonValue }).assert(JSON.parse(String(row?.["record"])));
      const { directoryMark: _stripped, ...legacy } = parsed;
      db.prepare("update downloads set record = ? where id = ?").run(
        JSON.stringify(legacy),
        done.id,
      );
    } finally {
      db.close();
    }

    // Launching with the real drive connected backfills the marker onto both disk and the record.
    const upgraded = await app(dataDir);

    try {
      expect((await upgraded.find(done.id))?.status.kind).toBe("complete");
      expect(await readFile(join(external, ".mrstreamer-storage"), "utf8")).not.toEqual("");

      // Now an empty mount directory at the unplugged path refuses deletion.
      const unplugged = external + "-unplugged";
      await files.rename(external, unplugged);
      await mkdir(external, { recursive: true });

      try {
        await expect(upgraded.downloads.remove(done.id)).rejects.toMatchObject({
          error: {
            kind: "unexpected",
            detail: "Download folder unavailable. Reconnect it and try again.",
          },
        });
      } finally {
        await rm(external, { recursive: true, force: true });
        await files.rename(unplugged, external);
      }

      await upgraded.downloads.remove(done.id);
      expect(await upgraded.find(done.id)).toBeUndefined();
      expect(await copyFolders(external)).toEqual([]);
    } finally {
      await upgraded.quit();
    }
  },
  LONG,
);

it(
  "prefers stored chosen-folder identity over a replacement drive marker at startup and refuses relocate",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads, find, dataDir } = started;

    const firstFilm = movie(provider, subscriptionId, "TEST | Index at the end");
    const inDefault = await downloads.add(firstFilm.ref);
    await vi.waitFor(async () => expect((await find(inDefault.id))?.status.kind).toBe("complete"), {
      timeout: LONG,
    });

    const external = await tempDir();
    await downloads.setFolder(external);
    const secondFilm = movie(provider, subscriptionId, "TEST | Two sound tracks");
    const onExternal = await downloads.add(secondFilm.ref);
    await vi.waitFor(
      async () => expect((await find(onExternal.id))?.status.kind).toBe("complete"),
      { timeout: LONG },
    );
    await started.quit();

    // Mount a replacement drive with a different `.mrstreamer-storage` marker at `external` BEFORE launch.
    const originalDrive = external + "-original";
    await files.rename(external, originalDrive);
    await mkdir(external, { recursive: true });
    await writeFile(join(external, ".mrstreamer-storage"), randomUUID());

    const launched = await app(dataDir);

    try {
      expect(await launched.downloads.bulk([inDefault.id], "move")).toEqual({
        succeeded: [],
        failed: [
          {
            id: inDefault.id,
            error: { kind: "unexpected", detail: "Destination unavailable" },
          },
        ],
      });
      expect(await copyFolders(external)).toEqual([]);
      expect(digest(await copyOf(dataDir, inDefault.id))).toBe(digest(firstFilm.bytes));
    } finally {
      await launched.quit();
      await rm(external, { recursive: true, force: true });
      await files.rename(originalDrive, external);
    }
  },
  LONG,
);

it(
  "deduplicates concurrent adds for the same title when reading a chosen folder marker",
  async () => {
    const started = await connected();
    const { provider, subscriptionId, downloads } = started;
    const external = await tempDir();
    await downloads.setFolder(external);

    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const firstRead = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    let markerReads = 0;

    const slowMarker = vi.spyOn(files, "readFile").mockImplementation(async (path, options) => {
      if (String(path) === join(external, ".mrstreamer-storage")) {
        markerReads++;

        if (markerReads === 1) {
          firstRead.resolve();
          await releaseRead.promise;
        }
      }

      return actualFiles.readFile(path, options);
    });

    try {
      const firstAdd = downloads.add(film.ref);
      await firstRead.promise;
      const secondAdd = downloads.add(film.ref);
      releaseRead.resolve();
      const [first, second] = await Promise.all([firstAdd, secondAdd]);
      expect(first.id).toBe(second.id);
      expect((await downloads.list()).items).toHaveLength(1);
    } finally {
      slowMarker.mockRestore();
      await started.quit();
    }
  },
  LONG,
);

it(
  "does not resurrect a download removed concurrently while retry checks media size",
  async () => {
    let failTransfer = true;
    const sizeStarted = Promise.withResolvers<void>();
    const releaseSize = Promise.withResolvers<void>();
    let holdMediaSize = false;

    const disk: Disk = {
      ...fileDisk,
      size: async (path) => {
        if (holdMediaSize && path.endsWith("media.mp4")) {
          holdMediaSize = false;
          sizeStarted.resolve();
          await releaseSize.promise;
        }

        return fileDisk.size(path);
      },
      write: (path, start) => {
        if (failTransfer) {
          failTransfer = false;

          return new Writable({
            write(_chunk, _enc, done) {
              done(Object.assign(new Error("transient EIO"), { code: "EIO" }));
            },
          });
        }

        return fileDisk.write(path, start);
      },
    };

    const started = await connected({}, disk);
    const { provider, subscriptionId, downloads, find } = started;
    const film = movie(provider, subscriptionId, "TEST | Index at the end");
    const failed = await downloads.add(film.ref);
    await vi.waitFor(async () => expect((await find(failed.id))?.status.kind).toBe("failed"), {
      timeout: LONG,
    });

    holdMediaSize = true;
    const retrying = downloads.retry(failed.id);
    await sizeStarted.promise;
    const removing = downloads.remove(failed.id);
    const settled = Promise.allSettled([retrying, removing]);
    releaseSize.resolve();

    const [retried, removed] = await settled;
    expect(removed.status).toBe("fulfilled");
    expect(retried.status).toBe("rejected");
    expect(retried.status === "rejected" ? retried.reason : null).toMatchObject({
      error: { kind: "unexpected" },
    });
    expect(await find(failed.id)).toBeUndefined();
    expect((await downloads.list()).items).toEqual([]);
    await started.quit();
  },
  LONG,
);
