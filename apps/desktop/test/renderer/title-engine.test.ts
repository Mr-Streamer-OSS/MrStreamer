// @vitest-environment happy-dom
import "./support.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeEngine, type Engine } from "../../src/renderer/src/player/engine.ts";
import {
  titleEngine,
  type TitleEngine,
  type TitleRun,
} from "../../src/renderer/src/player/title-engine.ts";
import * as mp4 from "../../src/renderer/src/player/mp4.ts";

const run: TitleRun = {
  url: "http://127.0.0.1/title/fixture",
  start: 0,
  audio: null,
  subtitle: null,
  page: null,
  convertSound: false,
  paused: false,
  duration: 600,
};

const tracks = { codecs: "avc1.64001f", firstFragment: 0 };
let engine: TitleEngine | Engine | null = null;
let append: "ok" | "sync" | "async" = "ok";

class Buffer extends EventTarget {
  updating = false;
  timestampOffset = 0;
  buffered = { length: 1, start: () => 0, end: () => 10 };
  appendBuffer(_data: Uint8Array) {
    if (append === "sync") throw new DOMException("Local refusal", "InvalidStateError");
    queueMicrotask(() => this.dispatchEvent(new Event(append === "async" ? "error" : "updateend")));
  }
}

class Source extends EventTarget {
  static isTypeSupported = () => true;
  readyState = "open";
  duration = 0;
  constructor() {
    super();
    queueMicrotask(() => this.dispatchEvent(new Event("sourceopen")));
  }
  addSourceBuffer() {
    return new Buffer();
  }
  endOfStream() {}
}

beforeEach(() => {
  vi.useFakeTimers();
  append = "ok";
  vi.stubGlobal("MediaSource", Source);
  vi.stubGlobal("MediaError", {
    MEDIA_ERR_NETWORK: 2,
    MEDIA_ERR_DECODE: 3,
    MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(mp4, "readMp4Start").mockReturnValue(tracks);
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array([1])));
});

afterEach(() => {
  engine?.destroy();
  engine = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each(["sync", "async"] as const)("reports a %s append refusal as local media", async (mode) => {
  append = mode;
  engine = titleEngine(document.createElement("video"), run);
  await expect(engine.started).rejects.toMatchObject({ kind: "media" });
});

it("reports a source buffer creation refusal as local media", async () => {
  vi.spyOn(Source.prototype, "addSourceBuffer").mockImplementation(() => {
    throw new DOMException("Unsupported codec", "NotSupportedError");
  });
  engine = titleEngine(document.createElement("video"), run);
  await expect(engine.started).rejects.toMatchObject({ kind: "media" });
});

it("reports an incompatible codec as unsupported", async () => {
  vi.spyOn(Source, "isTypeSupported").mockReturnValue(false);
  engine = titleEngine(document.createElement("video"), run);
  await expect(engine.started).rejects.toMatchObject({ kind: "unsupported" });
});

it("keeps a malformed MP4 parser exception on the local media path", async () => {
  vi.mocked(mp4.readMp4Start).mockRestore();

  // Complete boxes whose final hdlr lacks its required fields. The actual parser rejects it.
  const box = (name: string, ...children: Uint8Array[]) => {
    const bytes = new Uint8Array(8 + children.reduce((size, child) => size + child.length, 0));
    new DataView(bytes.buffer).setUint32(0, bytes.length);
    bytes.set(new TextEncoder().encode(name), 4);
    let offset = 8;

    for (const child of children) {
      bytes.set(child, offset);
      offset += child.length;
    }

    return bytes;
  };

  const malformed = box(
    "moov",
    box(
      "trak",
      box("tkhd"),
      box("mdia", box("mdhd"), box("minf", box("stbl", box("stsd"))), box("hdlr")),
    ),
  );

  vi.stubGlobal("fetch", async () => new Response(malformed));
  engine = titleEngine(document.createElement("video"), run);
  await expect(engine.started).rejects.toMatchObject({ kind: "media" });
});

it.each(["fetch", "head", "body"] as const)(
  "reports a %s transport failure as network",
  async (phase) => {
    vi.stubGlobal("fetch", async () => {
      if (phase === "fetch") throw new TypeError("Transport lost");
      let reads = 0;

      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (phase === "body" && reads++ === 0) controller.enqueue(new Uint8Array([1]));
            else controller.error(new TypeError("Transport lost"));
          },
        }),
      );
    });

    if (phase === "head")
      vi.mocked(mp4.readMp4Start).mockReturnValue({ codecs: null, firstFragment: null });
    engine = titleEngine(document.createElement("video"), run);
    await expect(engine.started).rejects.toMatchObject({ kind: "network" });
  },
);

