// How local playback sounds: delayed behind the picture, trimmed against a stream's packet
// advance for earlier sound, and leveled, the same for every engine and route (direct, converted,
// a title or a download), as every one of them plays in a media element. The engines attach the
// element they play in (with any active media-timeline packet advance) and detach it when they
// stop. With the stream's own sound nothing here runs: Chromium plays the element as it always
// has. The first active delay or leveling routes attached elements through Web Audio, and an
// element stays routed for as long as the window lives, since Chromium can route an element only
// once. With adjustments back at their defaults that route retains the AudioContext output
// latency.
//
// A receiver on the network plays what it is sent; nothing here reaches it.
import {
  DEFAULT_PLAYBACK_ADJUSTMENTS,
  SOUND_DELAY_MAX_MS,
  type PlaybackAdjustments,
} from "@mrstreamer/contracts/preferences";

export type SoundAdjustments = Pick<PlaybackAdjustments, "soundDelayMs" | "leveling"> & {
  readonly soundAdvanceMs?: number;
};

type ChainAdjustments = Pick<PlaybackAdjustments, "soundDelayMs" | "leveling">;

export interface SoundAttachmentOptions {
  /** Media-timeline video shift (+ms) applied to this element's stream, or 0 when delay-only. */
  readonly packetAdvanceMs?: number;
  /** Whether earlier sound is permitted for this route (defaults to true). */
  readonly supported?: boolean;
}

/** Callable detach handle returned by `attachSound`, with setters scoped to this attachment. */
export type SoundAttachment = (() => void) & {
  setPacketAdvance(packetAdvanceMs: number): void;
  setSupported(supported: boolean): void;
};

/**
 * Leveling: a gentle compressor raises quiet passages through its own makeup gain, and a limiter
 * after it reduces peaks. Each looks ahead a few milliseconds, which is the latency
 * leveling adds to the sound.
 */
const LEVELER = { threshold: -30, knee: 20, ratio: 4, attack: 0.01, release: 0.3 } as const;
const LIMITER = { threshold: -3, knee: 0, ratio: 20, attack: 0.001, release: 0.05 } as const;

/** A delay change glides over this many seconds, rather than clicking. */
const DELAY_GLIDE_S = 0.02;

/** One element's (or one measurement's) processing, from its input to its output. */
interface SoundChain {
  readonly output: AudioNode;
  set(adjustments: ChainAdjustments): void;
  flush(): void;
}

/**
 * Effective Web Audio DelayNode time in milliseconds for an element playing at `playbackRate`
 * with `packetAdvanceMs` media-timeline video shift.
 *
 * - Delay (`soundDelayMs > 0`): holds audio back by `soundDelayMs` (plus any outgoing packet
 *   advance during a reload transition).
 * - Earlier sound (`soundAdvanceMs > 0`): on a delay-only route (`packetAdvanceMs === 0`), returns
 *   0 so an unsupported stream never starts with an offset; on a shifted route, trims the coarse
 *   `packetAdvanceMs / playbackRate` wall-clock advance down to the requested `soundAdvanceMs`.
 */
export function effectiveSoundDelayMs(
  sound: SoundAdjustments,
  packetAdvanceMs = 0,
  playbackRate = 1,
  supported = true,
): number {
  const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
  const advanceWallMs = Math.max(0, packetAdvanceMs) / rate;
  const advance = supported ? (sound.soundAdvanceMs ?? 0) : 0;
  const signedOffsetMs = sound.soundDelayMs > 0 ? sound.soundDelayMs : -advance;

  return Math.max(0, Math.min(SOUND_DELAY_MAX_MS, advanceWallMs + signedOffsetMs));
}

/**
 * Builds the processing between `input` and the returned output in `context`: the one chain both
 * the window's playback and the offline measurements of it use. Channels pass through the delay as
 * they come; leveling processes each output channel independently.
 *
 * @public `scripts/picture-sound.ts` of the verification skill bundles this module to measure it.
 */
