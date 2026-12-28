import { isCallable } from "../../../../../../packages/contracts/src/callable.ts";
import { type as arkType } from "arktype";
import { lazy } from "@mrstreamer/contracts/lazy";
import type { PESPrivateData } from "mpegts.js/d.ts/src/demux/pes-private-data";
import type { AnalyticsPlaybackState, PlaybackDiagnostic } from "@mrstreamer/contracts/analytics";
import { observeMediaPlayback } from "./analytics.ts";
import { attachSound } from "./sound.ts";
// Playback engines behind one interface, so the rest of the UI only ever talks to `Engine`. The
// main process delivers each stream in codecs these engines decode; see src/main/playback.
import type { default as Hls, ErrorData } from "hls.js";
import type { PlaybackFailureSelector } from "@mrstreamer/contracts/ipc";
import type mpegts from "mpegts.js";
import type { StreamFormat } from "@mrstreamer/contracts/playback";
import { t } from "@mrstreamer/core/i18n";
import type { EngineTracks, SoundChoice } from "./hls-tracks.ts";
import { defined } from "@mrstreamer/core/defined";
import { STALL_TIMEOUT_MS, START_TIMEOUT_MS } from "@mrstreamer/core/playback";

/** The picture may run this far behind the newest data before it jumps forward. */
const LIVE_MAX_LATENCY_S = 8;

/** How much buffer a jump forward keeps, against the next network hiccup. */
const LIVE_KEEP_BUFFER_S = 3;

/** A clock that stands still this long while it should move is worth a word to the viewer. */
const WAITING_MS = 3000;

/** How often a stream that has not started yet is looked at, besides the watchdog's own look. */
const START_LOOK_MS = 25;

/**
 * A clock that ran this long without a break, up to now, runs. The look that saw it begin doesn't
 * count: that may have been a jump. A sound output takes its first 20 to 40 ms at once and may only
 * then begin to play, so less says nothing.
 */
const RUNS_S = 0.04;

/** This much has to wait beyond the clock, so a stream of a few pictures is no start. */
const START_AHEAD_S = 0.25;

/**
 * The opening burst is over once this many looks in a row brought no more than this beyond real time.
 * mpegts.js hands on what arrives in pieces an eighth of a second apart, which the looks outlast.
 */
const BURST_LOOKS = 8;
const BURST_S = 0.25;

/** This much buffered media without the clock starting means the stream cannot be decoded. */
const UNPLAYABLE_BUFFER_S = 4;

/** Decoders that got some of it have this long to be ready to play. */
const DECODE_MS = 1000;

/**
 * And the whole opening has this long from then on, whatever comes and goes meanwhile: a sound
 * output that sleeps holds the clock for seconds, and so does a jump on a busy computer.
 */
const OPENING_MS = 6000;

/**
 * A clock that stands still this long while that much media waits beyond it means the stream's
 * timing is broken, as with frames that lack timestamps: data arrives but cannot be played.
 */
const BROKEN_TIMING_STALL_MS = 4000;

/** The optional libraries, loaded on first use (see `createEngine`). */
type HlsJs = typeof Hls;

type MpegtsJs = typeof mpegts;

export type EngineName = "mpegts.js" | "hls.js" | "native";

export interface EngineError {
  readonly diagnosticReason?: PlaybackDiagnostic["diagnostic_reason"];
  /**
   * `network`: data stopped arriving. `media`: decoding failed. `unsupported`: a codec the engine
   * cannot play. `wrong-container`: not the format this engine reads at all, so another engine may.
   */
  readonly kind: "network" | "media" | "unsupported" | "wrong-container";
  readonly detail: string;
  /** HLS transport context, captured before teardown. Never contains an upstream address. */
  readonly failure?: PlaybackFailureSelector;
}

const EngineFailure = lazy(() =>
  arkType({
    kind: "'network' | 'media' | 'unsupported' | 'wrong-container'",
    detail: "string",
  }).narrow((value) => !isCallable(value)),
);

const PrivatePacket = lazy(() =>
  arkType({ pid: "number | number.NaN", data: arkType.instanceOf(Uint8Array) }).narrow(
    (value) => !isCallable(value),
  ),
);

const Timestamp = lazy(() => arkType("number | number.NaN"));

export function isEngineError(value: unknown): value is EngineError {
  return EngineFailure().allows(value);
}

/** What is known about the playing stream. Fields are null when the engine cannot tell. */
export interface StreamInfo {
  readonly width: number | null;
  readonly height: number | null;
  readonly fps: number | null;
  readonly videoCodec: string | null;
  readonly audioCodec: string | null;
  readonly audioChannels: number | null;
}