it.each([2, 3, 4])("classifies native code %s by its code in both engines", async (code) => {
  for (const title of [false, true]) {
    const video = document.createElement("video");
    engine = title ? titleEngine(video, run) : nativeEngine(video, run.url);
    Object.defineProperty(video, "error", { value: { code, message: "Same diagnostic text" } });
    video.dispatchEvent(new Event("error"));
    await expect(engine.started).rejects.toEqual({
      kind: code === 2 ? "network" : code === 4 ? "unsupported" : "media",
      detail: "Same diagnostic text",
    });
    engine.destroy();
    engine = null;
  }
});

it.each(["paused", "seeking", "buffering", "seek-between-ticks"] as const)(
  "counts clock progress, excluding %s time and jumps",
  async (held) => {
    let paused = false,
      seeking = false;

    const video = document.createElement("video");
    Object.defineProperties(video, {
      paused: { get: () => paused },
      seeking: { get: () => seeking },
      buffered: { get: () => ({ length: 1, start: () => 0, end: () => 1000 }) },
    });
    const title = titleEngine(video, run);
    engine = title;
    await vi.advanceTimersByTimeAsync(0);
    video.currentTime = 0.2;
    video.dispatchEvent(new Event("timeupdate"));
    await title.started;
    await vi.advanceTimersByTimeAsync(1000);
    const before = title.played();

    if (held === "paused") paused = true;

    if (held === "seeking") seeking = true;

    if (held === "seek-between-ticks") {
      await vi.advanceTimersByTimeAsync(500);
      video.dispatchEvent(new Event("seeking"));
      video.currentTime += 100;
      video.dispatchEvent(new Event("seeked"));
    }

    if (held !== "buffering" && held !== "seek-between-ticks") video.currentTime += 100;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(title.played()).toBe(before);

    paused = seeking = false;

    // Seek completion prevents its last jump from being credited on the first resumed tick.
    if (held === "seeking") video.dispatchEvent(new Event("seeked"));

    for (let second = 0; second < 30; second++) {
      video.currentTime += 1;
      await vi.advanceTimersByTimeAsync(1000);
    }

    expect(title.played() - before).toBeCloseTo(30_000);
  },
);

