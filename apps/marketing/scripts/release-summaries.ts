// What each stable release changed for desktop users, in a few words, written by hand for the
// Releases page (scripts/pages.ts). GitHub's own notes list every merged pull request, including
// work for iPhone, Android, tests and tooling, so the page links them as the complete notes and
// shows these instead. Nothing here is picked out of the notes automatically.
//
// Check every line against the release's pull requests before adding it. "Fixed" names only what
// was wrong in the release before: a repair to something new in the same release is part of that
// new feature. A release without an entry shows its complete notes instead.

export interface ReleaseSummary {
  /** The release's row in the history: a few short sentences. */
  readonly line: string;
  /** For the newest release: what is new, most useful first. */
  readonly new?: readonly string[];
  /** For the newest release: what was wrong in the release before and now works. */
  readonly fixed?: readonly string[];
}

export type ReleaseSummaries = Readonly<Record<string, ReleaseSummary>>;

/** The first releases share one row, up to and including this version. */
export const FIRST_RELEASES = {
  through: "0.0.15",
  line: "Downloads, five interface languages, catch-up with the TV Guide, subtitle controls under CC.",
} as const;

export const RELEASE_SUMMARIES: ReleaseSummaries = {
  "0.0.24": {
    line: "Multiview, live pause and rewind, profiles, collections and a sleep timer.",
    new: [
      "Multiview: watch live channels side by side",
      "Pause and rewind live TV",
      "Watch a recording while it records",
      "Profiles with their own lists and progress, and kids profiles",
      "Personal and smart movie and series collections",
      "Follow series, mark titles watched and see your history",
      "Browse people and film franchises",
      "Sleep timer and seek steps",
      "See and remap playback shortcuts",
      "Sound delay, volume leveling, aspect, crop and zoom",
      "Deinterlacing for interlaced H.264 channels",
      "Recording conflict previews, priorities and retention",
      "Downloads keep going after the window closes, in folders you choose",
      "Search every guide day, in three guide sizes",
      "Watch and Record share one provider connection",
      "Arabic subtitles saved in Windows-1256 load",
    ],
    fixed: [
      "Ordinary SubDL subtitles are included",
      "Times follow a new time zone, no relaunch",
      "Season labels in the app's language",
      "The volume control stays clear of AirPlay",
      "Scheduled recordings that can't start say missed or busy",
      "The recording channel limit is explained",
      "Posters and focused credits stay fully in view",
      "Series show related titles after their episodes",
      "A copy keeps its place after you close a receiver",
      "A failed download recovery stays visible and retryable",
    ],
  },
  "0.0.23": {
    line: "Record live TV and schedule recordings. Install as a strict Snap. Arabic subtitles.",
  },
  "0.0.22": {
    line: "Live HLS starts at a quality the connection can hold. Healthy catalogues show while another provider waits.",
  },
  "0.0.21": {
    line: "A reminder when Stable falls behind. Channel names get their own line. Discord announcements.",
  },
  "0.0.20": {
    line: "Pause downloads and reorder the queue. Your own channel lists. Programme reminders.",
  },
  "0.0.19": {
    line: "Homebrew on the download page. Refreshed dependencies.",
  },
  "0.0.18": {
    line: "Pacman owns updates on Arch Linux. Faster browsing and caption scanning.",
  },
  "0.0.17": {
    line: "Improved Live TV browsing, settings and playback.",
  },
  "0.0.16": {
    line: "VP8, VP9 and AV1 titles play. Playback failure diagnostics.",
  },
};
