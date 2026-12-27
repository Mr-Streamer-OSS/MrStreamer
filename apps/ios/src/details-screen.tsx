import type {
  Episode,
  EpisodeDetails,
  SeriesDetails,
  Title,
  TitleDetails,
  TitleKind,
  TitleRef,
} from "@mrstreamer/contracts/ondemand";
import { formatBytes, formatDate } from "@mrstreamer/core/i18n";
import { ownedId, ownedKey, sameOwned, type OwnedId } from "@mrstreamer/contracts/subscription";
import type { EpisodeMark, SeriesViewing, TitleProgress } from "@mrstreamer/contracts/viewing";
import { versionOptions } from "@mrstreamer/core/ondemand/version-options";
import { automaticVersion, runtime, timeLeftOf } from "@mrstreamer/core/viewing/continue";
import { continuation, episodeStates } from "@mrstreamer/core/viewing/episodes";
import { episodeLabel } from "@mrstreamer/core/ondemand/names";
import { SymbolView, type SFSymbol } from "expo-symbols";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionSheetIOS,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type AccessibilityActionEvent,
} from "react-native";
import {
  actionsOf,
  DownloadButton,
  downloadAction,
  showActions,
  stateWord,
  type DownloadAction,
} from "./download-controls.tsx";
import { useDownloadOf } from "./downloads.ts";
import { Glass } from "./glass.tsx";
import { useLocale } from "./i18n/catalogue.ts";
import { inLanguage, t } from "./i18n/library.ts";
import {
  failureOf,
  resumeEpisode,
  resumeMovie,
  resumeSeries,
  useFailure,
  type Failure,
} from "./play-title.ts";
import { request, type Request } from "./playback.ts";
import { useRead, type Loaded } from "./read.ts";
import { tabSides, useContentWidth } from "./content-width.ts";
import { useStore } from "./store.ts";
import { members, retryTitles, useRoster } from "./account.ts";
import { appError, describeError } from "./errors.ts";
import { Docked, loadingStatus, Placeholder, PlaceholderLines, Placeholders } from "./loading.tsx";
import { openDetails, versionOf } from "./resume.ts";
import { SeriesDownloadRow } from "./series-download-row.tsx";
import { pickedVersion, pickVersion, useSavedState } from "./storage.ts";
import {
  detailsOf,
  episodesOf,
  titleOf,
  useCollections,
  useMetadataVersion,
  useTitleLists,
  type AboutStanding,
  type ShownDetails,
} from "./titles.ts";
import { Artwork, ProgressLine, Shelf, TextTabs } from "./titles-ui.tsx";
import { colors, Message, TextButton } from "./ui.tsx";
import {
  markEpisode,
  progressOf,
  relist,
  seriesViewing,
  undoMark,
  useViewing,
  useViewingStatus,
} from "./viewing.ts";
import { removeTitle, saveTitle, savedEntry, useWatchlist } from "./watchlist.ts";

// A movie's or series' details, pushed on the Movies or Series tab: the backdrop with one glass
// capsule over it (Play or Resume, Save, and for a movie Download), the facts, the version menu,
// and for a series its seasons as text tabs over episode rows with stills, how far each got and
// each one's download button, with the season's and the whole series' bulk downloads
// (series-download-row.tsx). Long-press marks an episode watched or unwatched, with the
// desktop's Undo line, and offers its download's actions. Play and Resume always stream; a
// download plays offline from its own menu, from an episode's check, and from Downloads. Closing
// Watch comes back here, as it lies over the navigation.

const NONE: readonly TitleProgress[] = [];

/** What the version menu says of a version that failed. */
function failureNote(failure: Failure | undefined): string | null {
  return failure === "file"
    ? t("Didn't play here")
    : failure === "episode"
      ? t("An episode didn't play here")
      : null;
}

/**
 * The details of the title whose version `version` (an `ownedKey`) names. `asked` when that
 * version itself was asked for, as a 4K tile or Continue watching asks: it shows over the
 * version picked before.
 */