it("shifts video tfdt across split chunks while leaving audio tfdt and mdat untouched", () => {
  const box = (name: string, payload: Uint8Array) => {
    const out = new Uint8Array(8 + payload.length);
    new DataView(out.buffer).setUint32(0, out.length);

    for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
    out.set(payload, 8);

    return out;
  };

  const join = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((sum, each) => sum + each.length, 0));
    let at = 0;

    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }

    return out;
  };

  const trak = (id: number, handler: "vide" | "soun", timescale: number) => {
    const tkhd = new Uint8Array(24);
    new DataView(tkhd.buffer).setUint32(12, id);
    const mdhd = new Uint8Array(24);
    new DataView(mdhd.buffer).setUint32(12, timescale);
    const hdlr = new Uint8Array(12);

    for (let i = 0; i < 4; i++) hdlr[8 + i] = handler.charCodeAt(i);

    const avcC = new Uint8Array([1, 0x64, 0x00, 0x1f]);
    const entry = new Uint8Array(78 + 8 + avcC.length);
    entry.set(box("avcC", avcC), 78);

    const stsdPayload = join(
      new Uint8Array(8),
      handler === "vide" ? box("avc1", entry) : box("mp4a", new Uint8Array(28)),
    );

    return box(
      "trak",
      join(
        box("tkhd", tkhd),
        box(
          "mdia",
          join(
            box("mdhd", mdhd),
            box("hdlr", hdlr),
            box("minf", box("stbl", box("stsd", stsdPayload))),
          ),
        ),
      ),
    );
  };

  const trafV1 = (id: number, baseTime: bigint) => {
    const tfhd = new Uint8Array(8);
    new DataView(tfhd.buffer).setUint32(4, id);
    const tfdt = new Uint8Array(12);
    tfdt[0] = 1;
    new DataView(tfdt.buffer).setBigUint64(4, baseTime);

    return box("traf", join(box("tfhd", tfhd), box("tfdt", tfdt)));
  };

  const trafV0 = (id: number, baseTime: number) => {
    const tfhd = new Uint8Array(8);
    new DataView(tfhd.buffer).setUint32(4, id);
    const tfdt = new Uint8Array(8);
    new DataView(tfdt.buffer).setUint32(4, baseTime);

    return box("traf", join(box("tfhd", tfhd), box("tfdt", tfdt)));
  };

  const moov = box("moov", join(trak(1, "vide", 90_000), trak(2, "soun", 48_000)));
  const moof1 = box("moof", join(trafV1(1, 90_000n), trafV1(2, 48_000n)));
  const mdat1 = box("mdat", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  const moof2 = box("moof", join(trafV0(1, 180_000), trafV0(2, 96_000)));
  const stream = join(box("ftyp", new Uint8Array(8)), moov, moof1, mdat1, moof2);

  // Feed in odd 7-byte chunks so moov, moof and box headers split across reads.
  const shifter = mp4.createMp4VideoShift(1000);
  const parts: Uint8Array[] = [];

  for (let offset = 0; offset < stream.length; offset += 7) {
    parts.push(shifter.push(stream.subarray(offset, offset + 7)));
  }

  parts.push(shifter.flush());
  const shifted = join(...parts);
  expect(shifted.length).toBe(stream.length);

  // First fragment: video decode time shifted +1.0 s (1.0 -> 2.0 s).
  vi.mocked(mp4.readMp4Start).mockRestore();
  expect(mp4.readMp4Start(shifted)).toMatchObject({
    firstFragment: 2,
    hasVideo: true,
    hasAudio: true,
  });

  // Verify audio tfdt values stayed unchanged (48_000 and 96_000) and second video tfdt shifted (+90_000).
  const moof1At = stream.length - moof1.length - mdat1.length - moof2.length;
  const view = new DataView(shifted.buffer, shifted.byteOffset, shifted.byteLength);
  // Inside moof1: traf1(v1) is 44 bytes, traf2(v1) starts at moof1At + 8 + 44, its tfdt is after 8+16 bytes.
  const audio1Tfdt = view.getBigUint64(moof1At + 8 + 44 + 8 + 16 + 12);
  expect(audio1Tfdt).toBe(48_000n);
  const moof2At = stream.length - moof2.length;
  const video2Tfdt = view.getUint32(moof2At + 8 + 8 + 16 + 12);
  const audio2Tfdt = view.getUint32(moof2At + 8 + 40 + 8 + 16 + 12);
  expect(video2Tfdt).toBe(270_000);
  expect(audio2Tfdt).toBe(96_000);
});