export function soundChain(context: BaseAudioContext, input: AudioNode): SoundChain {
  const output = context.createGain();
  output.channelCountMode = "max";

  let current: ChainAdjustments = {
    soundDelayMs: DEFAULT_PLAYBACK_ADJUSTMENTS.soundDelayMs,
    leveling: DEFAULT_PLAYBACK_ADJUSTMENTS.leveling,
  };

  let disconnect = () => {};
  let delay: DelayNode;

  const rebuild = () => {
    disconnect();
    delay = context.createDelay(SOUND_DELAY_MAX_MS / 1000 + 0.1);
    delay.channelCountMode = "max";
    delay.delayTime.value = current.soundDelayMs / 1000;
    input.connect(delay);
    const nodes: AudioNode[] = [delay];

    if (current.leveling) {
      // One mono processor per device channel avoids the compressor's stereo downmix.
      const count = context.destination.channelCount;
      const split = context.createChannelSplitter(count);
      const merge = context.createChannelMerger(count);
      // Apply the device's ordinary speaker mix before splitting. A stereo device must still
      // hear a surround source's centre/dialogue channel, rather than dropping extra channels.
      const deviceMix = context.createGain();
      deviceMix.channelCount = count;
      deviceMix.channelCountMode = "explicit";
      deviceMix.channelInterpretation = "speakers";
      delay.connect(deviceMix);
      deviceMix.connect(split);
      nodes.push(deviceMix, split, merge);

      for (let channel = 0; channel < count; channel++) {
        const leveler = new DynamicsCompressorNode(context, { ...LEVELER, channelCount: 1 });
        const limiter = new DynamicsCompressorNode(context, { ...LIMITER, channelCount: 1 });
        split.connect(leveler, channel);
        leveler.connect(limiter);
        limiter.connect(merge, 0, channel);
        nodes.push(leveler, limiter);
      }

      merge.connect(output);
    } else delay.connect(output);
    disconnect = () => {
      input.disconnect(delay);

      for (const node of nodes) node.disconnect();
    };
  };

  rebuild();

  return {
    output,
    set(adjustments) {
      const changed = current.leveling !== adjustments.leveling;
      current = adjustments;

      if (changed) rebuild();
      else
        delay.delayTime.setTargetAtTime(
          current.soundDelayMs / 1000,
          context.currentTime,
          DELAY_GLIDE_S,
        );
    },
    flush: rebuild,
  };
}

interface NormalizedSound {
  readonly soundDelayMs: number;
  readonly soundAdvanceMs: number;
  readonly leveling: boolean;
}

const soundOf = ({
  soundDelayMs,
  soundAdvanceMs = 0,
  leveling,
}: SoundAdjustments): NormalizedSound => ({
  soundDelayMs,
  soundAdvanceMs,
  leveling,
});

let current: NormalizedSound = soundOf(DEFAULT_PLAYBACK_ADJUSTMENTS);
let context: AudioContext | null = null;

interface Attachment {
  packetAdvanceMs: number;
  supported: boolean;
}

interface AttachedElement {
  readonly holders: Attachment[];
  readonly onRateChange: () => void;
}

/** Each element engines play in, with active holders in attach order: one may start before another stops. */
const attached = new Map<HTMLMediaElement, AttachedElement>();
let reportSound: ((cause: unknown | null) => void) | undefined;
const resumes = new WeakMap<HTMLMediaElement, object>();

function activeHolder(element: HTMLMediaElement): Attachment | undefined {
  return attached.get(element)?.holders.at(-1);
}

function elementChainAdjustments(element: HTMLMediaElement): ChainAdjustments {
  const holder = activeHolder(element);

  return {
    soundDelayMs: effectiveSoundDelayMs(
      current,
      holder?.packetAdvanceMs ?? 0,
      element.playbackRate,
      holder?.supported ?? true,
    ),
    leveling: current.leveling,
  };
}

function needsRoute(element: HTMLMediaElement): boolean {
  const effective = elementChainAdjustments(element);

  return effective.soundDelayMs > 0 || effective.leveling;
}

/** Lifecycle results belong to this attachment, latest resume and adjustment command only. */
function observeSound(element: HTMLMediaElement, action: () => Promise<void>): void {
  const entry = attached.get(element);
  const report = reportSound;
  const attempt = {};
  resumes.set(element, attempt);

  const settled = (cause: unknown | null) => {
    if (
      entry === attached.get(element) &&
      resumes.get(element) === attempt &&
      report === reportSound
    )
      report?.(cause);
  };

  void action().then(() => settled(null), settled);
}

const routes = new WeakMap<HTMLMediaElement, SoundChain>();

