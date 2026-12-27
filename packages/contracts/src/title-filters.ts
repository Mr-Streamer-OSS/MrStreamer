// Library filters use provider hints and tracks read on this device as separate sources.
import { type } from "arktype";
import type { AppError } from "./errors.ts";
import { lazy, type Infer } from "./lazy.ts";

export const QUALITY_HINTS = ["4k", "full-hd", "hd", "sd", "unknown"] as const;

export type QualityHint = (typeof QUALITY_HINTS)[number];

/** Each known hint's name, the same in every interface language. Apps translate Unknown. */
export const QUALITY_HINT_NAMES: Readonly<Record<Exclude<QualityHint, "unknown">, string>> = {
  "4k": "4K",
  "full-hd": "Full HD",
  hd: "HD",
  sd: "SD",
};

export const TitleFilters = lazy(() =>
  type({
    "genres?": "string[] > 0",
    "year?": { "min?": "number.integer >= 0", "max?": "number.integer >= 0" },
    /** Runtime bounds are seconds, inclusive. Unknown values never match a range. */
    "runtime?": { "min?": "number.safe >= 0", "max?": "number.safe >= 0" },
    "rating?": { "min?": "0 <= number <= 10", "max?": "0 <= number <= 10" },
    "watched?": "'watched' | 'unwatched' | 'in-progress'",
    "sourceIds?": "string[] > 0",
    "quality?": type.enumerated(...QUALITY_HINTS),
    "language?": "string > 0",
    "verified?": {
      kind: "'audio' | 'subtitles'",
      language: "string > 0",
    },
  }),
);

export type TitleFilters = Infer<typeof TitleFilters>;

export interface FilterOptions {
  readonly genres?: readonly string[];
  readonly unknownRuntime?: number;
  readonly qualities: readonly QualityHint[];
  readonly languages: readonly string[];
  readonly verified: readonly { readonly kind: "audio" | "subtitles"; readonly language: string }[];
  /** Current exact files whose tracks have been read, not the number of titles or episodes. */
  readonly files: number;
  /** Present when local verified-track records could not be read; other options remain valid. */
  readonly verifiedError?: AppError;
}