export function DetailsScreen({
  kind,
  version,
  asked = false,
}: {
  kind: TitleKind;
  version: string;
  asked?: boolean;
}) {
  // A new language redraws the details where they stand: the version, season and scroll stay.
  useLocale();
  const lists = useTitleLists();
  const metadata = useMetadataVersion();
  const opened = useMemo(() => versionOf(version), [version]);

  const title = useMemo(
    () => (lists.kind === "ready" && opened ? titleOf(lists.index, kind, opened) : undefined),
    [lists, kind, opened, metadata],
  );

  // Its tab layout draws this route edge to edge (`title/[id]`'s `contentStyle`), so the backdrop
  // runs under the side safe-area column; everything else keeps inside `tabSides` here.
  const sides = useStore(tabSides);

  if (lists.kind === "ready" && title && opened) {
    return <Details title={title} opened={opened} asked={asked} sides={sides} />;
  }

  const inside = { paddingLeft: sides.left, paddingRight: sides.right };

  if (lists.kind !== "ready" && lists.kind !== "failed") {
    // The placeholder backdrop as wide as the one it stands for, so nothing jumps once it loads.
    return (
      <Docked status={loadingStatus("movies and series")}>
        <Placeholders testID="details-placeholder">
          <Placeholder style={[styles.backdrop, styles.stillBackdrop]} />
          <View style={[styles.facts, inside]}>
            <Placeholder style={styles.namePlaceholder} />
            <Placeholder style={styles.linePlaceholder} />
          </View>
        </Placeholders>
      </Docked>
    );
  }

  return (
    <View style={[styles.screen, inside]}>
      {lists.kind === "failed" ? (
        <Message
          text={describeError(lists.error)}
          action={{ label: t("Try again"), onPress: retryTitles }}
        />
      ) : (
        <Message text={t("The provider no longer lists this title.")} />
      )}
    </View>
  );
}

/** The version menu's choice of Automatic: progress and the title's own choice decide. */
const AUTOMATIC = "automatic";

/**
 * The word of a Resume pressed here, for play-title to check before it plays: it stands while
 * this screen still shows the version it was pressed for, `key`. The screen showing another
 * version, or going, ends it for good, so a Resume still waiting for earlier saves or the record
 * never plays a version no longer shown. Drawing the same version again keeps it.
 */
function usePressed(key: string): () => Request {
  const shown = useRef(0);
  useEffect(
    () => () => {
      shown.current++;
    },
    [key],
  );

  return () => {
    const at = shown.current;

    return { stands: () => shown.current === at };
  };
}

