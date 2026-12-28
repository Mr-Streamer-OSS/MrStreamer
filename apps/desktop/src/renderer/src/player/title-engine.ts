import type { AnalyticsPlaybackState } from "@mrstreamer/contracts/analytics";
import { observeMediaPlayback } from "./analytics.ts";
// Movies and episodes through Media Source Extensions. One run plays the title from a position
// with the chosen tracks, as the proxy sends it (see src/main/playback/title.ts): fragmented MP4
// whose `x-start` header says where its picture begins. Placing the fragments there makes the
// element's clock the title's clock, so the position is `currentTime`, a seek into what is
// already buffered is instant, and subtitle cues line up without arithmetic in the view.
//
// With subtitles on, a run reads their feed beside the picture, which never waits for it (see
// @mrstreamer/core/subtitles/feed): what the track holds before the run's start, then the
// subtitles as the run reads them. Independent text shows as it arrives while recovery continues.
// Packet changes wait for the recovered state; then what is on screen where the picture has got to
// shows at once, such as a picture, page or caption that began long before the start. When the
// first part can't be had the run says so, and the picture plays on. The run also says whether a
// cue it has is due at the position, so text that shows is never called loading or unavailable.
//
// Reading holds back once enough is buffered ahead. While paused nothing more is read, and the
// provider's connection sits idle until playback moves on; the controller ends the run after a
// long pause.
import { concatBytes } from "@mrstreamer/core/bytes";
import { subtitleDecoder, type SubtitleCodec } from "@mrstreamer/core/subtitles/decoder";
import { readFeedLine } from "@mrstreamer/core/subtitles/feed";
import type { SubtitleChange } from "@mrstreamer/core/subtitles/screen";
import { t } from "@mrstreamer/core/i18n";
import { isEngineError, type EngineError, type StreamInfo } from "./engine.ts";
import { createMp4VideoShift, readMp4Start } from "./mp4.ts";
import { attachSound } from "./sound.ts";
import {
  addTextCue,
  clearSubtitles,
  onSubtitlesChange,
  subtitleDelay,
  subtitlePresenter,
  subtitlesDue,
} from "./subtitles.ts";
import { defined } from "@mrstreamer/core/defined";

/** Stop at the first limit; a wait entered full drains below the second before reading again. */
const AHEAD_S = { stop: 60, resume: 40 } as const;

/** No picture within this long counts as a failed start. */
const START_TIMEOUT_MS = 30_000;

/** How long a run may send nothing at all. */
const NOTHING_TIMEOUT_MS = 45_000;

/** The proxy gets 30 s for subtitle recovery; allow its final answer another 5 s to arrive. */
const SUBTITLE_WAIT_MS = 35_000;

/** How often a run tells the proxy what it has buffered while its subtitles load. */
const PROGRESS_MS = 500;

/** A clock that stands still this long while playing, with nothing buffered, counts as broken. */
const STALL_TIMEOUT_MS = 20_000;

/**
 * Checks, a second apart, that find playback or a seek standing still with a full buffer. A slow
 * computer can take ten seconds to decode from a keyframe up to the position asked for.
 */
const STUCK_CHECKS = { playing: 8, seeking: 20 } as const;

/** The start of a run is read into memory until its codecs are known; more is not a movie. */
const HEAD_LIMIT = 16 * 1024 * 1024;

export interface TitleRun {
  /** The session's address; the run adds its position and tracks. */
  readonly url: string;
  readonly start: number;
  readonly audio: number | null;
  readonly subtitle: number | null;
  /** The teletext page or caption channel to show, for a track that holds several. */
  readonly page: number | null;
  /** Converts sound after a local rejection whose failing track was unknown. */
  readonly convertSound: boolean;
  /** Copied video was rejected in this session; every later run converts it. */
  readonly rejectedCopy?: boolean;
  /**
   * Shows the first picture and waits, as when the viewer changes tracks or skips while paused;
   * otherwise it plays.
   */
  readonly paused: boolean;
  /** Seconds, so the element's timeline covers the whole title. */
  readonly duration: number | null;
  /** Media-timeline video shift (+ms) for earlier sound; 0 leaves fragments untouched. */
  readonly packetAdvanceMs?: number;
}

