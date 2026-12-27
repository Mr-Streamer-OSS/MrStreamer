// Sound and subtitle tracks as the viewer chooses them: named in their own language ("Deutsch",
// "Nederlands"), with what sets them apart, and which ones play unless the viewer picks. A file's
// or a channel's tracks are named from what a probe finds; an HLS stream's by the names its
// playlist gives them.
import type {
  AudioTrack,
  ChannelTracks,
  SubtitleFormat,
  SubtitleTrack,
} from "@mrstreamer/contracts/playback";
import { type PlainKey, t } from "../i18n.ts";

/**
 * ISO 639-2 bibliographic codes, as files often carry them, and the codes Intl knows them by.
 * Every other code Intl reads as it is.
 */
// prettier-ignore
const BIBLIOGRAPHIC: Readonly<Record<string, string>> = {
  alb: "sq", arm: "hy", baq: "eu", bur: "my", chi: "zh", cze: "cs", dut: "nl", fre: "fr",
  geo: "ka", ger: "de", gre: "el", ice: "is", mac: "mk", mao: "mi", may: "ms", per: "fa",
  rum: "ro", slo: "sk", tib: "bo", wel: "cy",
};

/** Codes that name no language. */
const UNKNOWN = new Set(["und", "unk", "mis", "mul", "zxx", "qaa"]);

/** The code Intl and the viewer's remembered choice use: "ger" and "deu" both give "de". */
export function languageCode(code: string | null | undefined): string | null {
  const lower = code?.trim().toLowerCase();

  if (!lower || UNKNOWN.has(lower)) return null;
  const mapped = BIBLIOGRAPHIC[lower] ?? lower;

  try {
    return Intl.getCanonicalLocales(mapped)[0]?.split("-")[0] ?? null;
  } catch {
    return null;
  }
}

/** "Nederlands" for "dut", "English" for "eng"; null when the code names no known language. */
export function languageName(code: string | null | undefined): string | null {
  const canonical = languageCode(code);

  if (!canonical) return null;

  try {
    const name = new Intl.DisplayNames([canonical], { type: "language" }).of(canonical);

    if (!name || name.toLowerCase() === canonical) return null;

    return name.charAt(0).toLocaleUpperCase(canonical) + name.slice(1);
  } catch {
    return null;
  }
}

/**
 * `languageName` that keeps a region the code names: "Português (Brasil)" for "pt-BR" beside
 * "Português (Portugal)" for "pt-PT". Without a region it is `languageName`.
 */
export function regionalLanguageName(code: string | null | undefined): string | null {
  const language = languageCode(code);
  const plain = languageName(language);

  if (!language || !plain) return plain;

  try {
    const { region } = new Intl.Locale(code!.trim());

    const name =
      region && new Intl.DisplayNames([language], { type: "language" }).of(`${language}-${region}`);

    return name ? name.charAt(0).toLocaleUpperCase(language) + name.slice(1) : plain;
  } catch {
    return plain;
  }
}

/** What a probe knows about a track, before it has a label. */
export interface TrackFacts {
  readonly id: number;
  readonly language: string | null;
  /** The file's own name for the track: "English [Forced]", "Commentary". */
  readonly name: string | null;
  readonly default: boolean;
}

export interface AudioFacts extends TrackFacts {
  readonly channels: number | null;
  /** Describes the picture for viewers who can't see it. */
  readonly description: boolean;
  /** Codec name when known, used to tell otherwise identical tracks apart. */
  readonly codec?: string | null;
}

export interface SubtitleFacts extends TrackFacts {
  /** A teletext page, DVB subtitle page or caption channel within the track; null for one. */
  readonly page: number | null;
  readonly format: SubtitleFormat;
  readonly forced: boolean;
  readonly hearingImpaired: boolean;
  /** Codec name when known, used to tell otherwise identical tracks apart. */
  readonly codec?: string | null;
}

/** "English · 5.1", "Español · Stereo · Commentary". */
export function audioTracks(tracks: readonly AudioFacts[]): AudioTrack[] {
  const labelled = tracks.map((track) => {
    const parts = [languageName(track.language) ?? t("Sound"), layout(track.channels)];

    if (track.name && /comment/i.test(track.name)) parts.push(t("Commentary"));
    else if (track.description || (track.name && /descri/i.test(track.name))) {
      parts.push(t("Audio description"));
    }

    return { track, label: parts.filter(Boolean).join(" · ") };
  });

  return distinct(labelled).map(({ track, label }) => ({
    id: track.id,
    language: languageCode(track.language),
    label,
    default: track.default,
  }));
}

/** "Nederlands", "English · SDH", "Deutsch · Forced", "Captions". */
export function subtitleTracks(tracks: readonly SubtitleFacts[]): SubtitleTrack[] {
  const labelled = tracks.map((track) => {
    const parts = [
      languageName(track.language) ??
        (track.format === "captions" ? t("Captions") : t("Subtitles")),
    ];

    if (track.forced || (track.name && /forced/i.test(track.name))) parts.push(t("Forced"));

    if (track.hearingImpaired || (track.name && /\b(sdh|cc)\b|hearing/i.test(track.name))) {
      parts.push(t("SDH"));
    }

    return { track, label: parts.join(" · ") };
  });

  return apart(labelled).map(({ track, label }) => ({
    id: track.id,
    page: track.page,
    format: track.format,
    language: languageCode(track.language),
    label,
    forced: track.forced || (track.name !== null && /forced/i.test(track.name)),
    default: track.default,
  }));
}