/** One stream playing in a video element. Create one per stream. */
export interface Engine {
  onPlayback?(listener: (state: AnalyticsPlaybackState) => void): void;
  readonly name: EngineName;
  /** Resolves when the first frame (or for radio, the first audio) plays. Rejects with an `EngineError`. */
  readonly started: Promise<void>;
  /** Called at most once, when playback breaks after it started. */
  onFailure(listener: (error: EngineError) => void): void;
  /**
   * Called at most once, when a stream that ends (see `createEngine`) played to its end, or for as
   * long as it lasts. A live stream never does: the end of its data is a break.
   */
  onEnded(listener: () => void): void;
  /**
   * How long the stream has played so far, in milliseconds: only time its clock moved, so none
   * spent paused or waiting for data.
   */
  played(): number;
  /**
   * Hears when the clock has stood still for a few seconds though the stream should play, and
   * when it moves again. That is well before a standstill counts as a failure.
   */
  onWaiting(listener: (waiting: boolean) => void): void;
  /**
   * Hears each private data packet of the stream, as teletext, DVB subtitles and copied captions
   * travel, with its time on the element's clock in seconds. Only MPEG-TS streams have them.
   */
  onPrivateData(listener: (pid: number, data: Uint8Array, at: number) => void): void;
  /**
   * The stream's sound and subtitle tracks, where the engine reads and switches them itself: an
   * HLS stream declares them in playlists only its player sees whole. Null otherwise: the main
   * process reads an MPEG-TS channel's tracks from its program table, and Chromium's own player
   * offers none to choose from, so a stream it plays shows no Sound or CC.
   */
  readonly tracks: EngineTracks | null;
  /**
   * Holds an HLS stream's quality at the variant whose playlist is at `variant`, from the next
   * segment on, or with null lets the engine pick again. A variant this player can't decode fails
   * as unsupported rather than leaving another in its place. Engines without qualities ignore it.
   */
  fix?(variant: string | null): void;
  /** Notifies when MPEG-TS demuxing confirms the stream has no video track (audio-only radio). */
  onAudioOnly?(listener: () => void): void;
  /** Updates whether this route permits earlier sound on its active sound chain attachment. */
  setSoundSupported?(supported: boolean): void;
  info(): StreamInfo;
  /** Stops playback, closes the connection and frees the video element. */
  destroy(): void;
}

/**
 * An engine for a stream in `format`. `sound` is the sound to start with where the engine picks
 * it: the main process picked it already for the streams it reads. `ends` is the milliseconds a
 * stream that ends lasts, as a catch-up recording does: it is over once it played that long, or
 * at the end of what arrived when its data stops first, which the engine says, where a live
 * stream's stopping data is a break. Null for a live stream.
 */
export function createEngine(
  format: StreamFormat,
  video: HTMLVideoElement,
  url: string,
  sound: SoundChoice,
  ends: number | null = null,
  replay = false,
  packetAdvanceMs = 0,
): Engine {
  return loadingEngine(format, video, async () => {
    if (format === "mpegts") {
      const { default: mpegts } = await import("mpegts.js");

      return () => mpegtsEngine(mpegts, video, url, ends, replay, packetAdvanceMs);
    }

    try {
      const { default: Hls } = await import("hls.js");

      if (Hls.isSupported()) {
        const { hlsTracks } = await import("./hls-tracks.ts");

        return () => hlsEngine(Hls, hlsTracks, video, url, sound, ends);
      }
    } catch {
      // A missing optional chunk must still allow the browser's own HLS playback.
    }

    return () => nativeEngine(video, url, ends, { kind: "hls", requestId: null });
  });
}