/** Routes `element` through its chain, made the first time, and connects it to the speakers. */
async function route(element: HTMLMediaElement): Promise<void> {
  context ??= new AudioContext({ latencyHint: "interactive" });
  const speakers = context.destination;
  // Keep every channel the device takes, as Chromium does without Web Audio.
  speakers.channelCount = speakers.maxChannelCount;
  let chain = routes.get(element);

  if (!chain) {
    chain = soundChain(context, context.createMediaElementSource(element));
    routes.set(element, chain);
    const owned = chain;

    const reset = () => {
      resumes.delete(element);
      owned.flush();
      owned.output.disconnect();
    };

    for (const event of ["pause", "seeking", "emptied", "loadstart"])
      element.addEventListener(event, reset);

    const reconnect = () => {
      if (!attached.has(element)) return;
      owned.set(elementChainAdjustments(element));
      owned.output.disconnect();
      owned.output.connect(speakers);
      observeSound(element, () => context!.resume());
    };

    element.addEventListener("playing", reconnect);
    element.addEventListener("seeked", () => {
      if (!element.paused) reconnect();
    });
  }

  chain.set(elementChainAdjustments(element));
  chain.output.disconnect();
  chain.output.connect(speakers);
  // A window may have opened its context before any playback; sound needs it running.
  await context.resume();
}

/**
 * An engine plays in `element` from now on, and it sounds as the adjustments say. Returns the
 * function the engine calls once it stopped; a routed element nobody holds is let go, so it can be
 * freed.
 */
export function attachSound(
  element: HTMLMediaElement,
  options?: SoundAttachmentOptions,
): SoundAttachment {
  let entry = attached.get(element);

  if (!entry) {
    const onRateChange = () => {
      if (!attached.has(element)) return;
      const chain = routes.get(element);

      if (chain) chain.set(elementChainAdjustments(element));
      else if (needsRoute(element)) observeSound(element, () => route(element));
    };

    entry = { holders: [], onRateChange };
    attached.set(element, entry);
    element.addEventListener("ratechange", onRateChange);
  }

  const holder: Attachment = {
    packetAdvanceMs: options?.packetAdvanceMs ?? 0,
    supported: options?.supported ?? true,
  };

  entry.holders.push(holder);

  if (routes.has(element) || needsRoute(element)) observeSound(element, () => route(element));
  let held = true;

  const syncIfActive = () => {
    if (!held || activeHolder(element) !== holder) return;

    if (routes.has(element) || needsRoute(element)) observeSound(element, () => route(element));
  };

  const detach = () => {
    if (!held) return;
    held = false;
    const index = entry.holders.indexOf(holder);

    if (index >= 0) entry.holders.splice(index, 1);

    if (entry.holders.length > 0) {
      if (routes.has(element) || needsRoute(element)) observeSound(element, () => route(element));

      return;
    }

    element.removeEventListener("ratechange", entry.onRateChange);
    attached.delete(element);
    resumes.delete(element);
    routes.get(element)?.flush();
    routes.get(element)?.output.disconnect();
  };

  return Object.assign(detach, {
    setPacketAdvance(packetAdvanceMs: number) {
      if (!held || holder.packetAdvanceMs === packetAdvanceMs) return;
      holder.packetAdvanceMs = packetAdvanceMs;
      syncIfActive();
    },
    setSupported(supported: boolean) {
      if (!held || holder.supported === supported) return;
      holder.supported = supported;
      syncIfActive();
    },
  });
}

/**
 * Applies `adjustments` to every attached element at once. Subsequent lifecycle resumes report
 * their error, or null on success, to this command until another command replaces it.
 */
export async function setSound(
  adjustments: SoundAdjustments,
  report?: (cause: unknown | null) => void,
): Promise<void> {
  reportSound = report;
  const next = soundOf(adjustments);

  if (
    current.soundDelayMs === next.soundDelayMs &&
    current.soundAdvanceMs === next.soundAdvanceMs &&
    current.leveling === next.leveling &&
    context?.state !== "suspended"
  )
    return;
  current = next;

  for (const element of attached.keys()) {
    if (routes.has(element) || needsRoute(element)) await route(element);
  }
}

/** Discards buffered sound before an engine switches its audio track. */
export function flushSound(element: HTMLMediaElement): void {
  resumes.delete(element);
  routes.get(element)?.flush();
}