/**
 * A sound or subtitle rendition of an HLS stream as its playlist declares it (#EXT-X-MEDIA), or a
 * caption channel the stream declares or carries in its picture.
 */
export interface RenditionFacts {
  /** A number that stays the rendition's own; pass it back to choose it. */
  readonly id: number;
  /** NAME as written: "English", "Director's commentary", or only a language's code, "eng". */
  readonly name: string | null;
  /** LANGUAGE as written, or null. */
  readonly language: string | null;
  readonly default: boolean;
  readonly forced: boolean;
  /**
   * CHARACTERISTICS says it is made for viewers who can't see the picture, as sound that
   * describes it, or can't hear the sound, as subtitles that describe that.
   */
  readonly accessible: boolean;
}

export interface SubtitleRenditionFacts extends RenditionFacts {
  /** A caption channel (1 for CC1); null for a subtitle rendition. */
  readonly page: number | null;
  readonly format: "text" | "captions";
}

/**
 * An HLS stream's sound renditions as the viewer chooses them: by the name the stream gives
 * each, "Director's commentary"; by its language where that name is missing or only the
 * language's code, "eng"; else "Track 2", by its place in the list.
 */
export function renditionAudio(renditions: readonly RenditionFacts[]): AudioTrack[] {
  const labelled = renditions.map((rendition, at) =>
    named(rendition, t("Track {number}", { number: String(at + 1) }), [
      rendition.accessible && t("Audio description"),
    ]),
  );

  return distinct(labelled).map(({ track, label }) => ({
    id: track.id,
    language: track.language,
    label,
    default: track.default,
  }));
}

/**
 * An HLS stream's subtitle renditions, as text, and its caption channels, named as its sound
 * renditions are. Captions without a name or a language read "Captions".
 */
export function renditionSubtitles(renditions: readonly SubtitleRenditionFacts[]): SubtitleTrack[] {
  const labelled = renditions.map((rendition, at) =>
    named(
      rendition,
      rendition.format === "captions"
        ? t("Captions")
        : t("Track {number}", { number: String(at + 1) }),
      [rendition.forced && t("Forced"), rendition.accessible && t("SDH")],
    ),
  );

  return apart(labelled).map(({ track, label }) => ({
    id: track.id,
    page: track.page,
    format: track.format,
    language: track.language,
    label,
    forced: track.forced,
    default: track.default,
  }));
}

/**
 * A rendition with its label: the stream's own name for it, as it is. A name that is missing, or
 * only a language's code ("eng", "DE"), gives way to the language's own name, else `fallback`,
 * with the `marks` that set the rendition apart. The language is the one declared, else the one
 * such a name is the code of.
 */
function named<T extends RenditionFacts>(
  rendition: T,
  fallback: string,
  marks: readonly (string | false)[],
) {
  const name = rendition.name?.trim() || null;
  const coded = name !== null && /^[a-z]{2,3}$/i.test(name) && languageName(name) !== null;
  const own = coded ? null : name;
  const language = languageCode(rendition.language) ?? (coded ? languageCode(name) : null);

  return {
    // The name is the label or says nothing more, so it tells no two renditions apart.
    track: { ...rendition, name: null, language },
    label: own ?? [languageName(language) ?? fallback, ...marks].filter(Boolean).join(" · "),
  };
}

/**
 * Subtitle tracks that read the same in different formats, as a channel's teletext and DVB
 * subtitles in one language, told apart by format before anything else.
 */
function apart<T extends TrackFacts & { readonly format: SubtitleFormat }>(
  labelled: readonly { track: T; label: string }[],
): { track: T; label: string }[] {
  const told = labelled.map(({ track, label }) => {
    const twins = labelled.filter((other) => other.label === label);

    return twins.some((other) => other.track.format !== track.format)
      ? { track, label: `${label} · ${t(FORMAT_NAMES[track.format])}` }
      : { track, label };
  });

  return distinct(told);
}

const FORMAT_NAMES = {
  text: "Text",
  picture: "Picture",
  teletext: "Teletext",
  captions: "Captions",
} as const satisfies Record<SubtitleFormat, PlainKey>;

const CODEC_LABELS: Readonly<Record<string, string>> = {
  aac: "AAC",
  "aac-pce": "AAC",
  "aac-latm": "AAC",
  mp3: "MP3",
  mp2: "MP2",
  ac3: "AC3",
  eac3: "E-AC-3",
  dts: "DTS",
  opus: "Opus",
  flac: "FLAC",
  subrip: "SRT",
  srt: "SRT",
  ass: "ASS",
  ssa: "SSA",
  mov_text: "MOV Text",
  webvtt: "WebVTT",
  hdmv_pgs_subtitle: "PGS",
  dvd_subtitle: "DVD",
  dvb_subtitle: "DVB",
  xsub: "XSUB",
  dvb_teletext: "Teletext",
  eia_608: "EIA-608",
};

