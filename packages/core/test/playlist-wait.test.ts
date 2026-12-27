import { waitForPlaylist, type PlaylistReading } from "@mrstreamer/core/playlist/m3u";
import { describe, expect, it, vi } from "vitest";

function started() {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const read: PlaylistReading<string> = { stop: new AbortController(), promise, waiting: 0 };
  /** Whether the download had stopped, at each release. */
  const released: boolean[] = [];
  const release = () => void released.push(read.stop.signal.aborted);

  return { read, resolve, reject, release, released };
}

describe("waiting on a shared playlist download", () => {
  it("lets one call leave with its own reason while the others get the playlist", async () => {
    const { read, resolve, release, released } = started();
    const leaving = new AbortController();
    const left = waitForPlaylist(read, leaving.signal, release);
    const stays = waitForPlaylist(read, new AbortController().signal, release);
    leaving.abort("gone");

    await expect(left).rejects.toBe("gone");
    expect(released).toEqual([]);
    expect(read.stop.signal.aborted).toBe(false);

    resolve("playlist");
    await expect(stays).resolves.toBe("playlist");
  });

  it("releases the download, then stops it, once the last call leaves", async () => {
    const { read, release, released } = started();
    const callers = [new AbortController(), new AbortController()];
    const waits = callers.map(({ signal }) => waitForPlaylist(read, signal, release));
    const settled = Promise.allSettled(waits);

    for (const caller of callers) caller.abort("gone");

    await expect(settled).resolves.toEqual([
      { status: "rejected", reason: "gone" },
      { status: "rejected", reason: "gone" },
    ]);
    expect(released).toEqual([false]);
    expect(read.stop.signal.aborted).toBe(true);
  });

  it("keeps downloading for a call that has no signal", async () => {
    const { read, resolve, release } = started();
    const leaving = new AbortController();
    const stays = waitForPlaylist(read, undefined, release);
    const left = waitForPlaylist(read, leaving.signal, release);
    leaving.abort("gone");

    await expect(left).rejects.toBe("gone");
    expect(read.stop.signal.aborted).toBe(false);

    resolve("playlist");
    await expect(stays).resolves.toBe("playlist");
  });

  it("ignores a signal that aborts after the download settled", async () => {
    const { read, reject, release, released } = started();
    const late = new AbortController();
    const removed = vi.spyOn(late.signal, "removeEventListener");
    const failed = waitForPlaylist(read, late.signal, release);
    reject(new Error("lost"));

    await expect(failed).rejects.toThrow("lost");
    await vi.waitFor(() => expect(removed).toHaveBeenCalledOnce());
    late.abort();

    expect(released).toEqual([]);
    expect(read.stop.signal.aborted).toBe(false);
  });
});