/**
 * The search for what a run's track holds before its start: still under way, given up, or done.
 * Independent text can already show while it is under way or given up.
 */
type SubtitleRecovery = "loading" | "unavailable" | "recovered";

/** How a run's chosen subtitles stand where the picture is. */
export interface SubtitleState {
  readonly recovery: SubtitleRecovery;
  /**
   * A cue the run has is due where the picture is, as timed now (see `subtitlesDue`): there is
   * text or a picture to show, whatever recovery still looks for before the start.
   */
  readonly covered: boolean;
}

/** Local rejection carries only the delivery facts of this exact run. */
export interface TitleError extends EngineError {
  readonly video?: "copy" | "convert" | "none";
  readonly audio?: "copy" | "convert" | "none";
  readonly rejectedTrack?: "video";
}

export interface TitleEngine {
  onPlayback?(listener: (state: AnalyticsPlaybackState) => void): void;
  /** Resolves once the picture moves. Rejects with an `EngineError`. */
  readonly started: Promise<void>;
  /** Called at most once, when playback breaks after it started. */
  onFailure(listener: (error: TitleError) => void): void;
  /** Called when the title plays to its end. */
  onEnded(listener: () => void): void;
  /**
   * Called with how the subtitles stand at once, null for a run without them, and again each time
   * that changes. A run with subtitles starts loading, with no cue due at the position.
   */
  onSubtitles(listener: (state: SubtitleState | null) => void): void;
  /** Seconds into the title. */
  position(): number;
  /** Milliseconds of clock progress in this run, excluding pause, seeking and buffering. */
  played(): number;
  /** Moves within what is already here; false when the caller must start a run from there. */
  seekWithin(position: number): boolean;
  /**
   * Takes the subtitles off for the rest of the run: what shows goes, the run's feed stops being
   * read, and the run says no more of them. Showing subtitles again takes a new run.
   */
  hideSubtitles(): void;
  /** Main says the source advanced toward this run's asked position. Keeps only startup alive. */
  readingAhead(): void;
  info(): StreamInfo;
  /** Stops reading, ends the run's connection and frees the element. */
  destroy(): void;
}