/** Keeps the public handle usable while optional libraries load. Destroy wins before creation. */
function loadingEngine(
  format: StreamFormat,
  video: HTMLVideoElement,
  load: () => Promise<() => Engine>,
): Engine {
  let current: Engine | null = null;
  let destroyed = false;
  const pending: ((engine: Engine) => void)[] = [];
  const { promise: started, resolve, reject } = Promise.withResolvers<void>();
  started.catch(() => {});

  const forward = (action: (engine: Engine) => void): void => {
    if (destroyed) return;

    if (current) action(current);
    else pending.push(action);
  };

  const tracks: EngineTracks = {
    onChange: (listener) => forward((engine) => engine.tracks?.onChange(listener)),
    setAudio: (id) => forward((engine) => engine.tracks?.setAudio(id)),
    setSubtitle: (track) => forward((engine) => engine.tracks?.setSubtitle(track)),
    onLine: (listener) => forward((engine) => engine.tracks?.onLine(listener)),
    onSubtitleLoaded: (listener) => forward((engine) => engine.tracks?.onSubtitleLoaded(listener)),
    onSubtitleUnavailable: (listener) =>
      forward((engine) => engine.tracks?.onSubtitleUnavailable(listener)),
    onSubtitleAvailable: (listener, language, known) =>
      forward((engine) => engine.tracks?.onSubtitleAvailable(listener, language, known)),
  };

  void load()
    .then((create) => {
      if (destroyed) return;
      current = create();

      for (const action of pending.splice(0)) forward(action);
      void current.started.then(resolve, reject);
    })
    .catch(() =>
      reject({
        kind: "unsupported",
        detail: t("The stream could not be decoded."),
      } satisfies EngineError),
    );

  return {
    get name() {
      return current?.name ?? (format === "mpegts" ? "mpegts.js" : "hls.js");
    },
    started,
    onPlayback: (listener) => forward((engine) => engine.onPlayback?.(listener)),
    onFailure: (listener) => forward((engine) => engine.onFailure(listener)),
    onEnded: (listener) => forward((engine) => engine.onEnded(listener)),
    played: () => current?.played() ?? 0,
    onWaiting: (listener) => forward((engine) => engine.onWaiting(listener)),
    onPrivateData: (listener) => forward((engine) => engine.onPrivateData(listener)),
    get tracks() {
      return current ? current.tracks : format === "hls" ? tracks : null;
    },
    fix: (variant) => forward((engine) => engine.fix?.(variant)),
    onAudioOnly: (listener) => forward((engine) => engine.onAudioOnly?.(listener)),
    setSoundSupported: (supported) => forward((engine) => engine.setSoundSupported?.(supported)),
    info: () => current?.info() ?? elementInfo(video),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      pending.length = 0;
      reject({ kind: "network", detail: "Stopped." } satisfies EngineError);
      current?.destroy();
    },
  };
}

function mpegtsEngine(
  mpegts: MpegtsJs,
  video: HTMLVideoElement,
  url: string,
  ends: number | null,
  replay: boolean,
  packetAdvanceMs: number,
): Engine {
  if (!mpegts.getFeatureList().mseLivePlayback) {
    return failedEngine("mpegts.js", video, {
      kind: "unsupported",
      detail: t("This system cannot play MPEG-TS live streams."),
    });
  }

  const player = mpegts.createPlayer(
    { type: "mpegts", isLive: true, url },
    {
      enableWorker: true,
      lazyLoad: false,
      autoCleanupSourceBuffer: true,
      // Providers send a burst of buffered seconds when a stream opens, and a stall can leave the
      // picture behind live. Jump forward when that exceeds the maximum, keeping some buffer,
      // rather than play faster: a faster rate is audible and visible for half a minute. A
      // recording plays every second it has, however far ahead the data is.
      liveBufferLatencyChasing: ends === null && !replay,
      liveBufferLatencyMaxLatency: LIVE_MAX_LATENCY_S,
      liveBufferLatencyMinRemain: LIVE_KEEP_BUFFER_S,
    },
  );

  const life = lifecycle(
    video,
    () => {
      player.pause();
      player.unload();
      player.detachMediaElement();
      player.destroy();
    },
    ends,
    undefined,
    packetAdvanceMs,
  );

  player.on(
    mpegts.Events.ERROR,
    (
      type: MpegtsJs["ErrorTypes"][keyof MpegtsJs["ErrorTypes"]],
      detail: MpegtsJs["ErrorDetails"][keyof MpegtsJs["ErrorDetails"]],
      info?: mpegts.LoaderErrorMessage,
    ) => {
      life.fail(mpegtsError(mpegts, type, detail, info));
    },
  );
  // A recording's end plays out what arrived, and the element says when it is over.
  player.on(mpegts.Events.LOADING_COMPLETE, () => {
    if (ends === null) life.fail({ kind: "network", detail: t("The provider ended the stream.") });
  });

  let privateData: ((pid: number, data: Uint8Array, at: number) => void) | null = null;
  let audioOnlyListener: (() => void) | null = null;
  let audioOnly = false;
  // mpegts.js reports hasVideo once PAT/PMT is parsed; clear packet advance on audio-only radio.
  player.on(mpegts.Events.MEDIA_INFO, (media: mpegts.MSEPlayerMediaInfo) => {
    if (media.hasVideo !== false || audioOnly) return;
    audioOnly = true;
    life.clearPacketAdvance();
    audioOnlyListener?.();
  });
  // mpegts.js times private data in milliseconds on the timeline it gives the element.
  player.on(mpegts.Events.PES_PRIVATE_DATA_ARRIVED, (packet: PESPrivateData) => {
    if (!privateData || !PrivatePacket().allows(packet)) return;
    const { pid, data, pts, nearest_pts } = packet;
    const at = Timestamp().allows(pts) ? pts : nearest_pts;

    if (Timestamp().allows(at)) {
      privateData(pid, data, at / 1000);
    }
  });
  player.attachMediaElement(video);
  player.load();
  void Promise.resolve(player.play()).catch(() => {});

  return {
    name: "mpegts.js",
    ...life.handle,
    onPrivateData(listener) {
      privateData = listener;
    },
    onAudioOnly(listener) {
      audioOnlyListener = listener;

      if (audioOnly) listener();
    },
    tracks: null,
    info() {
      // createPlayer returns the base Player type; for MSE playback mediaInfo carries codec details.
      const media: mpegts.MSEPlayerMediaInfo = player.mediaInfo;

      return {
        ...elementInfo(video),
        fps: numberOr(media.fps),
        videoCodec: media.videoCodec || null,
        audioCodec: media.audioCodec || null,
        audioChannels: numberOr(media["audioChannelCount"]),
      };
    },
  };
}