function Details({
  title,
  opened,
  asked,
  sides,
}: {
  title: Title;
  opened: OwnedId;
  asked: boolean;
  sides: { left: number; right: number };
}) {
  const width = useContentWidth();
  const locale = useLocale();
  const viewing = useViewing();
  const watchlist = useWatchlist();
  const state = useSavedState();
  const [picked, setPicked] = useState<OwnedId | typeof AUTOMATIC | null>(null);
  // Rises as the menu accepts a version, Automatic or the one shown included, at once: a bulk
  // download confirmed before goes no further (series-download-row.tsx).
  const accepted = useRef(0);
  // The title as listed now, for a version menu answered after the lists changed; none once these
  // details are gone, as when the lists no longer have the title, though the sheet stays open.
  const listedNow = useRef<Title | null>(null);
  useEffect(() => {
    listedNow.current = title;

    return () => {
      listedNow.current = null;
    };
  }, [title]);
  const sequence = viewing?.sequence ?? -1;
  const versions = useMemo(() => title.versions.map(ownedId), [title]);

  // How far every version got: a movie's own, a series' episodes in the version shown.
  const progress = useRead(
    `${title.kind}|${versions.map(ownedKey).join(",")}`,
    useCallback(
      () => progressOf(title.kind === "movie" ? { movies: versions } : { series: versions }),
      [title.kind, versions],
    ),
    sequence,
  );

  const played = progress.kind === "ready" ? progress.value : NONE;

  // A version picked in this screen from a subscription removed since, or from a menu shown
  // before then, is forgotten here. A pick saved with history kept plays again once that
  // subscription is added back (storage.ts `pickedVersion`).
  const listed =
    picked === AUTOMATIC || (picked && title.versions.some((each) => sameOwned(each, picked)))
      ? picked
      : null;

  if (picked !== listed) setPicked(null);
  // The menu's choice here first, then the version asked for, then the one picked before while
  // it is listed (storage.ts), then the title's own choice. Kept by its ids, so a render that
  // works out the same version reads nothing again.
  const askedFor = asked && title.versions.some((each) => sameOwned(each, opened)) ? opened : null;
  // A pick remembered from a provider whose password the Keychain lost, or how far a version of
  // one got, gives way meanwhile to the version opened, as the watchlist opens one through another
  // provider; Automatic chosen here leaves out that progress too. Both stay saved, and count again
  // once the password is back. A version chosen from the menu or asked for stays.
  const roster = useRoster();

  const lost = new Set(
    (roster.kind === "ready" ? roster.members : members()).flatMap((member) =>
      member.needsSecret ? [member.entry.id] : [],
    ),
  );

  const remembered = pickedVersion(title, state);
  const usable = played.filter((each) => !lost.has(each.title.subscriptionId));
  // Automatic falls back to the title's own version; while that one's provider needs its
  // password, to the first version of a provider that signs in, if any.
  const automatic = automaticVersion(title, usable, title);
  const signedIn = title.versions.find((each) => !lost.has(each.subscriptionId));

  const chosen =
    listed === AUTOMATIC
      ? lost.has(automatic.subscriptionId) && signedIn
        ? ownedId(signedIn)
        : automatic
      : (listed ??
        askedFor ??
        (remembered && !lost.has(remembered.subscriptionId) ? remembered : null) ??
        automaticVersion(title, usable, opened));

  const version = useMemo(
    () => ({ subscriptionId: chosen.subscriptionId, id: chosen.id }),
    [chosen.subscriptionId, chosen.id],
  );

  const shownTitle = useMemo(() => ({ ...title, ...version }), [title, version]);
  const pressed = usePressed(`${title.key}|${ownedKey(version)}`);
  // Details answer only the version they were read for: another version shows loading at once.
  // Try again reads the same version anew; until that answers, its facts show as loading. New
  // metadata, a changed TMDB key too, reads them again, the facts shown meanwhile. So does a new
  // interface language, for core to name the seasons the provider left unnamed in it; a new
  // title language reads them again through `detailsOf`.
  const [again, setAgain] = useState(0);
  const metadata = useMetadataVersion();
  const [retried, setRetried] = useState<Loaded<TitleDetails> | null>(null);

  const details = useRead(
    `${title.kind}|${ownedKey(version)}`,
    useCallback(
      (show: (details: TitleDetails) => void) => detailsOf(shownTitle, show),
      [shownTitle],
    ),
    `${again}|${metadata}|${locale}`,
  );

  const failedHere = useFailure(title.kind, version);

  // Versions from several subscriptions say which each is from, in the order they were added.
  const providers = useMemo(() => {
    const listed = roster.kind === "ready" ? roster.members : members();
    const labels = new Map(listed.map((member) => [member.entry.id, member.label]));
    const several = new Set(title.versions.map((each) => each.subscriptionId)).size > 1;

    return {
      order: listed.map((member) => member.entry.id),
      label: (subscriptionId: string) => (several ? labels.get(subscriptionId) : undefined),
    };
  }, [roster, title]);

  const saved = savedEntry(watchlist, title) !== undefined;

  const chooseVersion = () => {
    const groups = versionOptions(title.versions, title.originalLanguage, providers.order);

    const choices = groups.flatMap((group) =>
      group.versions.map((each, at) => ({
        version: ownedId(each),
        label: [
          providers.label(group.subscriptionId),
          group.quality,
          group.label + (group.versions.length > 1 ? ` (${at + 1})` : ""),
          failureNote(failureOf(title.kind, each)),
        ]
          .filter(Boolean)
          .join(" · "),
      })),
    );

    // Automatic first, as on the desktop. A choice is remembered for the title; Automatic
    // forgets it.
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: t("Version"),
        options: [t("Automatic"), ...choices.map((choice) => choice.label), t("Cancel")],
        cancelButtonIndex: choices.length + 1,
      },
      (index) => {
        // A menu shown before the lists changed answers only for the same title, still shown, and
        // only with a version still listed: otherwise it changes nothing, the pick saved included.
        const now = listedNow.current;

        if (!now || now.key !== title.key) return;

        // A choice is the viewer's newest ask: a Resume still waiting plays nothing (`request`).
        if (index === 0) {
          request();
          accepted.current++;
          setPicked(AUTOMATIC);
          pickVersion(now, null);

          return;
        }

        const choice = choices[index - 1];

        if (!choice || !now.versions.some((each) => sameOwned(each, choice.version))) return;
        request();
        accepted.current++;
        setPicked(choice.version);
        pickVersion(now, choice.version);
      },
    );
  };

  const versionLabel = useMemo(() => {
    const groups = versionOptions(title.versions, title.originalLanguage, providers.order);
    const group = groups.find((each) => each.versions.some((v) => sameOwned(v, version)));

    return group
      ? [providers.label(group.subscriptionId), group.quality, group.label]
          .filter(Boolean)
          .join(" · ")
      : "";
    // Core names each version in the interface language.
  }, [title, version, providers, locale]);

  const facts = details.kind === "ready" ? details.value : null;

  const movieProgress =
    title.kind === "movie" ? played.find(({ title: ref }) => sameOwned(ref, version)) : undefined;

  return (
    <ScrollView
      style={styles.screen}
      contentInsetAdjustmentBehavior="never"
      contentContainerStyle={styles.content}
      testID="details"
    >
      <View style={styles.backdrop}>
        <Artwork
          url={facts?.backdropUrl ?? title.backdropUrl ?? title.posterUrl}
          name={title.title}
          width={780}
          style={StyleSheet.absoluteFill}
        />
        {/* Inside the content's width, so a long label shrinks rather than reach the column. */}
        <Glass style={[styles.capsule, { left: 16 + sides.left, maxWidth: width - 32 }]}>
          {title.kind === "movie" ? (
            <CapsuleButton
              symbol="play.fill"
              label={movieProgress && !movieProgress.finished ? t("Resume") : t("Play")}
              onPress={() =>
                // After a failure, Watch closes onto this page and its version menu opens.
                resumeMovie(shownTitle, version, movieProgress, chooseVersion, pressed())
              }
              testID="details-play"
            />
          ) : (
            <SeriesPlay
              details={facts?.kind === "series" ? facts : null}
              version={version}
              onVersions={chooseVersion}
            />
          )}
          <CapsuleButton
            symbol={saved ? "bookmark.fill" : "bookmark"}
            label={saved ? t("Saved") : t("Save")}
            compact
            onPress={() => {
              try {
                if (saved) removeTitle(title);
                else saveTitle(title);
              } catch (cause) {
                Alert.alert(
                  saved
                    ? t("Couldn't remove {name}", { name: title.title })
                    : t("Couldn't save {name}", { name: title.title }),
                  describeError(inLanguage(appError(cause))),
                );
              }
            }}
            testID="details-save"
          />
          {title.kind === "movie" ? (
            <DownloadButton
              of={{ kind: "movie", ...version }}
              name={title.title}
              style={styles.capsuleButton}
              testID="details-download"
            />
          ) : null}
        </Glass>
      </View>
      <View style={{ paddingLeft: sides.left, paddingRight: sides.right }}>
        <View style={styles.facts}>
          <Text style={styles.name} accessibilityRole="header">
            {title.title}
          </Text>
          <Text style={styles.line}>
            {[
              title.year,
              facts?.duration ? runtime(facts.duration) : null,
              title.kind === "series" && facts?.kind === "series"
                ? t("{count} seasons", { count: facts.seasons.length })
                : null,
              (facts?.genres ?? title.genres).slice(0, 2).join(", ") || null,
              title.rating?.toFixed(1),
            ]
              .filter(Boolean)
              .join(" · ")}
            {title.kind === "movie" ? <DownloadFact of={{ kind: "movie", ...version }} /> : null}
          </Text>
          {versionLabel || title.versions.length > 1 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                versionLabel
                  ? t("Version, {version}", { version: versionLabel })
                  : t("Version, as listed")
              }
              accessibilityHint={
                title.versions.length > 1 ? t("Chooses another version") : undefined
              }
              disabled={title.versions.length < 2}
              onPress={chooseVersion}
              style={styles.version}
              testID="details-version"
            >
              <Text style={styles.versionText}>
                {versionLabel || t("As listed")}
                {title.versions.length > 1 ? "  ⌄" : ""}
              </Text>
            </Pressable>
          ) : null}
          {failedHere ? (
            <Text style={styles.failure} testID="details-failed">
              {[
                failedNote(failedHere, versionLabel),
                title.versions.length > 1 ? t("Try another version.") : null,
              ]
                .filter(Boolean)
                .join(" ")}
            </Text>
          ) : null}
          {movieProgress ? (
            <Text style={styles.left}>{timeLeftOf(movieProgress) ?? ""}</Text>
          ) : null}
          {details.kind === "failed" && details !== retried ? (
            <Message
              text={details.error}
              action={{
                label: t("Try again"),
                onPress: () => {
                  setRetried(details);
                  setAgain((count) => count + 1);
                },
              }}
            />
          ) : facts ? (
            <About facts={facts} onRetry={() => setAgain((count) => count + 1)} />
          ) : (
            <PlaceholderLines widths={["100%", "92%", "56%"]} />
          )}
        </View>
        {facts?.kind === "series" ? (
          <Seasons
            details={facts}
            title={shownTitle}
            version={version}
            sequence={sequence}
            accepted={accepted}
            onVersions={chooseVersion}
          />
        ) : null}
        <Related title={title} />
      </View>
    </ScrollView>
  );
}

