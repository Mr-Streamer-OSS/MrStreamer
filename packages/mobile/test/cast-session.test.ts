import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  encodeFrame,
  fromBase64,
  messageReader,
  NAMESPACE,
  payloadOf,
  toBase64,
} from "../cast/protocol.ts";
import {
  connectTv,
  type OpenChannels,
  type Payload,
  type TvConnection,
  type TvMedia,
  type TvStatus,
} from "../cast/session.ts";
import { store } from "../store.ts";

// The sender both phones share, against a fake TV on the other end of the channel. What each app
// adds around it is tested in the app.

const media: TvMedia = {
  address: "http://relay.invalid/token/0.mp4",
  contentType: "video/mp4",
  live: false,
  segments: null,
  title: "Estuary",
  from: 42,
  paused: false,
};

/** The TV's one media status, playing at 42 unless `status` says otherwise. */
const playing = (status: Partial<Payload> = {}) => ({
  mediaSessionId: 1,
  playerState: "PLAYING",
  currentTime: 42,
  ...status,
});

beforeEach(() => void vi.useFakeTimers());

afterEach(() => void vi.useRealTimers());

/** A TV that starts its player and LOADs, and answers nothing else. */
function fakeTv() {
  const channels: OpenChannels = new Map();
  const sent: Payload[] = [];
  const events: string[] = [];
  let channel = "";

  const says = (namespace: string, payload: Payload) =>
    channels.get(channel)?.read(
      encodeFrame({
        sourceId: namespace === NAMESPACE.media ? "t1" : "receiver-0",
        destinationId: "sender-0",
        namespace,
        payload: JSON.stringify(payload),
      }),
    );

  const native: TvConnection["native"] = {
    async connect(name) {
      channel = name;
      events.push("connect");
    },
    write(_channel, data) {
      for (const message of messageReader()(fromBase64(data)) ?? []) {
        const payload = payloadOf(message) as Payload;
        sent.push(payload);
        events.push(payload.type);
        const { requestId } = payload;

        if (payload.type === "LAUNCH") {
          queueMicrotask(() =>
            says(NAMESPACE.receiver, {
              type: "RECEIVER_STATUS",
              requestId,
              status: {
                applications: [{ appId: "CC1AD845", sessionId: "s1", transportId: "t1" }],
              },
            }),
          );
        } else if (payload.type === "LOAD") {
          queueMicrotask(() =>
            says(NAMESPACE.media, { type: "MEDIA_STATUS", requestId, status: [playing()] }),
          );
        }
      }
    },
    disconnect: () => void events.push("disconnect"),
  };

  return {
    sent,
    events,
    channels,
    says,
    connect: (around: Pick<TvConnection, "armStop" | "beforeLaunch"> = {}) =>
      connectTv(
        { id: "tv1", name: "Living Room TV", model: null },
        { native, channels, store, ...around },
      ),
    of: (type: string) => sent.filter((payload) => payload.type === type),
  };
}

async function loaded(given: Partial<TvMedia> = {}) {
  const tv = fakeTv();
  const link = await tv.connect();
  const statuses: TvStatus[] = [];

  const load = await link.load(
    { ...media, ...given },
    (status) => void statuses.push(status),
    new AbortController().signal,
  );

  return { tv, link, load, statuses };
}

it.each([
  ["left out", {}, null],
  ["not a number", { currentTime: null }, null],
  ["0", { currentTime: 0 }, 0],
  ["before the start", { currentTime: -1 }, 0],
])("gives the place of a status whose currentTime is %s", async (_which, at, time) => {
  const { tv, statuses } = await loaded();
  tv.says(NAMESPACE.media, {
    type: "MEDIA_STATUS",
    status: [{ mediaSessionId: 1, playerState: "PLAYING", ...at }],
  });
  expect(statuses.at(-1)).toEqual({ state: "playing", time, duration: null });
});

