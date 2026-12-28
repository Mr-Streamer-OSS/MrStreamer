import { type } from "arktype";
import { isJsonObject, type JsonObject } from "@mrstreamer/contracts/json";
import { defined } from "@mrstreamer/core/defined";
import type { Store } from "../store.ts";
import {
  encodeFrame,
  MEDIA_RECEIVER,
  messageReader,
  NAMESPACE,
  numberOr,
  payloadOf,
  PLATFORM,
  SENDER,
  stateOf,
  TIMING,
  toBase64,
} from "./protocol.ts";

// The phones' open Cast sender: one connection to one TV, the media receiver on it, and what it
// plays. Each app finds the TV, opens the socket and serves the media from its own relay.

/** A TV on the local network, as it names itself. */
export interface Tv {
  readonly id: string;
  /** "Living Room TV". */
  readonly name: string;
  /** "Chromecast", "Google TV Streamer"; null when it doesn't say. */
  readonly model: string | null;
}

/** The TV's own volume, 0 to 1. */
export interface Volume {
  readonly level: number;
  readonly muted: boolean;
}

/** How what a TV plays stands, as it last said. */
export interface TvStatus {
  /**
   * "stopped": ended on the TV, by its remote or another sender; "taken": another sender's media
   * plays there now. Neither says where it got to.
   */
  readonly state: "loading" | "playing" | "paused" | "ended" | "failed" | "stopped" | "taken";
  /** Seconds into it; null when the TV didn't say. */
  readonly time: number | null;
  /** Its length in seconds; null for a channel or before the TV knows. */
  readonly duration: number | null;
}

/** What a load gives the TV. */
export interface TvMedia {
  /** The relay's address for it. */
  readonly address: string;
  readonly contentType: string;
  readonly live: boolean;
  /** The segment format of an HLS stream; null for a file. */
  readonly segments: "fmp4" | "ts" | null;
  readonly title: string;
  /** The line under the title, where the app sends one. */
  readonly subtitle?: string;
  /** Seconds to start a title from. */
  readonly from: number;
  readonly paused: boolean;
}

/** What one load plays, until it is stopped or the link goes. */
export interface TvLoaded {
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  /** Stops the TV's media; resolves once the TV answered or didn't in time. */
  stop(): Promise<void>;
}

/** The open connection to one TV with the media receiver running on it. */
export interface TvLink {
  readonly tv: Tv;
  readonly volume: Pick<Store<Volume | null>, "get" | "subscribe">;
  /** Sets the TV's level, from 0 to 1. */
  setVolume(level: number): void;
  /**
   * Loads `media`; rejects when the TV refuses it or doesn't answer, or at once when `signal`
   * aborts, after which a late answer's media is stopped.
   */
  load(media: TvMedia, status: (status: TvStatus) => void, signal: AbortSignal): Promise<TvLoaded>;
  /**
   * Stops the receiver and closes the connection, within a few seconds whatever the TV does. With
   * `stop` false, as when another sender's media now plays there, it only closes the connection.
   */
  close(stop?: boolean): Promise<void>;
  /**
   * Resolves when the link went on its own: "lost" when the connection failed or fell silent,
   * "stopped" when the TV ended it, as its remote or another sender's app does.
   */
  readonly lost: Promise<"lost" | "stopped">;
}

/** What a message on a namespace carries: a JSON object that names its type. */
export type Payload = JsonObject & { readonly type: string };

/** Each open channel's reader, by its name. */
export type OpenChannels = Map<string, { read: (bytes: Uint8Array) => void; closed: () => void }>;

/** An app's native side of its connections, and what it does around one. */
export interface TvConnection {
  readonly native: {
    /** Opens the TLS connection `channel` to TV `device`, by its id. */
    connect(channel: string, device: string): Promise<void>;
    /** Writes bytes, in base64, on the channel; nothing once it closed. */
    write(channel: string, data: string): void;
    disconnect(channel: string): void;
  };
  /** The app's open channels, which its native events reach. */
  readonly channels: OpenChannels;
  readonly store: <S>(initial: S) => Store<S>;
  /** Runs once the TV is reached, before its player starts; a rejection closes the connection. */
  readonly beforeLaunch?: () => Promise<void>;
  /** Given, before each LOAD, the message that stops the player, for native code to send. */
  readonly armStop?: (channel: string, data: string) => void;
}