/** That the version shown, or an episode of it, didn't play on this iPhone. */
function failedNote(failed: Failure, version: string): string {
  if (failed === "episode") {
    return version
      ? t("An episode of {version} didn't play on this iPhone.", { version })
      : t("An episode of this version didn't play on this iPhone.");
  }

  return version
    ? t("{version} didn't play on this iPhone.", { version })
    : t("This version didn't play on this iPhone.");
}

/** " · Downloaded, 2.1 GB" or " · Downloading 42%": the facts line's word for a download. */
function DownloadFact({ of: ref }: { of: TitleRef }) {
  const download = useDownloadOf(ref);

  if (!download) return null;

  const size =
    download.status.kind === "complete" && download.size ? `, ${formatBytes(download.size)}` : "";

  return ` · ${stateWord(download)}${size}`;
}

/**
 * The plot and credits, and a grey line where TMDB's part is missing or saved from before, saying
 * why; with Try again, which reads the details anew, while TMDB isn't answering.
 */
function About({ facts, onRetry }: { facts: ShownDetails; onRetry: () => void }) {
  const credits = [
    facts.directors.length > 0
      ? t(facts.kind === "movie" ? "Directed by {names}" : "Created by {names}", {
          names: facts.directors.slice(0, 2).join(", "),
        })
      : null,
    facts.cast.length > 0
      ? t("With {names}", {
          names: facts.cast
            .slice(0, 4)
            .map((person) => person.name)
            .join(", "),
        })
      : null,
  ].filter(Boolean);

  const why = aboutReason(facts.about);

  return (
    <>
      {facts.plot ? <Text style={styles.plot}>{facts.plot}</Text> : null}
      {credits.length > 0 ? <Text style={styles.dim}>{credits.join(" · ")}</Text> : null}
      {why ? <Text style={styles.dim}>{why}</Text> : null}
      {facts.about?.kind === "unavailable" ? (
        <TextButton
          label={t("Try again")}
          accessibilityLabel={t("Ask TMDB again for this title")}
          onPress={onRetry}
          testID="details-about-retry"
        />
      ) : null}
    </>
  );
}