it.each([
  ["stopped", playing({ playerState: "IDLE", idleReason: "CANCELLED", currentTime: 0 })],
  ["stopped", playing({ playerState: "IDLE", idleReason: "INTERRUPTED", currentTime: 7 })],
  ["taken", playing({ mediaSessionId: 2, currentTime: 7 })],
])("gives no place for media %s on the TV, whatever it says", async (state, status) => {
  const { tv, statuses } = await loaded();
  tv.says(NAMESPACE.media, { type: "MEDIA_STATUS", status: [status] });
  expect(statuses.at(-1)).toEqual({ state, time: null, duration: null });
});

it("takes answers to a load's last 64 requests only, polls and commands alike", async () => {
  const { tv, load, statuses } = await loaded();

  /** Whether the answer to `request` still counts. */
  const counts = (request: Payload | undefined) => {
    const before = statuses.length;
    tv.says(NAMESPACE.media, {
      type: "MEDIA_STATUS",
      requestId: request?.["requestId"],
      status: [playing()],
    });

    return statuses.length > before;
  };

  // Something from the TV now and then, so its silence doesn't end the connection.
  for (let second = 0; second < 64; second++) {
    vi.advanceTimersByTime(1000);
    tv.says(NAMESPACE.heartbeat, { type: "PONG" });
  }

  const polls = tv.of("GET_STATUS");
  expect(polls).toHaveLength(64);
  expect(counts(polls[0])).toBe(true);
  load.pause();
  expect(counts(polls[0])).toBe(false);
  expect(counts(polls[1])).toBe(true);
  expect(counts(tv.of("PAUSE")[0])).toBe(true);
  vi.advanceTimersByTime(1000);
  expect(counts(polls[1])).toBe(false);
  expect(counts(polls[2])).toBe(true);
});

it.each([
  [-0.2, 0],
  [0.7, 0.7],
  [1.4, 1],
])("sets the TV's volume at %s as %s", async (asked, level) => {
  const tv = fakeTv();
  const link = await tv.connect();
  link.setVolume(asked);
  expect(tv.of("SET_VOLUME").map((payload) => payload["volume"])).toEqual([{ level }]);
});

it.each([
  ["playing, without a second line", {}, true, { metadataType: 0, title: "Estuary" }],
  [
    "paused, with one",
    { paused: true, subtitle: "2026" },
    false,
    { metadataType: 0, title: "Estuary", subtitle: "2026" },
  ],
])("loads media %s", async (_how, given, autoplay, metadata) => {
  const { tv } = await loaded(given);
  const load = tv.of("LOAD")[0]!;
  expect(load).toMatchObject({ autoplay, currentTime: 42 });
  expect((load["media"] as Payload)["metadata"]).toEqual(metadata);
});

it("starts the TV's player only once beforeLaunch is done, and closes when it refuses", async () => {
  const tv = fakeTv();
  await tv.connect({ beforeLaunch: async () => void tv.events.push("before") });
  expect(tv.events).toEqual(["connect", "CONNECT", "before", "LAUNCH", "CONNECT"]);

  const refusing = fakeTv();
  const refusal = new Error("refused");
  await expect(refusing.connect({ beforeLaunch: () => Promise.reject(refusal) })).rejects.toBe(
    refusal,
  );
  expect(refusing.events).toEqual(["connect", "CONNECT", "disconnect"]);
  expect(refusing.channels.size).toBe(0);
});

it("arms the message that stops the TV's player before the LOAD", async () => {
  const tv = fakeTv();
  const armed: string[] = [];

  const link = await tv.connect({
    armStop(_channel, data) {
      armed.push(data);
      tv.events.push("arm");
    },
  });

  await link.load(media, () => {}, new AbortController().signal);
  expect(tv.events.slice(-2)).toEqual(["arm", "LOAD"]);
  expect(armed).toEqual([
    toBase64(
      encodeFrame({
        sourceId: "sender-0",
        destinationId: "receiver-0",
        namespace: NAMESPACE.receiver,
        payload: '{"type":"STOP","sessionId":"s1","requestId":2147483647}',
      }),
    ),
  ]);
});