it("applies packetAdvanceMs to timestampOffset only when video and audio are both present, and settles paused start=0 on loadeddata", async () => {
  const createdBuffers: Buffer[] = [];
  vi.spyOn(Source.prototype, "addSourceBuffer").mockImplementation(() => {
    const buffer = new Buffer();
    createdBuffers.push(buffer);

    return buffer;
  });
  vi.stubGlobal("HTMLMediaElement", { HAVE_CURRENT_DATA: 2 });
  vi.mocked(mp4.readMp4Start).mockReturnValue({
    codecs: "avc1.64001f,mp4a.40.2",
    firstFragment: 4,
    hasVideo: true,
    hasAudio: true,
  });
  vi.stubGlobal(
    "fetch",
    async () => new Response(new Uint8Array([1]), { headers: { "x-start": "4" } }),
  );

  const video = document.createElement("video");
  engine = titleEngine(video, { ...run, start: 0, paused: true, packetAdvanceMs: 1000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(createdBuffers.at(-1)?.timestampOffset).toBe(-1);

  // At start=0, currentTime=0 never fires seeked in Chromium; loadeddata must settle the paused run.
  video.dispatchEvent(new Event("loadeddata"));
  await expect(engine.started).resolves.toBeUndefined();
  engine.destroy();

  // Audio-only titles must not apply packetAdvanceMs to timestampOffset.
  vi.mocked(mp4.readMp4Start).mockReturnValue({
    codecs: "mp4a.40.2",
    firstFragment: 4,
    hasVideo: false,
    hasAudio: true,
  });
  engine = titleEngine(video, { ...run, start: 0, paused: true, packetAdvanceMs: 1000 });
  await vi.advanceTimersByTimeAsync(0);
  expect(createdBuffers.at(-1)?.timestampOffset).toBe(0);
});

it("passes malformed truncated tfhd/tfdt boxes through createMp4VideoShift without throwing", async () => {
  const { createMp4VideoShift } = await vi.importActual<
    typeof import("../../src/renderer/src/player/mp4.ts")
  >("../../src/renderer/src/player/mp4.ts");

  const box = (type: string, body: Uint8Array) => {
    const out = new Uint8Array(8 + body.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, out.length);

    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(body, 8);

    return out;
  };

  // Truncated tfhd (4 bytes) and v1 tfdt (8 bytes) inside moof must pass through without RangeError.
  const badTfhd = box("tfhd", new Uint8Array(4));
  const badTfdt = box("tfdt", new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0]));
  const trafBody = new Uint8Array(badTfhd.length + badTfdt.length);
  trafBody.set(badTfhd, 0);
  trafBody.set(badTfdt, badTfhd.length);
  const badMoof = box("moof", box("traf", trafBody));

  const shifter = createMp4VideoShift(1000);
  expect(() => shifter.push(badMoof)).not.toThrow();
  expect(shifter.push(new Uint8Array(0))).toEqual(new Uint8Array(0));
});

it("caps stability credit to elapsed time when the clock jumps or plays faster", async () => {
  const video = document.createElement("video");
  const title = titleEngine(video, run);
  engine = title;
  await vi.advanceTimersByTimeAsync(0);
  video.currentTime = 100;
  video.dispatchEvent(new Event("timeupdate"));
  await title.started;
  await vi.advanceTimersByTimeAsync(1000);
  expect(title.played()).toBe(1000);
});

it("cannot resume a destroyed title when its pending append completes", async () => {
  const buffer = new Buffer();
  vi.spyOn(buffer, "appendBuffer").mockImplementation(() => {});
  vi.spyOn(Source.prototype, "addSourceBuffer").mockReturnValue(buffer);
  const video = document.createElement("video");
  const play = vi.spyOn(video, "play");
  engine = titleEngine(video, { ...run, start: 42 });
  await vi.advanceTimersByTimeAsync(0);
  engine.destroy();
  video.currentTime = 80;
  buffer.dispatchEvent(new Event("updateend"));
  await vi.advanceTimersByTimeAsync(0);
  expect(video.currentTime).toBe(80);
  expect(play).not.toHaveBeenCalled();
});

it.each(["transport", "sync", "async"] as const)(
  "classifies %s failure after playback starts and reports it once",
  async (failure) => {
    let source!: ReadableStreamDefaultController<Uint8Array>;

    const feed = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
    });

    vi.stubGlobal("fetch", async () => new Response(feed));
    const video = document.createElement("video");
    engine = titleEngine(video, run);
    await vi.advanceTimersByTimeAsync(0);
    video.currentTime = 0.2;
    video.dispatchEvent(new Event("timeupdate"));
    await engine.started;
    const failed = vi.fn();
    engine.onFailure(failed);

    if (failure === "transport") source.error(new TypeError("Body reset"));
    else {
      append = failure;
      source.enqueue(new Uint8Array([2]));
    }

    await vi.advanceTimersByTimeAsync(0);
    expect(failed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: failure === "transport" ? "network" : "media" }),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(failed).toHaveBeenCalledTimes(1);
  },
);