const REASONS = {
  unlinked: null,
  "no-key": "This build has no TMDB key. Add yours in Settings.",
  missing: "TMDB doesn't know this title.",
  refused: "TMDB refused the key in Settings.",
  unavailable: "TMDB isn't answering.",
  asking: "Asking TMDB again.",
} as const;

/** Why TMDB's part shows as it does, or null when TMDB answered or isn't known yet. */
function aboutReason(about: AboutStanding | undefined): string | null {
  if (!about || about.kind === "tmdb") return null;
  const savedAt = "savedAt" in about ? about.savedAt : null;
  // "12 Oct" this year, "12 Oct 2025" before it.
  const style = new Date(savedAt ?? 0).getFullYear() === new Date().getFullYear() ? "day" : "date";

  const shown =
    savedAt === null
      ? t("Provider details only.")
      : t("Saved TMDB facts from {date}.", { date: formatDate(savedAt, style) });

  const reason = REASONS[about.kind];

  return reason ? `${shown} ${t(reason)}` : shown;
}

/** Play for a series: where its episodes say it goes on. */
function SeriesPlay({
  details,
  version,
  onVersions,
}: {
  details: SeriesDetails | null;
  version: OwnedId;
  onVersions: () => void;
}) {
  const viewing = useViewing();
  const viewingStatus = useViewingStatus();
  const versionKey = ownedKey(version);
  const pressed = usePressed(versionKey);

  const standing = useRead(
    ownedKey(version),
    useCallback(() => seriesViewing(version), [version]),
    viewing?.sequence ?? -1,
  );

  // When viewing.json couldn't be read, fall back to the first episode so playback still works
  // while writes remain refused and the storage error stays visible.
  const goesOn =
    details &&
    (standing.kind === "ready" || (standing.kind === "failed" && viewingStatus.kind === "failed"))
      ? continuation(
          details,
          standing.kind === "ready" ? standing.value.progress : [],
          standing.kind === "ready" ? standing.value.marks : [],
        )
      : null;

  const label = !goesOn
    ? t("Play")
    : t(goesOn.resume ? "Resume {episode}" : "Play {episode}", {
        episode: episodeLabel(goesOn.episode.season, goesOn.episode.number),
      });

  return (
    <CapsuleButton
      symbol="play.fill"
      label={label}
      disabled={!details || !goesOn}
      onPress={() =>
        details && goesOn && resumeSeries(details, version, goesOn, onVersions, pressed())
      }
      testID="details-play"
    />
  );
}