function codecLabel(codec: string | null | undefined): string | null {
  const trimmed = codec?.trim();

  if (!trimmed) return null;

  return CODEC_LABELS[trimmed.toLowerCase()] ?? trimmed.toUpperCase();
}

function countLabels(labelled: readonly { label: string }[]): Map<string, number> {
  const counts = new Map<string, number>();

  for (const { label } of labelled) counts.set(label, (counts.get(label) ?? 0) + 1);

  return counts;
}

/**
 * Tracks that would read the same get the file's own name after them, then their codec when that
 * tells colliding tracks apart, and finally a number when duplicates still remain:
 * "Español · 5.1 · Surround · AC3", "Español · 5.1 · Surround · DTS", "Español · Full · 2".
 */
function distinct<T extends TrackFacts & { readonly codec?: string | null }>(
  labelled: readonly { track: T; label: string }[],
): { track: T; label: string }[] {
  const baseCounts = countLabels(labelled);

  const withName = labelled.map(({ track, label }) => {
    if ((baseCounts.get(label) ?? 0) < 2) return { track, label };
    const name = track.name?.trim();

    return name && !label.includes(name)
      ? { track, label: `${label} · ${name}` }
      : { track, label };
  });

  const nameCounts = countLabels(withName);
  const codecsByLabel = new Map<string, Set<string | null>>();

  for (const { track, label } of withName) {
    if ((nameCounts.get(label) ?? 0) < 2) continue;
    let group = codecsByLabel.get(label);

    if (!group) {
      group = new Set();
      codecsByLabel.set(label, group);
    }

    group.add(codecLabel(track.codec));
  }

  const withCodec = withName.map(({ track, label }) => {
    if ((codecsByLabel.get(label)?.size ?? 0) < 2) return { track, label };
    const codec = codecLabel(track.codec);

    return codec && !label.toLowerCase().includes(codec.toLowerCase())
      ? { track, label: `${label} · ${codec}` }
      : { track, label };
  });

  const finalCounts = countLabels(withCodec);
  const used = new Set(withCodec.map(({ label }) => label));
  const seen = new Map<string, number>();

  return withCodec.map(({ track, label }) => {
    if ((finalCounts.get(label) ?? 0) < 2) return { track, label };
    let index = (seen.get(label) ?? 0) + 1;

    while (used.has(`${label} · ${index}`)) index++;
    seen.set(label, index);
    const disambiguated = `${label} · ${index}`;
    used.add(disambiguated);

    return { track, label: disambiguated };
  });
}

function layout(channels: number | null): string | null {
  switch (channels) {
    case null:
      return null;
    case 1:
      return t("Mono");
    case 2:
      return t("Stereo");
    case 6:
      return "5.1";
    case 8:
      return "7.1";
    default:
      return t("{channels} ch", { channels });
  }
}

/** The languages the viewer chose last time, or null for none remembered. */
export interface TrackChoice {
  readonly audioLanguage: string | null;
  /** A language, "off" when the viewer turned subtitles off, or null when never chosen. */
  readonly subtitleLanguage: string | null;
}

/**
 * The tracks to start with: the remembered sound language when the title has it, else the
 * file's default sound. Subtitles in the remembered language; else only subtitles the file marks
 * as forced for the sound's language, which translate signs and foreign lines. Only subtitles in
 * `formats`, the ones the player shows, are chosen.
 */
export function chooseTracks(
  audio: readonly AudioTrack[],
  subtitles: readonly SubtitleTrack[],
  choice: TrackChoice,
  formats: ReadonlySet<SubtitleFormat>,
): { readonly audio: number | null; readonly subtitle: SubtitleTrack | null } {
  const sound =
    audio.find((track) => choice.audioLanguage && track.language === choice.audioLanguage) ??
    audio.find((track) => track.default) ??
    audio[0] ??
    null;

  const shown = subtitles.filter((track) => formats.has(track.format));

  const wanted =
    choice.subtitleLanguage && choice.subtitleLanguage !== "off"
      ? shown.find((track) => track.language === choice.subtitleLanguage && !track.forced)
      : undefined;

  const forced =
    choice.subtitleLanguage === "off"
      ? undefined
      : shown.find((track) => track.forced && track.language === sound?.language);

  return { audio: sound?.id ?? null, subtitle: wanted ?? forced ?? null };
}

/**
 * The subtitles a channel starts with: in the remembered language, plain ones before forced, and
 * only where none of its sound tracks speaks it. On a channel that does, they are for the hard of
 * hearing, as teletext page 888 mostly is.
 */
export function channelSubtitle(
  tracks: ChannelTracks,
  subtitleLanguage: string | null,
): SubtitleTrack | null {
  const code = subtitleLanguage === "off" ? null : languageCode(subtitleLanguage);

  if (!code || tracks.audio.some((track) => track.language === code)) return null;
  const wanted = tracks.subtitles.filter((track) => track.language === code);

  return wanted.find((track) => !track.forced) ?? wanted[0] ?? null;
}