describe("with the element's buffer full", () => {
  /** A playing title with two pieces to come, which its buffer refuses until `fits`. */
  async function playing(picture: "copy" | "convert" | "none" = "copy") {
    vi.stubGlobal("HTMLMediaElement", { HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3 });
    const state = { fits: false, ahead: 44, readyState: 4, paused: false, seeking: false };
    const taken: number[] = [];
    let tries = 0;
    const buffer = new Buffer();
    vi.spyOn(buffer, "appendBuffer").mockImplementation((data: Uint8Array) => {
      // The start of the stream, empty here, always fits.
      if (data.length > 0) {
        tries++;

        if (!state.fits) throw new DOMException("Full", "QuotaExceededError");
        taken.push(...data);
      }

      queueMicrotask(() => buffer.dispatchEvent(new Event("updateend")));
    });
    vi.spyOn(Source.prototype, "addSourceBuffer").mockReturnValue(buffer);
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    const cancelled = vi.fn();

    const body = new ReadableStream<Uint8Array>({
      start: (controller) => void (feed = controller),
      cancel: cancelled,
    });

    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(body, { headers: { "x-title-video": picture, "x-title-audio": "copy" } }),
    );
    const video = document.createElement("video");
    Object.defineProperties(video, {
      paused: { get: () => state.paused },
      seeking: { get: () => state.seeking },
      readyState: { get: () => state.readyState },
      buffered: {
        get: () => ({ length: 1, start: () => 0, end: () => video.currentTime + state.ahead }),
      },
    });
    const title = titleEngine(video, run);
    engine = title;
    await vi.advanceTimersByTimeAsync(0);

    const say = async (event: string) => {
      video.dispatchEvent(new Event(event));
      await vi.advanceTimersByTimeAsync(0);
    };

    /** The clock moves on a quarter of a second, as Chromium tells it. */
    const tick = async () => {
      video.currentTime += 0.25;
      await say("timeupdate");
    };

    await tick();
    await title.started;
    const failed = vi.fn();
    title.onFailure(failed);
    feed.enqueue(new Uint8Array([1]));
    feed.enqueue(new Uint8Array([2]));
    await vi.advanceTimersByTimeAsync(0);

    return { state, taken, tries: () => tries, say, tick, failed, cancelled, title };
  }

  const refused = expect.objectContaining({ kind: "media", rejectedTrack: "video" });

  it("waits until playback makes room, however long, and loses nothing", async () => {
    const { state, taken, tries, tick, failed } = await playing();
    const before = tries();
    // Paused, nothing moves: it doesn't ask again, and the title doesn't fail.
    state.paused = true;
    await vi.advanceTimersByTimeAsync(240_000);
    expect(tries()).toBe(before);
    state.paused = false;

    // Playing on through a long keyframe distance, still without room.
    for (let quarter = 0; quarter < 80; quarter++) {
      await vi.advanceTimersByTimeAsync(250);
      await tick();
    }

    expect(taken).toEqual([]);
    expect(failed).not.toHaveBeenCalled();
    state.fits = true;
    await tick();
    expect(taken).toEqual([1, 2]);
    expect(failed).not.toHaveBeenCalled();
  });

  it("asks again when the viewer seeks while paused", async () => {
    const { state, taken, say } = await playing();
    state.paused = state.seeking = state.fits = true;
    await say("seeking");
    expect(taken).toEqual([1, 2]);
  });

  it("doesn't give up on a skip into the last second of what is here", async () => {
    const { state, taken, say, tick, failed } = await playing();
    state.seeking = true;
    state.readyState = 1;
    state.ahead = 0.7;
    await say("seeking");
    // A slow computer decodes up to there for a while.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(failed).not.toHaveBeenCalled();
    state.seeking = false;
    state.readyState = 4;
    state.fits = true;
    await tick();
    expect(taken).toEqual([1, 2]);
  });

  it("gives the picture up at once when everything that fits has played", async () => {
    const { state, say, tick, failed } = await playing();
    state.ahead = 0.1;
    await tick();
    expect(failed).not.toHaveBeenCalled();
    state.readyState = 2;
    await say("waiting");
    expect(failed).toHaveBeenCalledExactlyOnceWith(refused);
  });

  it.each([false, true])(
    "gives the picture up at once when the position asked for doesn't fit, paused: %s",
    async (paused) => {
      const { state, say, failed } = await playing();
      state.paused = paused;
      state.seeking = true;
      state.readyState = 1;
      // What is here ends four seconds before it.
      state.ahead = -4;
      await say("seeking");
      expect(failed).toHaveBeenCalledExactlyOnceWith(refused);
    },
  );

  // So close to the end of what is here that decoding the picture takes what follows.
  it.each([false, true])(
    "gives the picture up when a seek never finishes, paused: %s",
    async (paused) => {
      const { state, say, failed } = await playing();
      await vi.advanceTimersByTimeAsync(5000);
      state.paused = paused;
      state.seeking = true;
      state.readyState = 1;
      state.ahead = 0.02;
      // Each seek gets the whole time.
      await say("seeking");
      await vi.advanceTimersByTimeAsync(19_000);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(failed).toHaveBeenCalledExactlyOnceWith(refused);
    },
  );

  it("sits out a hitch with plenty left to play", async () => {
    const { state, taken, say, tick, failed } = await playing();
    state.readyState = 2;
    await say("waiting");
    await vi.advanceTimersByTimeAsync(5000);
    state.readyState = 4;
    await tick();
    await vi.advanceTimersByTimeAsync(5000);
    expect(failed).not.toHaveBeenCalled();
    state.fits = true;
    await tick();
    expect(taken).toEqual([1, 2]);
  });

  it("gives the picture up when its clock stands still, but not for waking up", async () => {
    const { state, say, failed } = await playing();
    // Chromium can stop with a second or two left, which it can't decode without what follows.
    state.ahead = 1.5;
    state.readyState = 2;
    await say("waiting");
    await vi.advanceTimersByTimeAsync(3000);
    vi.setSystemTime(Date.now() + 8 * 3_600_000);
    await vi.advanceTimersByTimeAsync(4000);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(failed).toHaveBeenCalledExactlyOnceWith(refused);
  });

  // Copied sound has a limit of its own, and is the only one left to convert.
  it.each(["convert", "none"] as const)(
    "leaves the sound to blame when the picture's delivery is %s",
    async (picture) => {
      const { state, say, failed } = await playing(picture);
      state.ahead = 0.1;
      state.readyState = 2;
      await say("waiting");
      expect(failed).toHaveBeenCalledOnce();
      expect(failed.mock.calls[0]?.[0]).toMatchObject({ kind: "media", audio: "copy" });
      expect(failed.mock.calls[0]?.[0]).not.toHaveProperty("rejectedTrack");
    },
  );

  it("ends the wait when the title closes", async () => {
    const { state, taken, tick, failed, cancelled, title } = await playing();
    title.destroy();
    expect(vi.getTimerCount()).toBe(0);
    state.fits = true;
    await tick();
    expect(taken).toEqual([]);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(failed).not.toHaveBeenCalled();
  });
});