/** Seasons as text tabs, opening on the one being watched, over their episodes. */
function Seasons({
  details,
  title,
  version,
  sequence,
  accepted,
  onVersions,
}: {
  details: SeriesDetails;
  title: Title;
  version: OwnedId;
  sequence: number;
  /** How many versions the menu accepted so far. */
  accepted: { readonly current: number };
  onVersions: () => void;
}) {
  const versionKey = ownedKey(version);
  const pressed = usePressed(versionKey);

  // The bulk downloads' word: the Resume word, also ended by a version accepted in the menu since,
  // even the same one. Playing or stopping anything else leaves it standing.
  const bulk = () => {
    const word = pressed();
    const at = accepted.current;

    return { stands: () => accepted.current === at && word.stands() };
  };

  const standing = useRead(
    ownedKey(version),
    useCallback(() => seriesViewing(version), [version]),
    sequence,
  );

  const [season, setSeason] = useState<number | null>(null);

  const [undo, setUndo] = useState<{
    mark: EpisodeMark;
    episode: Episode;
    watched: boolean;
  } | null>(null);

  const [undoing, setUndoing] = useState<number | null>(null);
  const undoingRef = useRef<number | null>(null);
  const changeSeq = useRef(0);

  useEffect(
    () => () => {
      undoingRef.current = null;
      changeSeq.current++;
    },
    [versionKey],
  );

  // The record goes by the episodes these details list.
  useEffect(() => {
    void relist(version, title).catch(() => undefined);
  }, [version, title]);

  const value: SeriesViewing | null = standing.kind === "ready" ? standing.value : null;
  const watching = value ? continuation(details, value.progress, value.marks) : null;

  const shown =
    details.seasons.find((each) => each.number === season) ??
    details.seasons.find((each) => each.number === watching?.episode.season) ??
    details.seasons[0];

  // Until the season shown answers, its own provider rows show, never another season's.
  const episodes = useRead(
    shown ? `${ownedKey(title)}|${shown.number}` : null,
    useCallback(
      (show: (episodes: readonly EpisodeDetails[]) => void) =>
        shown ? episodesOf(title, shown, show) : Promise.resolve([]),
      [title, shown],
    ),
  );

  if (!shown) return <Message text={t("No episodes listed.")} />;

  const rows: readonly (Episode | EpisodeDetails)[] =
    episodes.kind === "ready" ? episodes.value : shown.episodes;

  const stateOf = value ? episodeStates(value.progress, value.marks) : null;
  const undoable = undo && value?.undoable === undo.mark.revision ? undo : null;

  const mark = (episode: Episode, watched: boolean) => {
    const word = pressed();
    const seq = ++changeSeq.current;

    void markEpisode(
      {
        kind: "episode",
        subscriptionId: episode.subscriptionId,
        id: episode.id,
        seriesId: episode.seriesId,
        season: episode.season,
        episode: episode.number,
      },
      watched,
    ).then(
      (made) => {
        if (!word.stands() || changeSeq.current !== seq || !made) return;
        setUndo({ mark: made, episode, watched });
      },
      (cause: unknown) => {
        if (!word.stands()) return;
        Alert.alert(
          t(watched ? "Couldn't mark {episode} watched" : "Couldn't mark {episode} unwatched", {
            episode: episodeLabel(episode.season, episode.number),
          }),
          describeError(inLanguage(appError(cause))),
        );
      },
    );
  };

  return (
    <View style={styles.seasons}>
      {details.seasons.length > 1 ? (
        <TextTabs
          tabs={details.seasons.map((each) => ({ value: String(each.number), label: each.name }))}
          value={String(shown.number)}
          onChange={(next) => setSeason(Number(next))}
        />
      ) : (
        <Text style={styles.seasonName}>{shown.name}</Text>
      )}
      <SeriesDownloadRow
        details={details}
        version={version}
        scope={{ kind: "season", season: shown.number }}
        label={shown.name}
        action={t("Download remaining")}
        stands={bulk}
      />
      {undoable ? (
        <View style={styles.undo} accessibilityLiveRegion="polite">
          <Text style={styles.undoText}>
            {t(undoable.watched ? "{episode} marked watched" : "{episode} marked unwatched", {
              episode: episodeLabel(undoable.episode.season, undoable.episode.number),
            })}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={undoing === undoable.mark.revision}
            onPress={() => {
              const { mark: target, episode } = undoable;

              if (undoingRef.current === target.revision) return;
              const word = pressed();
              changeSeq.current++;
              undoingRef.current = target.revision;
              setUndoing(target.revision);
              void undoMark(version, target.revision).then(
                () => {
                  if (undoingRef.current === target.revision) undoingRef.current = null;

                  if (!word.stands()) return;
                  setUndoing((current) => (current === target.revision ? null : current));
                  setUndo((current) =>
                    current?.mark.revision === target.revision ? null : current,
                  );
                },
                (cause: unknown) => {
                  if (undoingRef.current === target.revision) undoingRef.current = null;

                  if (!word.stands()) return;
                  setUndoing((current) => (current === target.revision ? null : current));
                  const error = inLanguage(appError(cause));

                  if (error.kind === "mark-changed") {
                    setUndo((current) =>
                      current?.mark.revision === target.revision ? null : current,
                    );
                  }

                  Alert.alert(
                    t("Couldn't undo {episode}", {
                      episode: episodeLabel(episode.season, episode.number),
                    }),
                    describeError(error),
                  );
                },
              );
            }}
            style={styles.undoButton}
            testID="episode-undo"
          >
            <Text style={styles.undoLabel}>{t("Undo")}</Text>
          </Pressable>
        </View>
      ) : null}
      {rows.map((episode) => {
        const state = stateOf?.(episode) ?? { kind: "unwatched" as const };
        const progress = state.kind === "partial" ? state.progress : undefined;

        return (
          <EpisodeRow
            key={episode.id}
            episode={episode}
            name={title.title}
            watched={state.kind === "watched"}
            progress={progress}
            onPlay={() => resumeEpisode(details, episode, progress, onVersions, pressed())}
            onMark={(watched) => mark(episode, watched)}
          />
        );
      })}
      {details.seasons.length > 1 ? (
        <SeriesDownloadRow
          details={details}
          version={version}
          scope={{ kind: "series" }}
          label={title.title}
          action={t("Review series download")}
          stands={bulk}
        />
      ) : null}
    </View>
  );
}