function mpegtsError(
  mpegts: MpegtsJs,
  type: MpegtsJs["ErrorTypes"][keyof MpegtsJs["ErrorTypes"]],
  detail: MpegtsJs["ErrorDetails"][keyof MpegtsJs["ErrorDetails"]],
  info?: mpegts.LoaderErrorMessage,
): EngineError {
  const message = arkType({ msg: "string" }).allows(info) ? info.msg : String(detail);

  if (type === mpegts.ErrorTypes.NETWORK_ERROR) return { kind: "network", detail: message };

  if (detail === mpegts.ErrorDetails.MEDIA_FORMAT_UNSUPPORTED)
    return { kind: "wrong-container", detail: message };

  if (detail === mpegts.ErrorDetails.MEDIA_CODEC_UNSUPPORTED)
    return { kind: "unsupported", detail: message };

  return { kind: "media", detail: message };
}

function hlsEngine(
  Hls: HlsJs,
  hlsTracks: typeof import("./hls-tracks.ts").hlsTracks,
  video: HTMLVideoElement,
  url: string,
  sound: SoundChoice,
  ends: number | null,
): Engine {
  // hls.js puts no subtitles on the element by itself: their lines go to the player as events,
  // only for the track the viewer chose (see ./hls-tracks.ts). A recording plays from its first
  // segment, also when its playlist names no end yet, as one still being recorded or a provider's
  // sliding archive does: hls.js would otherwise start such a playlist near its newest segment, as
  // live. It doesn't chase that edge afterwards either way.
  const hls = new Hls({
    enableWorker: true,
    renderTextTracksNatively: false,
    ...(ends === null ? { autoStartLoad: false } : { startPosition: 0 }),
  });

  const tracks = hlsTracks(hls, video, sound);
  let released = false;
  let supportTimer: ReturnType<typeof setTimeout> | undefined;
  // While a recording shares the stream, the main process sends only the variant it holds, which
  // `fix` names by its playlist's address. Once the levels are listed, `follow` holds it, or
  // with null lets hls.js pick again.
  let fixed: string | null = null;
  let follow: (() => void) | null = null;
  let loading = false;

  /** Starts loading once: at `level`, else where hls.js would. */
  const load = (level?: number) => {
    if (loading) return;

    if (level !== undefined) hls.startLevel = level;
    hls.startLoad();
    loading = true;
  };

  /** The level `fixed` names, when hls.js lists it. */
  const heldLevel = () =>
    fixed === null ? undefined : hls.levels.find(({ uri }) => uri === fixed);

  if (ends === null) {
    hls.once(Hls.Events.MANIFEST_PARSED, () => {
      // Reading firstAutoLevel starts hls.js's own capability checks. Let their handlers remove
      // unsupported levels before using any index; another read can start further checks.
      const checked = new Set<Promise<unknown>>();
      const validated = new Map<(typeof hls.levels)[number], boolean>();

      // Capability services are advisory: a slow service must not consume the start watchdog.
      const deadline = new Promise<"timeout">((resolve) => {
        supportTimer = setTimeout(() => resolve("timeout"), 1000);
      });

      async function start(): Promise<void> {
        // A held level takes over from this (`hold`).
        while (!released && !loading && !heldLevel()) {
          const initial = hls.firstAutoLevel;

          const pending = hls.levels.flatMap((level) =>
            level.supportedPromise && !checked.has(level.supportedPromise)
              ? [level.supportedPromise]
              : [],
          );

          if (pending.length) {
            pending.forEach((promise) => checked.add(promise));
            const result = await Promise.race([Promise.allSettled(pending), deadline]);

            if (released) return;

            if (result === "timeout") {
              if (!heldLevel()) load();

              return;
            }

            continue;
          }

          const tier = hls.levels[initial];

          // Keep the initial audio groups, including their stable rendition identities. Starting
          // in another group can lose the requested language before ABR ever reaches this tier.
          if (
            tier &&
            tier.supportedResult?.supported !== false &&
            (!tier.supportedPromise || tier.supportedResult?.supported === true)
          ) {
            const lowest = hls.levels.reduce(
              (lowest, level, index, levels) =>
                level.supportedResult?.supported !== false &&
                !level.supportedResult?.decodingInfoResults.some((info) => info.smooth === false) &&
                validated.get(level) !== false &&
                (!level.supportedPromise || level.supportedResult?.supported === true) &&
                level.codecSet === tier.codecSet &&
                level.videoRange === tier.videoRange &&
                level.frameRate <= tier.frameRate &&
                (index <= initial || level.frameRate === tier.frameRate) &&
                level.audioGroups?.length === tier.audioGroups?.length &&
                (level.audioGroups ?? []).every((group) => tier.audioGroups?.includes(group)) &&
                level.bitrate < levels[lowest]!.bitrate
                  ? index
                  : lowest,
              initial,
            );

            const candidate = hls.levels[lowest]!;

            if (
              lowest !== initial &&
              candidate.supportedResult?.supported !== true &&
              !validated.has(candidate)
            ) {
              // ABR may return before visiting lower levels. Use hls.js's public capability
              // query for that candidate rather than treating an absent promise as support.
              const result = await Promise.race([
                hls.getMediaDecodingInfo(candidate).then(
                  (info) =>
                    info.supported &&
                    !info.decodingInfoResults.some((result) => result.smooth === false),
                  () => false,
                ),
                deadline,
              ]);

              if (released) return;

              if (result === "timeout") {
                if (!heldLevel()) load();

                return;
              }

              validated.set(candidate, result);
              continue;
            }

            return load(lowest);
          }

          return load();
        }
      }

      /** The one startup selection under way, which a hold given up meanwhile shares. */
      let starting: Promise<void> | null = null;

      /**
       * Whether this player decodes `level`, as hls.js's capability check says. It is advisory:
       * one hls.js couldn't make, as when the capability service failed or only a supplemental
       * codec isn't supported, or that doesn't answer within a second, counts as yes.
       */
      async function decodes(level: (typeof hls.levels)[number]): Promise<boolean> {
        const decoded = ({ supported, error }: NonNullable<typeof level.supportedResult>) =>
          supported || error !== undefined;

        if (level.supportedResult) return decoded(level.supportedResult);
        let timer: ReturnType<typeof setTimeout> | undefined;

        return Promise.race([
          hls.getMediaDecodingInfo(level).then(decoded, () => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), 1000);
          }),
        ]).finally(() => clearTimeout(timer));
      }

      /**
       * Holds the level `fixed` names, from the start while nothing loads yet. The main process
       * sends no other variant meanwhile, so one this player can't decode can't play here: that
       * fails as unsupported, and the player asks for a stream of its own instead, which never
       * shares the recording's. With none held, or one hls.js doesn't list, as a twin of another
       * at a second address, hls.js picks as startup does, while the main process still sends only
       * the held one.
       */
      async function hold(): Promise<void> {
        const variant = fixed;
        const level = heldLevel();

        if (!level) {
          if (loading) hls.loadLevel = -1;

          // A selection that ended for a hold given up since starts again.
          while (!released && !loading && !heldLevel())
            await (starting ??= start().finally(() => (starting = null)));

          return;
        }

        // The level playing already plays.
        const playable = level === hls.levels[hls.currentLevel] || (await decodes(level));

        // A later `fix` holds its own.
        if (released || fixed !== variant) return;
        // hls.js may have removed it meanwhile as unsupported.
        const index = playable ? hls.levels.indexOf(level) : -1;

        if (index < 0) {
          life.fail({ kind: "unsupported", detail: t("The stream could not be decoded.") });

          return;
        }

        load(index);
        hls.loadLevel = index;
      }

      // Selection is optional. Unexpected selection errors fall back to normal loading, but for
      // a held level, which nothing may stand in for. A loader failure still uses the engine's
      // existing failure path.
      follow = () =>
        void hold().catch(() => {
          if (released) return;

          try {
            if (!heldLevel()) return load();
          } catch {
            // Fails below.
          }

          life.fail({ kind: "media", detail: t("The stream could not be decoded.") });
        });
      follow();
    });
  }

  const life = lifecycle(
    video,
    () => {
      released = true;
      clearTimeout(supportTimer);
      tracks.release();
      hls.destroy();
    },
    ends,
    { kind: "hls", requestId: null },
  );

  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (tracks.subtitleError(data) || !data.fatal) return;
    life.fail(hlsError(Hls, data, url));
  });
  hls.loadSource(url);
  hls.attachMedia(video);
  void video.play().catch(() => {});

  return {
    name: "hls.js",
    ...life.handle,
    onPrivateData: () => {},
    tracks: tracks.handle,
    fix(variant) {
      fixed = variant;

      if (!released) follow?.();
    },
    info() {
      const level = hls.levels[hls.currentLevel];

      return {
        ...elementInfo(video),
        fps: level?.frameRate || null,
        videoCodec: level?.videoCodec ?? null,
        audioCodec: level?.audioCodec ?? null,
        audioChannels: null,
      };
    },
  };
}