it("cancels a pending body read on close without a playback failure", async () => {
  const cancelled = vi.fn();
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({ cancel: cancelled })));
  const video = document.createElement("video");
  engine = titleEngine(video, run);
  await vi.advanceTimersByTimeAsync(0);
  video.currentTime = 0.2;
  video.dispatchEvent(new Event("timeupdate"));
  await engine.started;
  const failed = vi.fn();
  engine.onFailure(failed);
  engine.destroy();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(cancelled).toHaveBeenCalledOnce();
  expect(failed).not.toHaveBeenCalled();
});

it.each(["avc1.64001f", "vp09.02.51.10", "av01.0.13M.10"])(
  "identifies a refusal of copied %s and forwards conversion to subsequent runs",
  async (codecs) => {
    let requested = "";
    vi.mocked(mp4.readMp4Start).mockReturnValue({ ...tracks, codecs });
    vi.stubGlobal("fetch", async (url: string) => {
      requested = url;

      return new Response(new Uint8Array([1]), {
        headers: { "x-title-video": "copy", "x-title-audio": "copy" },
      });
    });
    vi.spyOn(Source, "isTypeSupported").mockReturnValue(false);
    engine = titleEngine(document.createElement("video"), { ...run, rejectedCopy: true });
    await expect(engine.started).rejects.toMatchObject({
      kind: "unsupported",
      video: "copy",
      audio: "copy",
      rejectedTrack: "video",
    });
    expect(new URL(requested).searchParams.get("picture")).toBe("convert");
  },
);