/** How many of a load's last requests are remembered, so polling a TV for hours stays small. */
const REQUESTS_KEPT = 64;

/** The armed STOP's request: beyond any this connection asks, so its answer meets none. */
const ARMED_REQUEST = 2_147_483_647;

/** A message in base64, as the native side takes it. */
const frame = (to: string, namespace: string, payload: Payload) =>
  toBase64(
    encodeFrame({
      sourceId: SENDER,
      destinationId: to,
      namespace,
      payload: JSON.stringify(payload),
    }),
  );

let made = 0;

/**
 * Connects to `tv` and starts the media receiver on it. Rejects when it can't be reached or the
 * receiver doesn't start.
 */
export async function connectTv(
  tv: Tv,
  { native, channels, store, beforeLaunch, armStop }: TvConnection,
): Promise<TvLink> {
  const channel = `c${++made}`;
  const read = messageReader();
  let open = true;
  /** Closing in order: the receiver's answer to STOP is no loss. */
  let closing = false;
  let requests = 0;

  /** Each request waiting for its answer: told the answer, or failed when the channel goes. */
  const waiting = new Map<
    number,
    { answer: (payload: JsonObject) => void; fail: (cause: Error) => void }
  >();

  let transport: string | null = null;
  let session: string | null = null;

  /** The load whose statuses count: its media session once the LOAD named it, and its requests. */
  let media: {
    id: number | null;
    status: (status: TvStatus) => void;
    readonly requests: Set<number>;
    /** It finished or failed: the TV then has no media to name, which ends nothing more. */
    over: boolean;
  } | null = null;

  const volume = store<Volume | null>(null);
  let heard = Date.now();
  let lostNow!: (why: "lost" | "stopped") => void;
  const lost = new Promise<"lost" | "stopped">((resolve) => (lostNow = resolve));
  let timers: ReturnType<typeof setInterval>[] = [];

  const send = (to: string, namespace: string, payload: Payload) => {
    if (open) native.write(channel, frame(to, namespace, payload));
  };

  const ask = (to: string, namespace: string, payload: Payload, ms = TIMING.answer) => {
    const requestId = ++requests;

    return new Promise<JsonObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(requestId);
        reject(new Error("The TV didn't answer."));
      }, ms);

      waiting.set(requestId, {
        answer: (answer) => {
          clearTimeout(timer);
          resolve(answer);
        },
        fail: (cause) => {
          clearTimeout(timer);
          reject(cause);
        },
      });
      send(to, namespace, { ...payload, requestId });
    });
  };

  const end = (by: "us" | "lost" | "stopped") => {
    if (!open) return;
    open = false;

    for (const timer of timers) clearInterval(timer);
    timers = [];
    channels.delete(channel);
    native.disconnect(channel);

    // Nothing waiting can be answered any more.
    for (const { fail } of waiting.values()) fail(new Error("The TV went."));
    waiting.clear();

    // What the TV last said stands: where a title got to is kept for playing it again.
    if (by !== "us") lostNow(by);
  };

  const receiverStatus = (payload: JsonObject) => {
    const status = isJsonObject(payload["status"]) ? payload["status"] : {};
    const level = status["volume"];

    if (isJsonObject(level)) {
      volume.set({
        level: numberOr(level["level"], volume.get()?.level ?? 1),
        muted: level["muted"] === true,
      });
    }

    const applications = Array.isArray(status["applications"]) ? status["applications"] : null;

    if (!applications || transport === null) return;

    // Another sender started something else, or the TV's own remote stopped the receiver.
    const ours = applications.some(
      (app) =>
        isJsonObject(app) && app["sessionId"] === session && app["transportId"] === transport,
    );

    if (!ours && !closing) end("stopped");
  };

  /** `own` when it answers one of this load's requests, rather than the TV's own word. */
  const mediaStatus = (payload: JsonObject, own: boolean) => {
    const statuses = Array.isArray(payload["status"]) ? payload["status"] : [];

    const ids = statuses.map((status) =>
      isJsonObject(status) ? numberOr(status["mediaSessionId"], null) : null,
    );

    // Only once the LOAD's answer named this load's media, so a late word of the one before
    // can't end it. Another sender's load in its place ends it.
    if (!media || media.id === null) return;

    if (ids.length > 0 && !ids.includes(media.id)) {
      return media.status({ state: "taken", time: null, duration: null });
    }

    // Asked, the TV no longer names this load's media: it went unannounced, as the TV's remote
    // or another sender stopping it leaves an empty answer.
    if (own && ids.length === 0 && !media.over) {
      return media.status({ state: "stopped", time: null, duration: null });
    }

    for (const status of statuses) {
      if (!isJsonObject(status) || !media) continue;
      const id = numberOr(status["mediaSessionId"], null);

      if (id !== media.id) continue;
      const info = isJsonObject(status["media"]) ? status["media"] : {};
      const state = stateOf(status["playerState"], status["idleReason"]);

      // A TV that stopped says 0, which is not where the title got to.
      const time = state === "stopped" ? null : numberOr(status["currentTime"], null);

      if (state === "ended" || state === "failed") media.over = true;
      media.status({
        state,
        time: time === null ? null : Math.max(0, time),
        duration: numberOr(info["duration"], null),
      });
    }
  };

  channels.set(channel, {
    read(bytes) {
      const messages = read(bytes);

      if (!messages) return end("lost");
      heard = Date.now();

      for (const message of messages) {
        if (!open) return;
        const payload = payloadOf(message);

        if (message.namespace === NAMESPACE.heartbeat) {
          if (payload["type"] === "PING")
            send(message.sourceId, NAMESPACE.heartbeat, { type: "PONG" });
          continue;
        }

        if (message.namespace === NAMESPACE.connection) {
          if (payload["type"] === "CLOSE") end("stopped");
          continue;
        }

        const requestId = numberOr(payload["requestId"], 0);
        const answer = waiting.get(requestId);

        if (answer) {
          waiting.delete(requestId);
          answer.answer(payload);
        }

        if (payload["type"] === "RECEIVER_STATUS") receiverStatus(payload);
        // The TV's own word, or an answer to this load's requests; an answer to a load given up
        // or one before says nothing of this one.
        else if (
          payload["type"] === "MEDIA_STATUS" &&
          (requestId === 0 || media?.requests.has(requestId))
        ) {
          mediaStatus(payload, requestId !== 0);
        }
      }
    },
    closed: () => end("lost"),
  });

  try {
    await Promise.race([
      native.connect(channel, tv.id),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("The TV didn't answer.")), TIMING.connect),
      ),
    ]);
    send(PLATFORM, NAMESPACE.connection, { type: "CONNECT", origin: {} });
    timers.push(
      setInterval(() => {
        if (Date.now() - heard > TIMING.silence) return end("lost");
        send(PLATFORM, NAMESPACE.heartbeat, { type: "PING" });
      }, TIMING.ping),
    );

    if (beforeLaunch) {
      await beforeLaunch();

      if (!open) throw new Error("The TV went.");
    }

    const launched = await ask(
      PLATFORM,
      NAMESPACE.receiver,
      { type: "LAUNCH", appId: MEDIA_RECEIVER },
      TIMING.launch,
    );

    const status = isJsonObject(launched["status"]) ? launched["status"] : {};

    const app = (Array.isArray(status["applications"]) ? status["applications"] : []).find(
      (each): each is JsonObject => isJsonObject(each) && each["appId"] === MEDIA_RECEIVER,
    );

    if (
      launched["type"] !== "RECEIVER_STATUS" ||
      !type.keywords.string.root.allows(app?.["transportId"]) ||
      !type.keywords.string.root.allows(app["sessionId"])
    ) {
      throw new Error("The TV didn't start its player.");
    }

    transport = app["transportId"];
    session = app["sessionId"];
    send(transport, NAMESPACE.connection, { type: "CONNECT", origin: {} });
  } catch (cause) {
    end("us");
    throw cause;
  }

  const to = transport;

  const close = async (stop = true) => {
    if (!open || closing) return;
    closing = true;

    if (stop) {
      await ask(
        PLATFORM,
        NAMESPACE.receiver,
        { type: "STOP", sessionId: session },
        TIMING.close,
      ).catch(() => undefined);
    }

    send(to, NAMESPACE.connection, { type: "CLOSE" });
    send(PLATFORM, NAMESPACE.connection, { type: "CLOSE" });
    end("us");
  };

  return {
    tv,
    volume,
    setVolume(level) {
      send(PLATFORM, NAMESPACE.receiver, {
        type: "SET_VOLUME",
        volume: { level: Math.min(1, Math.max(0, level)) },
        requestId: ++requests,
      });

      // Cast keeps mute apart from the level: moving the level from the phone also unmutes.
      if (volume.get()?.muted) {
        send(PLATFORM, NAMESPACE.receiver, {
          type: "SET_VOLUME",
          volume: { muted: false },
          requestId: ++requests,
        });
      }
    },
    lost,
    close,
    async load(loaded, status, signal) {
      const mine: NonNullable<typeof media> = {
        id: null,
        status,
        requests: new Set(),
        over: false,
      };

      media = mine;

      if (open) {
        armStop?.(
          channel,
          frame(PLATFORM, NAMESPACE.receiver, {
            type: "STOP",
            sessionId: session,
            requestId: ARMED_REQUEST,
          }),
        );
      }

      const asked = ask(to, NAMESPACE.media, {
        type: "LOAD",
        sessionId: session,
        media: {
          contentId: loaded.address,
          contentUrl: loaded.address,
          contentType: loaded.contentType,
          streamType: loaded.live ? "LIVE" : "BUFFERED",
          ...(loaded.segments === "fmp4"
            ? { hlsSegmentFormat: "fmp4", hlsVideoSegmentFormat: "fmp4" }
            : loaded.segments === "ts"
              ? { hlsSegmentFormat: "ts", hlsVideoSegmentFormat: "mpeg2_ts" }
              : {}),
          metadata: {
            metadataType: 0,
            title: loaded.title,
            ...defined({ subtitle: loaded.subtitle }),
          },
        },
        autoplay: !loaded.paused,
        ...defined({ currentTime: loaded.live ? undefined : loaded.from }),
      });

      const firstOf = (answer: JsonObject) =>
        (Array.isArray(answer["status"]) ? answer["status"] : []).find(isJsonObject);

      const answer = await new Promise<JsonObject>((resolve, reject) => {
        const abort = () => {
          if (media === mine) media = null;
          reject(new Error("The load was given up."));
          // The TV may still start it: what it starts is stopped.
          void asked.then(
            (late) => {
              const id = numberOr(firstOf(late)?.["mediaSessionId"], null);

              if (id !== null) {
                send(to, NAMESPACE.media, {
                  type: "STOP",
                  mediaSessionId: id,
                  requestId: ++requests,
                });
              }
            },
            () => undefined,
          );
        };

        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
        asked.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      });

      const first = firstOf(answer);

      if (answer["type"] !== "MEDIA_STATUS" || !first) {
        if (media === mine) media = null;
        throw new Error("The TV couldn't play it.");
      }

      mine.id = numberOr(first["mediaSessionId"], null);
      mediaStatus(answer, true);

      /** Sends a request whose answer counts for this load, while it is among the last asked. */
      const request = (payload: Payload) => {
        if (mine.requests.size >= REQUESTS_KEPT)
          mine.requests.delete(mine.requests.values().next().value!);
        mine.requests.add(++requests);
        send(to, NAMESPACE.media, { ...payload, requestId: requests });
      };

      const poll = setInterval(() => {
        if (media !== mine) return clearInterval(poll);
        request({ type: "GET_STATUS" });
      }, TIMING.poll);

      timers.push(poll);

      const command = (payload: Payload) => {
        if (media === mine && mine.id !== null) request({ ...payload, mediaSessionId: mine.id });
      };

      return {
        play: () => command({ type: "PLAY" }),
        pause: () => command({ type: "PAUSE" }),
        seek: (seconds) => command({ type: "SEEK", currentTime: Math.max(0, seconds) }),
        async stop() {
          if (media !== mine) return;
          media = null;
          clearInterval(poll);

          if (mine.id === null || !open) return;
          await ask(
            to,
            NAMESPACE.media,
            { type: "STOP", mediaSessionId: mine.id },
            TIMING.close,
          ).catch(() => undefined);
        },
      };
    },
  };
}