/** Maps an HLS failure before teardown discards its loader and fragment context. */
function hlsError(Hls: HlsJs, data: ErrorData, source: string): EngineError {
  // hls.js also groups malformed/empty playlist content under NETWORK_ERROR.
  const parsing = [
    Hls.ErrorDetails.MANIFEST_PARSING_ERROR,
    Hls.ErrorDetails.LEVEL_PARSING_ERROR,
    Hls.ErrorDetails.LEVEL_EMPTY_ERROR,
  ].includes(data.details);

  const network = data.type === Hls.ErrorTypes.NETWORK_ERROR && !parsing;

  const unsupported =
    data.details === Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR ||
    data.details === Hls.ErrorDetails.BUFFER_INCOMPATIBLE_CODECS_ERROR;

  // Only loader failures select a request. Parsing errors can also carry a URL or fragment, even
  // when hls.js labels them network errors. A key failure must never select its media fragment.
  const transport = [
    Hls.ErrorDetails.MANIFEST_LOAD_ERROR,
    Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT,
    Hls.ErrorDetails.LEVEL_LOAD_ERROR,
    Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT,
    Hls.ErrorDetails.AUDIO_TRACK_LOAD_ERROR,
    Hls.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT,
    Hls.ErrorDetails.FRAG_LOAD_ERROR,
    Hls.ErrorDetails.FRAG_LOAD_TIMEOUT,
    Hls.ErrorDetails.KEY_LOAD_ERROR,
    Hls.ErrorDetails.KEY_LOAD_TIMEOUT,
  ].includes(data.details);

  const address =
    data.response?.url ??
    data.context?.url ??
    data.url ??
    (data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR ||
    data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT
      ? (data.part?.url ?? data.frag?.url)
      : undefined);

  const base = URL.parse(source);
  const request = address ? URL.parse(address) : null;
  const prefix = base?.pathname.replace(/\.m3u8$/, "/");

  const requestId =
    network &&
    transport &&
    base &&
    request &&
    request.origin === base.origin &&
    (request.pathname === base.pathname ||
      (prefix?.endsWith("/") &&
        request.pathname.startsWith(prefix) &&
        /^[0-9a-z]+$/.test(request.pathname.slice(prefix.length))))
      ? request.pathname
      : null;

  return {
    kind: network ? "network" : unsupported ? "unsupported" : "media",
    detail: data.details,
    ...defined({ diagnosticReason: parsing ? ("malformed_input" as const) : undefined }),
    failure: { kind: "hls", requestId },
  };
}