export function titleEngine(video: HTMLVideoElement, run: TitleRun): TitleEngine {
  const observation = observeMediaPlayback(video);
  // Titles and downloads sound as the viewer's adjustments say, as channels do (see sound.ts).
  const releaseSound = attachSound(video);
  const abort = new AbortController();
  /** Ends the subtitles with the run, or before it, when the viewer turns them off. */
  const subtitlesOff = new AbortController();
  const subtitlesSignal = AbortSignal.any([abort.signal, subtitlesOff.signal]);
  const mediaSource = new MediaSource();
  const objectUrl = URL.createObjectURL(mediaSource);
  clearSubtitles(video);
  const presenter = run.subtitle === null ? null : subtitlePresenter(video);
  let buffer: SourceBuffer | null = null;
  let codecs: string | null = null;
  let settled = false;
  let finished = false;
  let failureListener: ((error: TitleError) => void) | null = null;
  let pendingFailure: TitleError | null = null;
  let endedListener: (() => void) | null = null;

  let state: SubtitleState | null =
    run.subtitle === null ? null : { recovery: "loading", covered: false };

  let stateListener: ((state: SubtitleState | null) => void) | null = null;
  let subtitleWait: ReturnType<typeof setTimeout> | null = null;

  /** The title second from which a track shows again after it had nothing for the start. */
  let showsFrom: number | null = null;
  /** The earliest title second of a text cue received on the open live feed. */
  let firstTextAt: number | null = null;
  /** Until the response identifies independent text, assume the feed needs packet history. */
  let decoding = true;
  /** Whether this track's cues move with Earlier/Later timing (every format except pictures). */
  let shifted = true;

  /** Whether playback has reached a file-time boundary, taking text timing adjustments into account. */
  const reached = (at: number) => video.currentTime >= (shifted ? at + subtitleDelay(video) : at);

  /** Says how the subtitles stand when that changed: recovery as given, coverage as it is now. */
  const report = (recovery: SubtitleRecovery | undefined = state?.recovery) => {
    if (!state || !recovery) return;

    if (recovery === "unavailable" && showsFrom !== null && reached(showsFrom)) {
      showsFrom = null;
      recovery = "recovered";
    }

    const covered = subtitlesDue(video);

    if (state.recovery === recovery && state.covered === covered) return;
    state = { recovery, covered };
    stateListener?.(state);
  };

  const say = (recovery: SubtitleRecovery) => {
    if (recovery !== "loading" && subtitleWait !== null) {
      clearTimeout(subtitleWait);
      subtitleWait = null;
    }

    report(recovery);
  };

  /** Marks the track recovered once the picture is at or past `at`. */
  const readyFrom = (at: number) => {
    if (state?.recovery === "recovered") return;

    if (reached(at)) {
      showsFrom = null;
      say("recovered");
    } else {
      showsFrom = showsFrom === null ? at : Math.min(showsFrom, at);
    }
  };

  /** Ends history recovery without leaving a live text track unavailable once its lines show. */
  const giveUpHistory = (clear: boolean) => {
    if (clear) {
      clearSubtitles(video);
      firstTextAt = null;
    }

    showsFrom = null;

    if (!clear && !decoding && firstTextAt !== null) {
      if (reached(firstTextAt)) {
        say("recovered");

        return;
      }

      showsFrom = firstTextAt;
    }

    say("unavailable");
  };

  const { promise: started, resolve, reject } = Promise.withResolvers<void>();
  started.catch(() => {});

  let delivery: Pick<TitleError, "video" | "audio"> = {};

  const fail = (cause: TitleError) => {
    // VP9 and AV1 decoders stop at damage the conversion plays over, so the picture converts first.
    const damaged = cause.kind === "media" && /^(?:vp09|av01)/.test(codecs ?? "");

    const error = {
      ...delivery,
      ...defined({ rejectedTrack: damaged ? ("video" as const) : undefined }),
      ...cause,
    };

    observation.stop();

    if (finished) return;
    finished = true;
    stopWatching();

    if (!settled) {
      settled = true;
      reject(error);
    } else if (failureListener) failureListener(error);
    else pendingFailure = error;
  };

  // Started once the clock moves on from where the run placed it.
  let from: number | null = null;
  let lastTime = 0;
  let lastProgressAt = Date.now();
  let lastCheckAt = lastProgressAt;
  let played = 0;
  /** When the run was asked for. */
  const waitingSince = Date.now();
  let lastReadAheadAt = waitingSince;

  const watchdog = setInterval(() => {
    const now = Date.now();
    const sinceCheck = now - lastCheckAt;
    lastCheckAt = now;

    if (from !== null && !video.paused && !video.seeking && video.currentTime > lastTime + 0.05) {
      // A jump or a faster playback rate cannot earn more stability than elapsed playing time.
      played += Math.min((video.currentTime - lastTime) * 1000, sinceCheck);
    }

    const waitingFrom = Math.max(waitingSince, lastReadAheadAt);

    // Nothing to show yet, paused or not: the provider answered and then stalled. Later than
    // the proxy's own wait for a run's start, whose answer says more.
    if (from === null && now - waitingFrom > NOTHING_TIMEOUT_MS) {
      fail({
        kind: "network",
        detail: t("No picture within {seconds} s.", { seconds: NOTHING_TIMEOUT_MS / 1000 }),
      });

      return;
    }

    if (video.paused || video.seeking || video.currentTime > lastTime + 0.05) {
      lastTime = video.currentTime;
      lastProgressAt = now;

      return;
    }

    if (!settled && now - waitingFrom > START_TIMEOUT_MS) {
      fail({
        kind: "network",
        detail: t("No picture within {seconds} s.", { seconds: START_TIMEOUT_MS / 1000 }),
      });
    } else if (settled && now - lastProgressAt > STALL_TIMEOUT_MS && ahead() < 1) {
      fail({ kind: "network", detail: t("The title stopped arriving.") });
    }
  }, 1000);

  const onError = () => {
    const error = video.error;
    fail({
      kind:
        error?.code === MediaError.MEDIA_ERR_NETWORK
          ? "network"
          : error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
            ? "unsupported"
            : "media",
      detail: error?.message || t("The title could not be decoded."),
    });
  };

  const onEnded = () => endedListener?.();

  // A seek can start and finish between watchdog ticks. Neither its jump nor its wait is played.
  const onSeek = () => {
    lastTime = video.currentTime;
    lastCheckAt = lastProgressAt = Date.now();
    report();
  };

  /** Resolves once the subtitle picture due where the run starts is drawn. */
  let drawnAtStart = Promise.resolve();

  // The clock moving on from where the run placed it is the start, as soon as it happens.
  const onTime = () => {
    if (from !== null && !settled && video.currentTime >= from + 0.1) {
      settled = true;
      void drawnAtStart.then(resolve);
    }

    report();
  };

  // Lines that come, go, or move with the timing, and seeks, change what is due without the clock.
  const stopFollowing = onSubtitlesChange(() => report());

  // While the subtitles load, the proxy reads the file for them only as far as the picture can
  // spare the provider, which what is buffered here tells it.
  const telling = setInterval(() => {
    if (state?.recovery !== "loading" || from === null) return;
    const query = `only=progress&buffered=${ahead().toFixed(1)}&paused=${video.paused ? 1 : 0}`;
    void fetch(`${run.url}?${query}`, { signal: abort.signal }).catch(() => {});
  }, PROGRESS_MS);

  video.addEventListener("error", onError);
  video.addEventListener("ended", onEnded);
  video.addEventListener("timeupdate", onTime);
  video.addEventListener("seeking", onSeek);
  video.addEventListener("seeked", onSeek);

  function stopWatching() {
    if (subtitleWait !== null) clearTimeout(subtitleWait);
    subtitleWait = null;
    clearInterval(watchdog);
    clearInterval(telling);
    video.removeEventListener("error", onError);
    video.removeEventListener("ended", onEnded);
    video.removeEventListener("timeupdate", onTime);
    video.removeEventListener("seeking", onSeek);
    video.removeEventListener("seeked", onSeek);
    stopFollowing();
  }

  /** Seconds buffered beyond the position. */
  function ahead(): number {
    const ranges = video.buffered;

    for (let index = 0; index < ranges.length; index++) {
      if (
        ranges.start(index) <= video.currentTime + 0.5 &&
        ranges.end(index) >= video.currentTime
      ) {
        return ranges.end(index) - video.currentTime;
      }
    }

    return 0;
  }

  /** A paused seek still needs data until its requested picture can be decoded. */
  const holding = () =>
    video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.seeking;

  /** Resolves once playback needs more data, or the run is cancelled. */
  const room = () =>
    new Promise<void>((done) => {
      if (!holding() && (video.paused || ahead() < AHEAD_S.stop)) return done();
      // Only a full buffer needs to drain to the lower threshold before reading again.
      const resumeAt = ahead() >= AHEAD_S.stop ? AHEAD_S.resume : AHEAD_S.stop;

      const check = () => {
        if (abort.signal.aborted || (!holding() && (video.paused || ahead() < resumeAt))) {
          clearInterval(rechecking);
          video.removeEventListener("timeupdate", check);
          video.removeEventListener("seeking", check);
          video.removeEventListener("play", check);
          abort.signal.removeEventListener("abort", check);
          done();
        }
      };

      // Eviction can lose a paused picture without a playback event to wake this wait.
      const rechecking = setInterval(check, 1000);
      video.addEventListener("timeupdate", check);
      video.addEventListener("seeking", check);
      video.addEventListener("play", check);
      abort.signal.addEventListener("abort", check, { once: true });
    });

  /**
   * Resolves once the buffer took what it was given, and rejects when it refused. Whichever comes
   * takes both listeners away, so a long title leaves none behind for each piece it appended.
   */
  const updated = (target: SourceBuffer) =>
    new Promise<void>((done, failed) => {
      if (abort.signal.aborted) return failed(abort.signal.reason);
      const settled = new AbortController();

      const settle = (finish: () => void) => () => {
        settled.abort();
        finish();
      };

      target.addEventListener("updateend", settle(done), { signal: settled.signal });
      target.addEventListener(
        "error",
        settle(() => failed(new Error("The player refused the title."))),
        { signal: settled.signal },
      );
      abort.signal.addEventListener(
        "abort",
        settle(() => failed(abort.signal.reason)),
        {
          signal: settled.signal,
        },
      );
    });

  /**
   * Resolves true once playback moves on, the viewer seeks, what is here has played or the run
   * ends, and false once it has stood still for `STUCK_CHECKS`. Only a pause with no seek under way
   * has a reason to. Counting checks rather than time makes the computer's sleep one of them.
   */
  const moved = () =>
    new Promise<boolean>((done) => {
      if (abort.signal.aborted) return done(true);
      const settled = new AbortController();
      let still = 0;

      const settle = (result: boolean) => {
        settled.abort();
        clearInterval(checking);
        done(result);
      };

      const checking = setInterval(() => {
        still = video.paused && !video.seeking ? 0 : still + 1;

        if (still >= STUCK_CHECKS[video.seeking ? "seeking" : "playing"]) settle(false);
      }, 1000);

      for (const event of ["timeupdate", "seeking", "waiting"]) {
        video.addEventListener(event, () => settle(true), { signal: settled.signal });
      }

      abort.signal.addEventListener("abort", () => settle(true), { signal: settled.signal });
    });

  /**
   * Appends a piece, waiting while the element is full, as with a film above about 20 Mbit/s: it
   * holds 150 MB, less than `AHEAD_S.stop`. Chromium drops what has played by itself, so there is
   * room again once playback passes a keyframe. Rejects when it is full and playback can't go on,
   * which no waiting ends: the picture's keyframes are further apart than it holds. Usually nothing
   * is left to play then; a picture that needs later ones to decode can stop seconds before that,
   * and a seek never finishes that asks for one past or near the end of what is here.
   */
  async function append(target: SourceBuffer, data: Uint8Array): Promise<void> {
    for (;;) {
      try {
        target.appendBuffer(data as Uint8Array<ArrayBuffer>);

        return await updated(target);
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "QuotaExceededError")) throw error;

        // Chromium drops what it can before it says so: a position it doesn't reach comes no nearer.
        const starved = video.seeking
          ? ahead() === 0
          : ahead() < 1 && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;

        if (starved || !(await moved())) {
          // A copied picture's keyframes are to blame; without one, sound has filled its own limit.
          const picture = delivery.video === "copy" ? ("video" as const) : undefined;

          throw {
            kind: "media",
            detail: error.message,
            ...defined({ rejectedTrack: picture }),
          } satisfies TitleError;
        }

        abort.signal.throwIfAborted();
      }
    }
  }

  async function play(): Promise<void> {
    await new Promise((opened) =>
      mediaSource.addEventListener("sourceopen", opened, { once: true }),
    );

    if (abort.signal.aborted) return;
    const query = new URLSearchParams({ start: run.start.toFixed(3) });

    if (run.audio !== null) query.set("audio", String(run.audio));

    if (run.subtitle !== null) query.set("subtitle", String(run.subtitle));

    if (run.convertSound) query.set("sound", "convert");

    if (run.rejectedCopy) query.set("picture", "convert");

    // Only fetch and body reads describe delivery failures. Parsing and MSE refusals below
    // belong to local media recovery, regardless of the exception's diagnostic text.
    const response = await fetch(`${run.url}?${query}`, { signal: abort.signal }).catch(
      networkFailure,
    );

    if (!response.ok || !response.body) {
      throw {
        kind: response.status === 415 ? "unsupported" : "network",
        detail: t("The title answered HTTP {status}.", { status: String(response.status) }),
      } satisfies EngineError;
    }

    const delivered = (name: string) => {
      const value = response.headers.get(name);

      return value === "copy" || value === "convert" || value === "none" ? value : undefined;
    };

    delivery = defined({ video: delivered("x-title-video"), audio: delivered("x-title-audio") });
    const pictureStart = Number(response.headers.get("x-start")) || 0;

    const reader = response.body.getReader();
    abort.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}), {
      once: true,
    });
    // The start is held until the tracks and the first fragment are known.
    let head: Uint8Array = new Uint8Array(0);
    let start = readMp4Start(head);

    while (start.codecs === null || start.firstFragment === null) {
      const { value, done } = await reader.read().catch(networkFailure);

      if (done || head.length > HEAD_LIMIT) {
        throw {
          kind: "unsupported",
          detail: t("The title didn't start like a video."),
        } satisfies EngineError;
      }

      head = concatBytes([head, value]);
      start = readMp4Start(head);
    }

    codecs = start.codecs;
    const type = `video/mp4; codecs="${start.codecs}"`;

    if (!MediaSource.isTypeSupported(type)) {
      const videoRefused = start.codecs
        .split(",")
        .some(
          (codec) =>
            /^(?:avc|hev|hvc|vp09|av01)/.test(codec.trim()) &&
            !MediaSource.isTypeSupported(`video/mp4; codecs="${codec.trim()}"`),
        );

      throw {
        kind: "unsupported",
        detail: t("This system can't play {codecs}.", { codecs: start.codecs }),
        ...defined({ rejectedTrack: videoRefused ? ("video" as const) : undefined }),
      } satisfies TitleError;
    }

    if (run.duration) mediaSource.duration = run.duration;

    if (abort.signal.aborted) return;

    const activeAdvanceMs =
      run.packetAdvanceMs && run.packetAdvanceMs > 0 && start.hasVideo && start.hasAudio
        ? run.packetAdvanceMs
        : 0;

    releaseSound.setPacketAdvance(activeAdvanceMs);
    const shifter = activeAdvanceMs > 0 ? createMp4VideoShift(activeAdvanceMs) : null;
    buffer = mediaSource.addSourceBuffer(type);
    buffer.timestampOffset = pictureStart - start.firstFragment - activeAdvanceMs / 1000;
    const firstChunk = shifter ? shifter.push(head) : head;
    await append(buffer, firstChunk);

    if (abort.signal.aborted) return;
    // The picture decodes from the keyframe before the start and shows from the start itself,
    // unless the file only allowed a later one.
    from = Math.max(run.start, buffer.buffered.length > 0 ? buffer.buffered.start(0) : run.start);
    video.currentTime = from;
    lastTime = from;
    lastCheckAt = Date.now();
    report();
    // Chromium says which cues are due a moment after the position moves; the picture due here
    // is drawn without waiting for that.
    // A picture that can't be drawn doesn't hold the start back.
    drawnAtStart = (presenter?.drawNow() ?? drawnAtStart).catch(() => {});

    if (run.paused) {
      // Paused, the clock doesn't move: the run has started once the picture is there, with the
      // subtitles due on it. At position 0, assigning currentTime = 0 does not fire seeked, so
      // loadeddata and canplay also settle once a frame is available.
      void new Promise<void>((ready) => {
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.seeking)
          return ready();
        const wait = new AbortController();
        const signal = AbortSignal.any([abort.signal, wait.signal]);

        const done = () => {
          wait.abort();
          ready();
        };

        const frameReady = () => {
          if (!video.seeking) done();
        };

        video.addEventListener("seeked", done, { signal });
        video.addEventListener("loadeddata", frameReady, { signal });
        video.addEventListener("canplay", frameReady, { signal });
      })
        .then(() => drawnAtStart)
        .then(() => {
          if (!settled && !finished) {
            settled = true;
            resolve();
          }
        });
    } else {
      void video.play().catch(() => {});
    }

    for (;;) {
      await room();

      if (abort.signal.aborted) return;
      const { value, done } = await reader.read().catch(networkFailure);

      if (done) break;
      const chunk = shifter ? shifter.push(value) : value;

      if (chunk.length > 0) await append(buffer, chunk);
    }

    if (shifter) {
      const tail = shifter.flush();

      if (tail.length > 0) await append(buffer, tail);
    }

    if (mediaSource.readyState === "open" && !buffer.updating) mediaSource.endOfStream();
  }

  /**
   * Reads the run's subtitle feed, a JSON line each, for as long as the run lasts. Lines of text
   * go on the element's subtitle track; packets go through the decoder for their codec, and what
   * they draw is shown. Packets before `ready` are from before the run's start: the decoder
   * takes all of it, so it knows what later packets build on, and nothing of it shows until then.
   * At `ready` what is on screen where the picture has got to shows, and each change after it.
   * After `unavailable` the track shows only what stands on its own: lines of text as they come,
   * and packets from where the feed says the track starts afresh. Rejects when the feed breaks.
   */
  async function readSubtitles(track: number): Promise<void> {
    const query = new URLSearchParams({
      only: "subtitles",
      start: run.start.toFixed(3),
      subtitle: String(track),
    });

    if (run.page !== null) query.set("page", String(run.page));
    const response = await fetch(`${run.url}?${query}`, { signal: subtitlesSignal });

    if (!response.ok || !response.body) {
      throw new Error(`The subtitles answered HTTP ${response.status}.`);
    }

    const codec = response.headers.get("x-codec");
    const decoderFor = () => (isCodec(codec) ? subtitleDecoder(codec, run.page) : null);
    let decoder = decoderFor();
    decoding = decoder !== null;
    shifted = codec !== "pgs" && codec !== "dvb";
    /** Packet changes need the recovered decoder state; text lines can show as they arrive. */
    let held: SubtitleChange[] | null = [];
    const text = new TextDecoder();
    let pending = "";

    for await (const chunk of response.body) {
      pending += text.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";

      for (const each of lines) {
        const line = readFeedLine(each);

        // The tracks are shared with the next run, which may have started already.
        if (!line || subtitlesSignal.aborted) continue;

        if ("unavailable" in line) {
          // Packet decoders can't build on an incomplete past. Independent text already read
          // stays unless the provider replaced the file it belongs to.
          held = null;
          decoder = decoderFor();
          giveUpHistory(decoding || line.unavailable === "changed");
        } else if ("ready" in line) {
          if (line.at !== undefined) {
            // The track starts afresh further on: it counts as recovered once the picture gets
            // there, or at once if the picture has already reached it.
            readyFrom(line.at);
            continue;
          }

          // What the last change before the position left on screen, and each one after it.
          const now = Math.max(run.start, video.currentTime);
          const last = held?.findLastIndex((change) => change.at <= now) ?? -1;

          for (const change of held?.slice(Math.max(0, last)) ?? []) {
            presenter?.show(change);
          }

          held = null;
          // Chromium says which cues are due only a moment after the position moves.
          void presenter?.drawNow().catch(() => {});
          say("recovered");
        } else if ("text" in line) {
          if (firstTextAt === null || line.at < firstTextAt) firstTextAt = line.at;
          addTextCue(video, line.at, line.until, line.text);

          if (state?.recovery === "unavailable") readyFrom(line.at);
        } else {
          const data = Uint8Array.from(atob(line.data), (char) => char.charCodeAt(0));
          const change = decoder?.push(data, line.at);

          if (change && held) held.push(change);
          else if (change) {
            presenter?.show(change);
            report();
          }
        }
      }
    }

    throw new Error("The subtitles ended early.");
  }

  if (run.subtitle !== null) {
    subtitleWait = setTimeout(() => {
      if (subtitlesSignal.aborted || state?.recovery !== "loading") return;

      // End the wait for history. Independent text can keep showing and arriving; packet
      // decoders still need that history, so stop their read and clear their output.
      if (decoding) subtitlesOff.abort();
      giveUpHistory(decoding);
    }, SUBTITLE_WAIT_MS);
    readSubtitles(run.subtitle).catch(() => {
      // Turned off or stopped with the run: nothing to say.
      if (subtitlesSignal.aborted) return;

      // The feed broke, and the picture plays on. What a decoder drew waits for an end that
      // won't come, so it goes; lines of text end by themselves.
      if (decoding) clearSubtitles(video);
      showsFrom = null;
      say("unavailable");
    });
  }

  video.src = objectUrl;
  play().catch((cause: unknown) => {
    if (abort.signal.aborted) return;
    fail(
      isEngineError(cause)
        ? cause
        : { kind: "media", detail: cause instanceof Error ? cause.message : String(cause) },
    );
  });

  return {
    onPlayback: observation.listen,
    started,
    onFailure(listener) {
      failureListener = listener;

      if (pendingFailure) {
        listener(pendingFailure);
        pendingFailure = null;
      }
    },
    onEnded(listener) {
      endedListener = listener;
    },
    onSubtitles(listener) {
      stateListener = listener;
      listener(state);
    },
    position: () => video.currentTime,
    played: () => played,
    seekWithin(position) {
      const ranges = buffer?.buffered;

      if (!ranges) return false;

      for (let index = 0; index < ranges.length; index++) {
        if (position >= ranges.start(index) && position < ranges.end(index) - 0.5) {
          video.currentTime = position;

          return true;
        }
      }

      return false;
    },
    hideSubtitles() {
      stateListener = null;
      subtitlesOff.abort();
      clearSubtitles(video);
      showsFrom = null;
      say("recovered");
    },
    readingAhead() {
      if (!settled && !finished) lastReadAheadAt = Date.now();
    },
    info: () => ({
      width: video.videoWidth || null,
      height: video.videoHeight || null,
      fps: null,
      videoCodec: codecs?.split(",")[0] ?? null,
      audioCodec: codecs?.split(",")[1] ?? null,
      audioChannels: null,
    }),
    destroy() {
      if (abort.signal.aborted) return;
      finished = true;
      observation.stop();
      stopWatching();
      abort.abort();

      if (!settled) reject({ kind: "network", detail: "Stopped." } satisfies EngineError);
      clearSubtitles(video);
      video.pause();
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(objectUrl);
      releaseSound();
    },
  };
}

const CODECS: readonly SubtitleCodec[] = ["pgs", "dvb", "teletext", "captions"];

/** Marks a rejected transport operation at its boundary, without interpreting its message. */
function networkFailure(cause: unknown): never {
  throw {
    kind: "network",
    detail: cause instanceof Error ? cause.message : String(cause),
  } satisfies EngineError;
}

function isCodec(value: string | null): value is SubtitleCodec {
  return CODECS.some((codec) => codec === value);
}
