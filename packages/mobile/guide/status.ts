import { formatDate } from "@mrstreamer/core/i18n";
import { fullCatalogue } from "../language/index.ts";
import type { GuideStatus } from "./guide.ts";
import type { GuideProblem } from "./native.ts";
import {
  GUIDE_LIMIT,
  LINK_MAX,
  MAPPING_MAX,
  NAME_MAX,
  type GuideLink,
  type GuideRefusal,
} from "./sources.ts";

// What both phones' guide screens say of a guide and of a refused change, in the words they share.
// Those that name the phone, or that a phone translates its own way, come from its app
// (`GuideWords`).

const t = fullCatalogue({}, { "nl-NL": {}, "de-DE": {}, "fr-FR": {}, "es-ES": {} });

/** What each phone says in its own words, asked for in the interface language as it shows. */
export interface GuideWords {
  /** A guide's link went somewhere it won't follow. */
  readonly redirect: () => string;
  /** The phone is out of space for a guide. */
  readonly disk: () => string;
  /** The phone couldn't read a guide. */
  readonly unavailable: () => string;
  /** It reads `count` guides at most. */
  readonly limit: (count: number) => string;
  /** A change wasn't saved. */
  readonly saving: () => string;
}

/** A line under a guide's name, marked when it says a failure. */
export interface StatusLine {
  readonly text: string;
  readonly failed?: true;
}

/** Each other download failure in plain words, as its catalogue key. */
const problems = {
  login: "The guide's server refused the link",
  http: "The guide's server answered with an error",
  network: "The guide's server didn't answer",
  xml: "That link isn't an XMLTV guide",
  gzip: "The compressed guide couldn't be opened",
  empty: "The guide has no programmes",
  ended: "The guide's programmes have all ended",
  body: "The guide is too large",
  element: "The guide has an entry too large to read",
  depth: "The guide's file is nested too deeply",
  rows: "The guide has too many programmes or channels",
  time: "The download took too long",
  reply: "The guide couldn't be read",
  busy: "The guide was busy. Try again.",
} as const satisfies Record<
  Exclude<GuideProblem, "redirect" | "disk" | "unavailable">,
  Parameters<typeof t>[0]
>;

/** What a guide's row, sheet and dialog call it: its name, else its link's host. */
export const labelOf = (link: Pick<GuideLink, "name" | "origin">) =>
  link.name ?? URL.parse(link.origin)?.host ?? link.origin;

const when = (at: number) => `${formatDate(at, "day")} ${formatDate(at, "time")}`;

/** A guide's status and a change's refusal, in `words` where the phones' differ. */
export function guideCopy(words: GuideWords) {
  const problemText = (problem: GuideProblem): string => {
    switch (problem) {
      case "redirect":
      case "disk":
      case "unavailable":
        return words[problem]();
      default:
        return t(problems[problem]);
    }
  };

  return {
    /** How a guide's download stands, as lines under its name, a failure first. */
    statusLines(status: GuideStatus, locked = false): readonly StatusLine[] {
      const kept =
        status.availability === "available" && status.fetchedAt !== null
          ? [{ text: t("Showing the guide from {time}", { time: when(status.fetchedAt) }) }]
          : [];

      if (locked) return [{ text: t("Enter the link again"), failed: true }, ...kept];

      if (status.activity === "loading") return [{ text: t("Downloading") }];

      if (status.error) return [{ text: problemText(status.error), failed: true }, ...kept];

      if (status.fetchedAt !== null)
        return [{ text: t("Updated {time}", { time: when(status.fetchedAt) }) }];

      return [{ text: t("Not downloaded yet") }];
    },
    /** Why an add, a new link or a mapping wasn't taken. */
    refusalText(refusal: GuideRefusal): string {
      switch (refusal) {
        case "address":
          return t("That isn't a web link");
        case "duplicate":
          return t("That guide is added already");
        case "name":
          return t("A name can't be a link");
        case "limit":
          return words.limit(GUIDE_LIMIT);
        case "long":
          return t("A guide id is at most {count} bytes", { count: MAPPING_MAX });
        case "long-link":
          return t("A link is at most {count} characters", { count: LINK_MAX });
        case "long-name":
          return t("A name is at most {count} characters", { count: NAME_MAX });
        case "saving":
          return words.saving();
      }
    },
  };
}