/** Chromium's own player. Plays progressive files and raw audio streams such as AAC radio. */
export function nativeEngine(
  video: HTMLVideoElement,
  url: string,
  ends: number | null = null,
  failure?: PlaybackFailureSelector,
): Engine {
  const life = lifecycle(video, () => {}, ends, failure);
  // The local proxy allows any origin; without asking, Web Audio would hear only silence.
  video.crossOrigin = "anonymous";
  video.src = url;
  void video.play().catch(() => {});

  return {
    name: "native",
    ...life.handle,
    onPrivateData: () => {},
    tracks: null,
    info: () => elementInfo(video),
  };
}

function failedEngine(name: EngineName, video: HTMLVideoElement, error: EngineError): Engine {
  const life = lifecycle(video, () => {}, null);
  life.fail(error);

  return {
    name,
    ...life.handle,
    onPrivateData: () => {},
    tracks: null,
    info: () => elementInfo(video),
  };
}

/**
 * The start, stall and failure bookkeeping every engine shares. `teardown` releases the engine's
 * own resources; the video element is reset afterwards.
 *
 * A stream counts as started once its clock moves. A first frame alone is not enough: a decoder
 * that cannot handle the audio shows one frame and then freezes. Until then a close look tells the
 * cases apart: a stream that plays has started, and data piling up without playback means the
 * format is unplayable, or that the sound output sleeps, which gets longer. The watchdog, once a
 * second, starts what the look wasn't sure of, and takes no data to mean the network.
 *
 * A stream that `ends` is over once it played that many milliseconds, or when the element reaches
 * the end of what arrived, which no watchdog counts as a stall: the engine says it ended instead.
 */
