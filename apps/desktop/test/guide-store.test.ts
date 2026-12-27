import * as fsPromises from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { GuideStore } from "@mrstreamer/core/guide/service";
import { setLanguage } from "@mrstreamer/core/i18n";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { guideStoreLayer } from "../src/main/platform/guide-store.ts";
import { runtimeFor, tempDir } from "./support.ts";

vi.mock("node:fs/promises", { spy: true });

const actualFs = await vi.importActual<typeof fsPromises>("node:fs/promises");

describe("guide store download writes", () => {
  it("retries short FileHandle.write calls until every byte of a chunk is written", async () => {
    const storeDir = await tempDir();
    let calls = 0;

    const openSpy = vi.spyOn(fsPromises, "open").mockImplementationOnce(async (path, flags) => {
      const handle = await actualFs.open(path, flags);
      const realWrite = handle.write.bind(handle);

      vi.spyOn(handle, "write").mockImplementation((async (
        buffer: Uint8Array,
        offset?: number,
        length?: number,
        position?: number | null,
      ) => {
        calls++;
        const start = offset ?? 0;
        const remaining = length ?? buffer.byteLength - start;
        const step = Math.min(remaining, 7);

        return realWrite(buffer, start, step, position ?? null);
      }) as typeof handle.write);

      return handle;
    });

    const runtime = runtimeFor(guideStoreLayer);

    try {
      const store = await runtime.runPromise(GuideStore);
      const name = store.newDownload();
      const download = await runtime.runPromise(store.download({ store: storeDir }, name));

      try {
        const xml =
          '<?xml version="1.0"?><tv><programme channel="c1"><title>Complete Guide</title></programme></tv>';

        // Subarray with non-zero byteOffset verifies offset handling too.
        const padded = Buffer.from(`PREFIX${xml}SUFFIX`, "utf8");
        const chunk = padded.subarray(6, padded.byteLength - 6);
        await download.write(chunk);
        await download.close();
        expect(calls).toBeGreaterThan(1);
        expect(await readFile(join(storeDir, name), "utf8")).toBe(xml);
      } finally {
        await download.discard();
      }
    } finally {
      openSpy.mockRestore();
      await runtime.dispose();
    }
  });

  it("fails instead of looping or silently dropping bytes when FileHandle.write writes 0 bytes", async () => {
    const storeDir = await tempDir();

    const openSpy = vi.spyOn(fsPromises, "open").mockImplementationOnce(async (path, flags) => {
      const handle = await actualFs.open(path, flags);

      vi.spyOn(handle, "write").mockImplementation((async (buffer: Uint8Array) => ({
        bytesWritten: 0,
        buffer,
      })) as typeof handle.write);

      return handle;
    });

    const runtime = runtimeFor(guideStoreLayer);

    try {
      const store = await runtime.runPromise(GuideStore);
      const name = store.newDownload();
      const download = await runtime.runPromise(store.download({ store: storeDir }, name));

      try {
        await expect(download.write(Buffer.from("<tv></tv>", "utf8"))).rejects.toThrow(
          "The programme guide couldn't be saved. Check available disk space and try again.",
        );
        setLanguage({ locale: "de-DE", formats: "de-DE" });
        onTestFinished(() => setLanguage({ locale: "en-US", formats: "en-US" }));
        await expect(download.write(Buffer.from("<tv></tv>", "utf8"))).rejects.toThrow(
          "Der Programmführer konnte nicht gespeichert werden. Prüfe den freien Speicherplatz und versuch es erneut.",
        );
      } finally {
        await download.discard();
      }
    } finally {
      openSpy.mockRestore();
      await runtime.dispose();
    }
  });
});