function EpisodeRow({
  episode,
  name,
  watched,
  progress,
  onPlay,
  onMark,
}: {
  episode: Episode | EpisodeDetails;
  /** The series' name, as alerts about its download name the episode. */
  name: string;
  watched: boolean;
  progress: TitleProgress | undefined;
  onPlay: () => void;
  onMark: (watched: boolean) => void;
}) {
  const ref: TitleRef = {
    kind: "episode",
    subscriptionId: episode.subscriptionId,
    id: episode.id,
    seriesId: episode.seriesId,
    season: episode.season,
    episode: episode.number,
  };

  const download = useDownloadOf(ref);
  const named = `${name} · ${episodeLabel(episode.season, episode.number)}`;
  // Marking first, then what its download allows, as the sheet and VoiceOver offer them.
  const mark = watched ? "Mark unwatched" : "Mark watched";

  const actions: readonly DownloadAction[] = [
    { name: mark, label: t(mark), destructive: false, run: () => onMark(!watched) },
    ...(download ? actionsOf(download) : [downloadAction(ref, named)]),
  ];

  const line = [
    episode.duration ? runtime(episode.duration) : null,
    watched ? t("Watched") : timeLeftOf(progress),
    download ? stateWord(download) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${episode.number}, ${episode.title}${line ? `, ${line}` : ""}`}
      // Each action keeps its English name in every language; VoiceOver reads its label.
      accessibilityActions={[
        { name: "activate" },
        ...actions.map((action) => ({ name: action.name, label: action.label })),
      ]}
      onAccessibilityAction={(event: AccessibilityActionEvent) => {
        const { actionName } = event.nativeEvent;

        if (actionName === "activate") onPlay();
        else actions.find((action) => action.name === actionName)?.run();
      }}
      onPress={onPlay}
      onLongPress={() => showActions(download, actions)}
      style={({ pressed }) => [styles.episode, pressed && styles.pressed]}
      testID={`episode-${episode.id}`}
    >
      <View>
        <Artwork
          url={episode.stillUrl}
          name={`E${episode.number}`}
          width={342}
          style={styles.still}
        />
        <ProgressLine done={progress ? progress.position / progress.duration : null} />
      </View>
      <View style={styles.episodeText}>
        <Text style={styles.episodeName} numberOfLines={2}>
          {`${episode.number} · ${episode.title}`}
        </Text>
        {line ? <Text style={styles.dim}>{line}</Text> : null}
      </View>
      {watched ? (
        <SymbolView name="checkmark.circle.fill" size={20} tintColor={colors.dim} />
      ) : null}
      <DownloadButton
        of={ref}
        name={named}
        playsCopy
        hidden
        testID={`episode-${episode.id}-download`}
      />
    </Pressable>
  );
}

/** More like this: titles sharing the most genres, from TMDB's metadata. */
function Related({ title }: { title: Title }) {
  const made = useCollections(title.kind, [ownedKey(title)]);

  const like = useMemo(
    () => made?.list(`like:${ownedKey(title)}`).slice(0, 24) ?? [],
    [made, title],
  );

  if (like.length === 0) return null;

  return <Shelf name={t("More like this")} titles={like} onPress={(each) => openDetails(each)} />;
}

/** A button in the details' glass capsule: a symbol, with its label where there's room. */
function CapsuleButton({
  symbol,
  label,
  compact = false,
  disabled = false,
  onPress,
  testID,
}: {
  symbol: SFSymbol;
  label: string;
  compact?: boolean;
  disabled?: boolean;
  onPress: () => void;
  testID?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.capsuleButton,
        (pressed || disabled) && styles.pressed,
        disabled && styles.disabled,
      ]}
      testID={testID}
    >
      <SymbolView name={symbol} size={18} tintColor="#FFFFFF" weight="semibold" />
      {compact ? null : (
        <Text style={styles.capsuleLabel} numberOfLines={1}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#000000" },
  content: { paddingBottom: 40 },
  pressed: { opacity: 0.6 },
  disabled: { opacity: 0.35 },
  backdrop: { width: "100%", aspectRatio: 16 / 11, backgroundColor: "#000000" },
  stillBackdrop: { backgroundColor: colors.fill, borderRadius: 0 },
  namePlaceholder: { width: "60%", height: 28 },
  linePlaceholder: { width: "40%", height: 14 },
  capsule: {
    position: "absolute",
    bottom: 14,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 24,
    paddingHorizontal: 6,
  },
  capsuleButton: {
    flexShrink: 1,
    minWidth: 44,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingHorizontal: 10,
  },
  capsuleLabel: { flexShrink: 1, color: "#FFFFFF", fontSize: 17, fontWeight: "600" },
  facts: { paddingHorizontal: 16, paddingTop: 14, gap: 6 },
  name: { color: colors.text, fontSize: 28, fontWeight: "700" },
  line: { color: colors.dim, fontSize: 15 },
  version: { minHeight: 36, justifyContent: "center", alignSelf: "flex-start" },
  versionText: { color: colors.text, fontSize: 15, fontWeight: "600" },
  failure: { color: colors.text, fontSize: 15 },
  left: { color: colors.text, fontSize: 15 },
  plot: { color: colors.text, fontSize: 15, lineHeight: 21, marginTop: 6 },
  dim: { color: colors.dim, fontSize: 13 },
  seasons: { marginTop: 18 },
  seasonName: {
    color: colors.text,
    fontSize: 17,
    fontWeight: "700",
    marginHorizontal: 16,
    minHeight: 44,
    textAlignVertical: "center",
  },
  undo: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginHorizontal: 16,
    marginVertical: 4,
  },
  undoText: { color: colors.dim, fontSize: 15, flexShrink: 1 },
  undoButton: { minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "flex-end" },
  undoLabel: { color: colors.text, fontSize: 15, fontWeight: "700" },
  episode: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 8,
    minHeight: 60,
  },
  still: { width: 120, height: 68, borderRadius: 6 },
  episodeText: { flex: 1, minWidth: 0, gap: 2 },
  episodeName: { color: colors.text, fontSize: 15 },
});
