import { lazy, type Infer } from "@mrstreamer/contracts/lazy";
import type { DownloadedSubtitle } from "@mrstreamer/contracts/online-subtitles";
import {
  PhoneSubDLReply,
  requestedLanguage,
  subdlDownload as downloadSubDL,
  subdlSearch as searchSubDL,
  type SubDLFile,
  type SubDLQuery,
  type SubtitleFailureReason as ServiceFailureReason,
} from "@mrstreamer/core/subtitles/subdl";
import { subtitleTextBytes } from "@mrstreamer/core/subtitles/text-file";
import { type } from "arktype";

export {
  SubtitleFailure,
  type SubDLQuery as SubtitleQuery,
} from "@mrstreamer/core/subtitles/subdl";

export type SubtitleFailureReason =
  ServiceFailureReason | "read" | "not-saved" | "timing" | "timing-limit" | "selection-save";

export interface FoundSubtitle {
  readonly id: string;
  readonly language: string;
  readonly release: string;
  readonly hearingImpaired: boolean;
  readonly format: "SubRip" | "WebVTT" | "Text";
}

/** A result with its file, kept here: the sheet sees only its id. */
export interface Candidate extends SubDLFile {
  readonly format: FoundSubtitle["format"];
}

// Unlike the iPhone app, a subtitle record's own format is read, and its files needn't name an
// episode, as a movie's don't.
const Reply = lazy(() =>
  PhoneSubDLReply().merge({
    "subtitles?": type({
      "language?": "string <= 64",
      "lang?": "string <= 64",
      "release_name?": "string <= 1024",
      "name?": "string <= 1024",
      url: "string <= 8192",
      "hi?": "boolean",
      "format?": "string <= 16",
      "full_season?": "boolean",
      "season?": "number | null",
      "episode?": "number | null",
      "unpack_files?": type({
        language: "string <= 64",
        name: "string <= 1024",
        "release_name?": "string <= 1024",
        "season?": "number",
        "episode?": "number",
        format: "string <= 16",
        url: "string <= 8192",
        "hi?": "boolean",
      })
        .array()
        .atMostLength(1000),
    })
      .array()
      .atMostLength(100),
  }),
);

type Subtitle = NonNullable<Infer<typeof Reply>["subtitles"]>[number];

/** The results this player can show, and the format of each one it can't. */
export async function subdlSearch(
  key: string,
  query: SubDLQuery & { readonly languages: readonly string[] },
  signal: AbortSignal,
): Promise<{ candidates: readonly Candidate[]; unsupported: readonly string[] }> {
  const unsupported: string[] = [];

  const filesOf = (sub: Subtitle): readonly Candidate[] => {
    const results: Candidate[] = [];

    const files = sub.unpack_files?.filter(
      (file) =>
        query.kind === "movie" || (file.season === query.season && file.episode === query.episode),
    );

    if (files?.length) {
      for (const file of files) {
        if (!requestedLanguage(file.language, query.languages)) continue;

        if (!/^(srt|vtt)$/i.test(file.format)) {
          unsupported.push(file.format);
          continue;
        }

        results.push({
          format: file.format.toLowerCase() === "srt" ? "SubRip" : "WebVTT",
          url: file.url,
          language: requestedLanguage(file.language, query.languages),
          release: file.release_name ?? file.name,
          hearingImpaired: file.hi ?? false,
        });
      }
    } else if (
      !sub.full_season &&
      (sub.language || sub.lang) &&
      (query.kind === "movie" || (sub.season === query.season && sub.episode === query.episode))
    ) {
      if (!requestedLanguage(sub.language ?? sub.lang ?? "", query.languages)) return results;

      const format =
        sub.format?.toLowerCase() ??
        [sub.release_name, sub.name, sub.url].flatMap((name) => {
          const match = /\.(srt|vtt|ass|ssa|sub|idx|ttml|smi|sbv|sup)(?:\.zip)?$/i.exec(name ?? "");

          return match ? [match[1]!.toLowerCase()] : [];
        })[0];

      if (format && !/^(srt|vtt)$/.test(format)) {
        unsupported.push(format);

        return results;
      }

      results.push({
        format: format === "srt" ? "SubRip" : format === "vtt" ? "WebVTT" : "Text",
        url: sub.url,
        language: requestedLanguage(sub.language ?? sub.lang ?? "", query.languages),
        release: sub.release_name ?? sub.name ?? "",
        hearingImpaired: sub.hi ?? false,
      });
    }

    return results;
  };

  const candidates = await searchSubDL(key, query, signal, {
    read: (json) => Reply()(JSON.parse(json)),
    files: filesOf,
  });

  return { candidates, unsupported };
}

export async function subdlDownload(
  candidate: Candidate,
  signal: AbortSignal,
  unpack: (bytes: Uint8Array) => Promise<Uint8Array>,
): Promise<DownloadedSubtitle> {
  const subtitle = await downloadSubDL(candidate, signal, {
    unpack: async (bytes) => new Uint8Array(await unpack(bytes)),
    cues: subtitleTextBytes,
  });

  return { ...subtitle, hearingImpaired: candidate.hearingImpaired };
}