function lifecycle(
  video: HTMLVideoElement,
  teardown: () => void,
  ends: number | null,
  failure?: PlaybackFailureSelector,
  packetAdvanceMs = 0,
) {
  const observation = observeMediaPlayback(video);
  // Every engine sounds as the viewer's adjustments say (see sound.ts).
  const releaseSound = attachSound(video, { packetAdvanceMs });
  let settled = false;
  let finished = false;
  let destroyed = false;
  let failureListener: ((error: EngineError) => void) | null = null;
  let pendingFailure: EngineError | null = null;
  let endedListener: (() => void) | null = null;
  let pendingEnd = false;
  let waitingListener: ((waiting: boolean) => void) | null = null;
  let waiting = false;
  let played = 0;

  const { promise: started, resolve, reject } = Promise.withResolvers<void>();
  started.catch(() => {});

  const openedAt = Date.now();
  // Shifted MPEG-TS streams begin near t = packetAdvanceMs / 1000 instead of 0; rebase on the
  // first decoded frame so that initial jump neither settles playback early nor inflates played().
  const advanceFloor = packetAdvanceMs > 0 ? Math.max(0, packetAdvanceMs / 1000 - 0.15) : 0;
  let rebased = packetAdvanceMs <= 0;
  let lastTime = video.currentTime;
  let lastProgressAt = openedAt;
  let lastCheckAt = openedAt;
  /** When enough to play was first buffered. */
  let fullAt: number | null = null;
  /** When the clock last ran, or may have only waited (see `mayWait`). */
  let awaitedAt = openedAt;

  const onLoadedData = () => {
    if (!rebased && video.currentTime >= advanceFloor) {
      rebased = true;
      lastTime = video.currentTime;
    }
  };

  if (!rebased) video.addEventListener("loadeddata", onLoadedData);

  // A stream that stands still jumps to live too, as more comes in: that is no progress.
  const onSeeking = () => {
    if (!settled) lastTime = video.currentTime;
  };

  video.addEventListener("seeking", onSeeking);

  // While the opening burst still comes in, a stream that plays waits: a provider's "not available"
  // clip sent at once has not ended yet, and the jump to live may still come.
  const looks: { at: number; clock: number; end: number; paced: boolean }[] = [];
  /** From where the clock runs, without a standstill or a jump since. */
  let runsFrom = video.currentTime;

  const opening = setInterval(() => {
    const now = Date.now();
    const clock = video.currentTime;
    const ahead = bufferedAhead(video);
    const at = performance.now();
    const last = looks.at(-1) ?? { at, clock, paced: false };
    // Between half and twice the pace of time. Slower it stands still, faster it jumped.
    const pace = ((clock - last.clock) * 1000) / (at - last.at);
    const look = { at, clock, end: clock + ahead, paced: !video.seeking && pace > 0.5 && pace < 2 };
    const since = looks.length < BURST_LOOKS ? null : looks.shift();
    looks.push(look);

    if (!look.paced || !last.paced) runsFrom = clock;
    const runs = clock - runsFrom >= RUNS_S;

    if (ahead >= UNPLAYABLE_BUFFER_S) fullAt ??= now;

    if (fullAt === null || runs || mayWait(video)) awaitedAt = now;

    if (
      runs &&
      ahead >= START_AHEAD_S &&
      since &&
      look.end - since.end <= (look.at - since.at) / 1000 + BURST_S
    ) {
      begin();
    } else if (
      fullAt !== null &&
      !runs &&
      (now - fullAt >= OPENING_MS || now - awaitedAt >= DECODE_MS)
    ) {
      fail({
        kind: "unsupported",
        detail: t("The stream arrives but its audio or video cannot be decoded."),
      });
    }
  }, START_LOOK_MS);

  const watchdog = setInterval(() => {
    const now = Date.now();
    const sinceCheck = now - lastCheckAt;
    lastCheckAt = now;

    if (!rebased && video.currentTime >= advanceFloor) {
      rebased = true;
      lastTime = video.currentTime;
      lastProgressAt = now;

      return;
    }

    if (video.currentTime > lastTime + 0.05) {
      if (!settled && !video.seeking && video.currentTime - lastTime > 0.25) begin();
      // A jump forward to catch up with live moves the clock further than the stream played.
      played += Math.min((video.currentTime - lastTime) * 1000, sinceCheck);
      lastTime = video.currentTime;
      lastProgressAt = now;
      wait(false);

      if (ends !== null && played >= ends) onEnded();

      return;
    }

    if (!settled) {
      if (fullAt === null && now - openedAt > START_TIMEOUT_MS) {
        fail({
          kind: "network",
          detail: t("No picture or sound within {seconds} s.", {
            seconds: START_TIMEOUT_MS / 1000,
          }),
        });
      }
    } else if (video.paused) {
      // Time paused isn't time stalled.
      lastProgressAt = now;
      wait(false);
    } else {
      const stalled = now - lastProgressAt;

      if (stalled >= WAITING_MS) wait(true);

      if (stalled > BROKEN_TIMING_STALL_MS && bufferedAhead(video) >= UNPLAYABLE_BUFFER_S) {
        fail({ kind: "media", detail: t("The stream arrives, but its timing is broken.") });
      } else if (stalled > STALL_TIMEOUT_MS) {
        fail({ kind: "network", detail: t("The stream stopped delivering data.") });
      }
    }
  }, 1000);

  /** With what came since the last check, counted as the check does. */
  function playedSoFar(): number {
    if (destroyed) return played;

    return (
      played +
      Math.max(0, Math.min((video.currentTime - lastTime) * 1000, Date.now() - lastCheckAt))
    );
  }

  function begin(): void {
    if (settled || finished) return;
    settled = true;
    clearInterval(opening);
    // What came before the start is no standstill of a stream that plays.
    lastProgressAt = Date.now();
    resolve();
  }

  function wait(still: boolean): void {
    if (waiting === still) return;
    waiting = still;
    waitingListener?.(still);
  }

  function fail(error: EngineError): void {
    if (finished) return;
    finished = true;

    if (failure && !error.failure) error = { ...error, failure };
    detach();

    if (!settled) {
      settled = true;
      reject(error);
    } else if (failureListener) {
      failureListener(error);
    } else {
      pendingFailure = error;
    }
  }

  const onError = () => {
    const error = video.error;
    const unsupported = error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED;
    fail({
      kind:
        error?.code === MediaError.MEDIA_ERR_NETWORK
          ? "network"
          : unsupported
            ? "unsupported"
            : "media",
      detail: error?.message || t("The stream could not be decoded."),
    });
  };

  video.addEventListener("error", onError);

  // Played to its end. One that never got going sent nothing to play.
  const onEnded = () => {
    if (finished) return;

    if (!settled && video.currentTime === 0) {
      fail({ kind: "network", detail: t("The stream stopped delivering data.") });

      return;
    }

    begin();
    finished = true;
    detach();

    if (endedListener) endedListener();
    else pendingEnd = true;
  };

  if (ends !== null) video.addEventListener("ended", onEnded);

  function detach(): void {
    observation.stop();
    clearInterval(opening);
    clearInterval(watchdog);
    video.removeEventListener("loadeddata", onLoadedData);
    video.removeEventListener("seeking", onSeeking);
    video.removeEventListener("error", onError);
    video.removeEventListener("ended", onEnded);
  }

  return {
    fail,
    clearPacketAdvance() {
      rebased = true;
      releaseSound.setPacketAdvance(0);
    },
    handle: {
      onPlayback: observation.listen,
      started,
      setSoundSupported(supported: boolean): void {
        releaseSound.setSupported(supported);
      },
      onFailure(listener: (error: EngineError) => void): void {
        failureListener = listener;

        if (pendingFailure) {
          listener(pendingFailure);
          pendingFailure = null;
        }
      },
      onEnded(listener: () => void): void {
        endedListener = listener;

        if (pendingEnd) {
          pendingEnd = false;
          listener();
        }
      },
      played: playedSoFar,
      onWaiting(listener: (waiting: boolean) => void): void {
        waitingListener = listener;
      },
      destroy(): void {
        if (destroyed) return;
        // The element's clock goes with the stream.
        played = playedSoFar();
        destroyed = true;
        finished = true;
        detach();

        if (!settled) reject({ kind: "network", detail: "Stopped." } satisfies EngineError);
        teardown();
        video.pause();
        video.removeAttribute("src");
        video.load();
        releaseSound();
      },
    },
  };
}

/** Seconds of media buffered beyond the current position. */
function bufferedAhead(video: HTMLVideoElement): number {
  const { buffered, currentTime } = video;

  return buffered.length > 0 ? buffered.end(buffered.length - 1) - currentTime : 0;
}

/**
 * Whether a stream that stands still may only wait: for the sound output, when it is ready to play
 * or nothing was decoded yet, as Chromium asks the output first; or for a jump, which decodes from
 * the last keyframe on. One that cannot be decoded got further than that and is not ready.
 */
function mayWait(
  video: HTMLVideoElement & {
    readonly webkitAudioDecodedByteCount?: number;
    readonly webkitVideoDecodedByteCount?: number;
  },
): boolean {
  return (
    video.seeking ||
    video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA ||
    (video.webkitAudioDecodedByteCount === 0 && video.webkitVideoDecodedByteCount === 0)
  );
}

/** What the video element itself knows: only the picture size. */
function elementInfo(video: HTMLVideoElement): StreamInfo {
  return {
    width: video.videoWidth || null,
    height: video.videoHeight || null,
    fps: null,
    videoCodec: null,
    audioCodec: null,
    audioChannels: null,
  };
}

function numberOr(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}