it.each([
  ["vp09.02.51.10,mp4a.40.2", "video"],
  ["av01.0.13M.10,mp4a.40.2", "video"],
  ["avc1.64001f,mp4a.40.2", undefined],
])("blames the picture for damage in copied %s: %s", async (codecs, rejectedTrack) => {
  vi.mocked(mp4.readMp4Start).mockReturnValue({ ...tracks, codecs });
  const video = document.createElement("video");
  engine = titleEngine(video, run);
  await vi.advanceTimersByTimeAsync(0);
  video.currentTime = 0.2;
  video.dispatchEvent(new Event("timeupdate"));
  await engine.started;
  const failed = vi.fn();
  engine.onFailure(failed);
  Object.defineProperty(video, "error", { value: { code: 3, message: "Decode error" } });
  video.dispatchEvent(new Event("error"));
  expect(failed.mock.calls[0]?.[0]?.rejectedTrack).toBe(rejectedTrack);
});

it("retains delivery facts on a rejection after playback started", async () => {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(new Uint8Array([1]), {
        headers: { "x-title-video": "copy", "x-title-audio": "convert" },
      }),
  );
  const video = document.createElement("video");
  const title = titleEngine(video, run);
  engine = title;
  await vi.advanceTimersByTimeAsync(0);
  video.currentTime = 0.2;
  video.dispatchEvent(new Event("timeupdate"));
  await title.started;
  const failed = vi.fn();
  title.onFailure(failed);
  Object.defineProperty(video, "error", { value: { code: 3, message: "Local refusal" } });
  video.dispatchEvent(new Event("error"));
  expect(failed).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "media", video: "copy", audio: "convert" }),
  );
});

it.each([
  { end: 10, wake: "play" },
  { end: 50, wake: "play" },
  { end: 60, wake: "play" },
  { end: 50, wake: "readiness" },
  { end: 60, wake: "readiness" },
  { end: 100, wake: "seek" },
])(
  "holds paused reads at $end seconds, wakes on $wake, and cancels while held",
  async ({ end, wake }) => {
    vi.stubGlobal("HTMLMediaElement", { HAVE_CURRENT_DATA: 2 });
    let paused = true;
    let readyState = 2;
    let seeking = false;
    let reads = 0;
    const cancelled = vi.fn();
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (reads >= 4) return new Promise<void>(() => {});
                reads++;
                // Pause again after one resumed read, rather than producing an unbounded mock stream.
                paused = true;
                readyState = 2;
                seeking = false;
                controller.enqueue(new Uint8Array([1]));
              },
              cancel: cancelled,
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const video = document.createElement("video");
    Object.defineProperties(video, {
      paused: { get: () => paused },
      seeking: { get: () => seeking },
      readyState: { get: () => readyState },
      buffered: { get: () => ({ length: 1, start: () => 0, end: () => end }) },
    });
    const title = titleEngine(video, { ...run, paused: true });
    engine = title;
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(0);

    if (wake === "play") {
      paused = false;
      video.dispatchEvent(new Event("play"));
      await vi.advanceTimersByTimeAsync(0);
    } else if (wake === "seek") {
      expect(title.seekWithin(5)).toBe(true);
      seeking = true;
      readyState = 1;
      video.dispatchEvent(new Event("seeking"));
      await vi.advanceTimersByTimeAsync(0);
    } else {
      // Eviction can remove the current picture without Play, seeking or a clock update.
      readyState = 1;
      await vi.advanceTimersByTimeAsync(1000);
    }

    if (end === 60 && wake === "play") {
      expect(reads).toBe(0);
      video.currentTime = 10;
      video.dispatchEvent(new Event("timeupdate"));
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toBe(0);
      video.currentTime = 21;
      video.dispatchEvent(new Event("timeupdate"));
      await vi.advanceTimersByTimeAsync(0);
    }

    expect(reads).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads).toBe(1);
    engine.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelled).toHaveBeenCalledOnce();
  },
);
