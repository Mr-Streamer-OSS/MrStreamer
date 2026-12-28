// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

type Answer = { supported: boolean; smooth: boolean; powerEfficient: boolean };

/** The lists a window reports whose Chromium answers so: fresh, since they are made on import. */
async function decodersOf(answer: (type: string) => Answer) {
  const asked = vi.fn();
  vi.stubGlobal("MediaSource", { isTypeSupported: (type: string) => !/hvc1|flac/.test(type) });
  vi.stubGlobal("navigator", {
    mediaCapabilities: {
      decodingInfo: async ({ video }: { video: VideoConfiguration }) => {
        asked(video);

        return answer(video.contentType);
      },
    },
  });
  const lists = await import("../../src/renderer/src/player/decoders.ts");
  // The answers come after the lists are made.
  await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(4));
  await new Promise(setImmediate);

  return { ...lists, asked };
}

const hardware: Answer = { supported: true, smooth: true, powerEfficient: true };
const named = /vp9|av1/;

it("offers titles the VP9 and AV1 kinds hardware decodes in 4K at 60 frames", async () => {
  const { decoders, titleDecoders, asked } = await decodersOf((type) =>
    /vp09\.02|av01.*08"/.test(type) ? hardware : { ...hardware, powerEfficient: false },
  );

  expect(titleDecoders.filter((codec) => named.test(codec))).toEqual(["vp9-10bit", "av1"]);
  expect(asked).toHaveBeenCalledWith(
    expect.objectContaining({ width: 4096, height: 2160, framerate: 60 }),
  );
  // Live channels are never sent either.
  expect(decoders.filter((codec) => named.test(codec))).toEqual([]);
});

it.each(["supported", "smooth", "powerEfficient"])(
  "offers no VP9 or AV1 that isn't %s",
  async (missing) => {
    const { titleDecoders } = await decodersOf(() => ({ ...hardware, [missing]: false }));

    expect(titleDecoders).toContain("h264");
    expect(titleDecoders.filter((codec) => named.test(codec))).toEqual([]);
  },
);
