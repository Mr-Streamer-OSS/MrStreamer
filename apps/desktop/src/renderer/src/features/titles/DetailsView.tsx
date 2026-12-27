// A movie's or series' details, in a sheet over the page it was opened from, which stays in view
// behind it: the facts, the actions, the story, the cast with their photos, and a series' episodes.
// Resume is the main action for anything partly watched, and From the beginning plays at once,
// without asking. Save puts the movie or the whole series on the watchlist and takes it off again;
// it goes by the title in the lists, so it works before the details arrive. Beside it, the
// collections menu puts the version that plays in the viewer's collections and takes it out (see
// features/collections/TitleCollections.tsx). A series Follow keeps new episodes on Details and
// Home (FollowSeries.tsx). A title with several versions plays the one picked
// with the arrow beside Play, else the one it was opened on, as from the 4K tab, else the one that
// suits best; the sheet shows that version, so a series lists its episodes. The versions can be of
// several subscriptions: the menu then names each one's, and Resume goes by how far the version
// that plays got in its own subscription, never by another's. A series opens on the season being
// watched, and marks the episode. Each episode's row carries everything known about it, TMDB's
// details once the season shown has its answer, and beside it the three dots that mark it watched
// or unwatched by hand (see EpisodeMarks.tsx). A movie is marked watched or unwatched in its
// actions, and a series' season shown or the whole series beside its season tabs, each in the
// subscription of the version that plays, with one line saying what changed and Undo. Where a
// series goes on, and how each episode stands, follow one set of rules
// (`@mrstreamer/core/viewing/episodes`), which Continue watching and the player go by too, on what
// the viewing record says: when it can't be read, the sheet says so, names no episode to go on with
// and shows none as watched or not. The title from the lists heads the sheet at once; the rest
// follows when the provider answers, and TMDB's details when they arrive. A related title opens its
// details in place of these, and Back in the sheet's top bar returns through them as they stood
// (`openRelated` in `app/ui-store.ts`); Close and Escape return to the page. A cast member, a
// director or creator and a film's franchise that TMDB gave an id open, in place of these details,
// the titles the subscriptions list with them (`LinkedTitles`); Back returns to the details with
// the keyboard on the link. Names without an id are plain text.
import { Dialog } from "@base-ui/react/dialog";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, Circle, CircleDashed, Play, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  Episode,
  EpisodeDetails,
  MovieDetails,
  Person,
  RelatedLink,
  SeriesDetails,
  Title,
  TitleDetails,
  TitleRef,
} from "@mrstreamer/contracts/ondemand";
import { ownedId, ownedKey, sameOwned, type OwnedId } from "@mrstreamer/contracts/subscription";
import type { EpisodeMark, MarkScope, TitleProgress } from "@mrstreamer/contracts/viewing";
import { episodeFileVersion } from "@mrstreamer/core/ondemand/details";
import { versionOptions } from "@mrstreamer/core/ondemand/version-options";
import { episodeLabel } from "@mrstreamer/core/ondemand/names";
import { standingFilmMark } from "@mrstreamer/core/viewing/marks";
import { continuation, episodeStates } from "@mrstreamer/core/viewing/episodes";
import { formatDate, formatDecimal, t } from "@mrstreamer/core/i18n";
import {
  backDetails,
  closeDetails,
  openLinked,
  openSubscription,
  useUi,
  type DetailsPlace,
  type DetailsTarget,
} from "../../app/ui-store.ts";
import { Progress } from "../../components/Progress.tsx";
import { Sheet } from "../../components/Sheet.tsx";
import { Artwork } from "../../components/TitleArt.tsx";
import { Button } from "../../components/ui/button.tsx";
import { appError, describeError } from "../../lib/errors.ts";
import {
  queries,
  subscriptionName,
  useSubscriptionNames,
  useSubscriptionPreferences,
  useSubscriptions,
} from "../../lib/queries.ts";
import { episodeNow, episodeRef } from "../../player/title-player.ts";
import {
  automaticVersion,
  movieNow,
  pickedVersion,
  resumePoint,
  runtime,
  timeLeftOf,
  playTitle,
  useInContinueWatching,
  useRemoveFromContinue,
} from "../../lib/titles.ts";
import { cn } from "../../lib/utils.ts";
import { useSaveToggle, type SaveToggle } from "../../lib/watchlist.ts";
import {
  EpisodeDownload,
  EpisodeDownloadStatus,
  MovieDownload,
} from "../downloads/DownloadControls.tsx";
import { SeriesDownload } from "../downloads/SeriesDownload.tsx";
import { transferred, useDownloadOf } from "../../lib/downloads.ts";
import { SaveButton, SaveError } from "../watchlist/SaveButton.tsx";
import { TitleCollections } from "../collections/TitleCollections.tsx";
import { ChoiceStrip } from "./ChoiceStrip.tsx";
import { FollowSeries } from "./FollowSeries.tsx";
import {
  EpisodeMenu,
  filmScope,
  MarkNotice,
  TitleMarkNotice,
  useEpisodeMarks,
  useTitleMarks,
} from "./EpisodeMarks.tsx";
import { LinkedTitles, RelatedTitles, revealFocused } from "./RelatedTitles.tsx";
import { VersionMenu } from "./VersionMenu.tsx";
import { defined } from "@mrstreamer/core/defined";

/** Where the sheet stands, for a related title to leave from and for Back to restore. */
interface SheetPlace {
  /** The season picked, null for the one being watched. */
  readonly season: number | null;
  readonly onSeason: (season: number) => void;
  readonly here: (related: string) => DetailsPlace;
  /** The related title, by `Title.key`, Back returned here from. */
  readonly returnTo: string | null;
  readonly onReturn: (tile: HTMLElement | null) => void;
  /** Opens a person's or franchise's titles from its link, named `label`, in place of these. */
  readonly onLink: (link: RelatedLink, label: string, anchor: string) => void;
}

/** Which version plays, and how the arrow beside Play offers the others. */
interface Versions {
  /** The title from the lists, with every version; null when they don't have it. */
  readonly title: Title | null;
  readonly pending: boolean;
  readonly playing: OwnedId;
  readonly picked: OwnedId | null;
  /** The version Automatic plays, which its line in the menu names. */
  readonly automatic: OwnedId;
  readonly onPick: (version: OwnedId | null) => void;
}

export function DetailsView({
  target,
  bar,
}: {
  target: DetailsTarget;
  /** The window's top bar, drawn above the sheet's backdrop so its Back works over the details. */
  bar?: ReactNode;
}) {
  // Which version plays comes from the lists, the progress and the picks, all read without the
  // network, so only that version's details are asked for.
  const listed = useQuery(queries.titles(target.kind, [target]));
  const title = listed.data?.[0] ?? null;
  const versions = title?.versions ?? [];

  const progress = useQuery({
    ...queries.progress(target.kind === "movie" ? { movies: versions } : { series: versions }),
    enabled: versions.length > 0,
  });

  // A pick is kept by the subscription of the version picked.
  const picks = useSubscriptionPreferences();
  const remembered = title ? pickedVersion(title, picks) : null;
  const [chosenHere, setChosenHere] = useState<OwnedId | null | undefined>(undefined);

  const chooseVersion = (version: OwnedId | null) => {
    setChosenHere(version);
    // App remounts the sheet after playback or Settings. The explicit menu choice then wins.
    useUi.setState(({ details }) =>
      details?.kind === target.kind && sameOwned(details, target)
        ? { details: { ...details, asked: false } }
        : {},
    );
  };

  // A filtered or 4K tile asks for a particular real version. A later menu choice in this
  // sheet can still replace it and is remembered by the usual subscription preference owner.
  const picked =
    chosenHere === undefined
      ? target.asked
        ? null
        : remembered
      : chosenHere && versions.some((version) => sameOwned(version, chosenHere))
        ? chosenHere
        : null;

  const automatic = title
    ? automaticVersion(title, progress.data ?? [], target, target.asked)
    : ownedId(target);

  const playing = picked ?? automatic;
  const known = !listed.isPending && (!title || !progress.isPending) && picks !== undefined;

  // Another version's details replace these once they arrive; nothing plays from them meanwhile.
  // A new target mounts a new sheet (see App), so these are only ever the same title's.
  const details = useQuery({
    ...queries.details(target.kind, playing),
    enabled: known,
    placeholderData: keepPreviousData,
  });

  // How a series' episodes stand in the subscription of the version that plays: read beside its
  // details, so the sheet opens on where the series goes on and never on a guess. When it can't
  // be read the sheet opens all the same, and says so in place of where the series goes on.
  const standing = useQuery({
    ...queries.episodes(playing),
    enabled: known && target.kind === "series",
    placeholderData: keepPreviousData,
  });

  // Once it answered, or failed, the sheet stays up while it is read again.
  const ready = target.kind !== "series" || !standing.isPending || standing.isFetched;
  const failure = details.error ? appError(details.error) : null;
  // The version that plays is of a subscription whose password or link the keychain lost.
  const subscriptions = useSubscriptions();

  const locked =
    failure?.kind === "needs-secret"
      ? subscriptions.find((each) => each.id === failure.subscriptionId)
      : undefined;

  const playlist = locked?.kind === "m3u";
  // Saving needs the title from the lists alone, so it works while the details are on their way.
  const saving = useSaveToggle(target.kind, target, title !== null);
  // Back returns here as a related title left these details (see `openRelated`): the season
  // picked shows at once, and the scroll and the keyboard come back as the related titles show,
  // to the sheet itself when they no longer show the one opened. Once, not after playback.
  const [returned] = useState(() => useUi.getState().place);
  useEffect(() => {
    if (returned) useUi.setState({ place: null });
  }, [returned]);

  // Settings closes the sheet over it; the season picked shows again as it closes, once.
  const [held] = useState(() => {
    const { heldSeason, visit } = useUi.getState();

    return heldSeason?.visit === visit ? heldSeason.season : null;
  });

  useEffect(() => {
    if (held !== null) useUi.setState({ heldSeason: null });
  }, [held]);
  const [season, setSeason] = useState(returned?.season ?? held);
  const seasonNow = useRef(season);
  useEffect(() => {
    seasonNow.current = season;
  }, [season]);
  useEffect(
    () => () => {
      const { settings, visit } = useUi.getState();

      if (settings !== null && seasonNow.current !== null)
        useUi.setState({ heldSeason: { visit, season: seasonNow.current } });
    },
    [],
  );
  const scroller = useRef<HTMLDivElement>(null);
  // A person's or franchise's titles in place of these details, as Back may also restore them.
  const linked = useUi((state) => state.linked);
  const backError = useUi((state) => state.backError);
  // What Back restores is restored once, by the list or the related row that shows first.
  const [returnTo, setReturnTo] = useState(returned?.related ?? null);

  // Opened, the list starts at its top. Left by Back, the details show as they stood, with the
  // keyboard on the link, or on the sheet when the link has gone.
  const linkedBefore = useRef(linked);
  const pendingLinkReturn = useRef(linked);
  useEffect(() => {
    const left = linkedBefore.current;
    linkedBefore.current = linked;
    const sheet = scroller.current;

    if (!sheet) return;

    if (linked) {
      if (left !== linked) sheet.scrollTop = 0;
      pendingLinkReturn.current = linked;

      return;
    }

    const returning = pendingLinkReturn.current;

    if (!returning || details.isPending || !ready) return;
    pendingLinkReturn.current = null;
    sheet.scrollTop = returning.scroll;
    const link = sheet.querySelector<HTMLElement>(`[data-link="${returning.anchor}"]`);
    (link ?? sheet.closest<HTMLElement>('[role="dialog"]'))?.focus({ preventScroll: true });
    link?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [linked, details.isPending, details.data, ready]);

  const place: SheetPlace = {
    season,
    onSeason: setSeason,
    here: (related) => ({
      season,
      scroll: scroller.current?.scrollTop ?? 0,
      related,
      ...defined({ linked: linked ?? undefined }),
    }),
    returnTo,
    onReturn: (tile) => {
      const sheet = scroller.current;
      setReturnTo(null);

      if (!returned || !sheet) return;
      sheet.scrollTop = returned.scroll;

      if (!tile)
        return sheet.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
      tile.focus({ preventScroll: true });
      tile.scrollIntoView({ block: "nearest", inline: "nearest" });
    },
    onLink: (link, label, anchor) =>
      openLinked({ link, label, anchor, scroll: scroller.current?.scrollTop ?? 0 }),
  };

  return (
    <Sheet onClose={closeDetails} bar={bar} scroller={scroller}>
      {/* Inside the content's side padding and clear of Close, above whatever the sheet shows. */}
      {backError && (
        <p
          role="alert"
          className="sticky top-0 z-10 border-b border-white/10 bg-black py-4 pr-16 pl-10 text-sm text-destructive"
        >
          {t("Couldn't go back.")} {describeError(backError)}{" "}
          <button
            onClick={() => void backDetails()}
            className="text-white underline underline-offset-4"
          >
            {t("Try again")}
          </button>
        </p>
      )}
      {listed.error && (
        <p role="alert" className="py-6 pr-16 pl-10 text-sm text-destructive">
          {describeError(appError(listed.error))}{" "}
          <button onClick={() => void listed.refetch()} className="text-white underline">
            {t("Try again")}
          </button>
        </p>
      )}
      {linked ? (
        <LinkedTitles
          key={`${linked.link.kind}:${linked.link.id}`}
          view={linked}
          here={place.here}
          returnTo={place.returnTo}
          onReturn={place.onReturn}
        />
      ) : details.data && ready ? (
        <Content
          details={details.data}
          versions={{
            title,
            pending: !listed.isSuccess,
            playing,
            picked,
            automatic,
            onPick: chooseVersion,
          }}
          switching={details.isPlaceholderData}
          saving={saving}
          place={place}
        />
      ) : title ? (
        <Header title={title} backdropUrl={title.backdropUrl} facts={factsOf(title)}>
          <div className="mt-6 flex flex-wrap items-center gap-3">
            <SaveButton state={saving} />
            {title.kind === "series" && (
              <FollowSeries title={title} pending={!listed.isSuccess} version={playing} />
            )}
            <SaveError state={saving} />
          </div>
          <p className="mt-6 text-[0.9375rem] text-muted-foreground">
            {locked
              ? playlist
                ? t("{name} needs its link again.", { name: subscriptionName(locked) })
                : t("{name} needs its password again.", { name: subscriptionName(locked) })
              : failure
                ? describeError(failure)
                : t("Loading…")}
          </p>
          {/* The version that plays couldn't be opened: its subscription's row in Settings is
              where its secret is entered again, and another version may play meanwhile, as one
              another subscription lists. */}
          {failure && (locked || title.versions.length > 1) && (
            <div className="mt-4 flex items-center gap-3">
              {locked && (
                <Button variant="primary" onClick={() => openSubscription(locked.id, "secret")}>
                  {playlist ? t("Enter link") : t("Enter password")}
                </Button>
              )}
              {title.versions.length > 1 && (
                <VersionMenu
                  title={title}
                  picked={picked}
                  automatic={automatic}
                  onPick={chooseVersion}
                  trigger={<Button variant="secondary" />}
                >
                  {t("Other versions")}
                  <ChevronDown />
                </VersionMenu>
              )}
            </div>
          )}
        </Header>
      ) : (
        <div className="p-10 text-[0.9375rem] text-muted-foreground">
          <Dialog.Title className="sr-only">{t("Details")}</Dialog.Title>
          {failure ? describeError(failure) : t("Loading…")}
        </div>
      )}
    </Sheet>
  );
}

function Content({
  details,
  versions,
  switching,
  saving,
  place,
}: {
  details: TitleDetails;
  versions: Versions;
  /** Another version's details are on their way. */
  switching: boolean;
  saving: SaveToggle;
  place: SheetPlace;
}) {
  return (
    <Header
      title={details.title}
      backdropUrl={details.backdropUrl}
      facts={factsOf(details.title, details)}
    >
      {details.kind === "movie" ? (
        // A mark made here is of the subscription that plays: another's sheet says nothing of it.
        <MovieActions
          key={versions.playing.subscriptionId}
          details={details}
          versions={versions}
          switching={switching}
          saving={saving}
        />
      ) : (
        <SeriesActions
          details={details}
          versions={versions}
          switching={switching}
          saving={saving}
        />
      )}
      {details.plot && (
        <p className="mt-6 max-w-[48rem] text-[0.9375rem] leading-relaxed text-foreground/85">
          {details.plot}
        </p>
      )}
      <Credits details={details} onLink={place.onLink} />
      {details.kind === "movie" && details.franchise && (
        <LinkButton
          anchor="franchise"
          link={{ kind: "franchise", id: details.franchise.tmdbId }}
          onLink={place.onLink}
          label={details.franchise.name}
          className="mt-4 text-[0.8125rem]"
        >
          <span className="text-muted-foreground">{t("Part of")}</span>{" "}
          <span className="font-medium underline-offset-3 group-hover:underline group-focus-visible:underline">
            {details.franchise.name}
          </span>
        </LinkButton>
      )}
      {details.kind === "series" && (
        <div inert={switching || undefined}>
          <Episodes
            key={ownedKey(details.title)}
            details={details}
            season={place.season}
            onSeason={place.onSeason}
          />
        </div>
      )}
      {/* Last, so a series' seasons and episodes come before titles like it. */}
      <RelatedTitles
        details={details}
        switching={switching}
        here={place.here}
        returnTo={place.returnTo}
        onReturn={place.onReturn}
      />
    </Header>
  );
}

/** "Original title …", the year, the length or seasons, genres and rating, as far as known. */
function factsOf(title: Title, details?: TitleDetails): string {
  return [
    details?.originalTitle ? t("Original title {title}", { title: details.originalTitle }) : null,
    title.year,
    details?.kind === "movie" && details.duration ? runtime(details.duration) : null,
    details?.kind === "series" && details.seasons.length > 0
      ? t("{count} seasons", { count: details.seasons.length })
      : null,
    (details ?? title).genres.slice(0, 3).join(", ") || null,
    title.rating ? `★ ${formatDecimal(title.rating, 1)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The backdrop, name and facts, with what follows them. */
function Header({
  title,
  backdropUrl,
  facts,
  children,
}: {
  title: Title;
  backdropUrl: string | null;
  facts: string;
  children: ReactNode;
}) {
  return (
    <>
      <div className="relative h-[clamp(12rem,32vh,22rem)] overflow-hidden rounded-t-3xl">
        <Artwork url={backdropUrl ?? title.posterUrl} name={title.title} size="full" plain />
        <div className="absolute inset-0 bg-gradient-to-t from-black via-black/40 to-transparent" />
      </div>
      <div className="relative -mt-20 px-10 pb-12">
        <Dialog.Title className="text-4xl font-semibold tracking-tight text-balance">
          {title.title}
        </Dialog.Title>
        <div className="mt-2 text-[0.9375rem] text-muted-foreground">{facts}</div>
        {children}
      </div>
    </>
  );
}

/**
 * Who is in it, with their photos and parts, and who directed or created it. Each that TMDB gave
 * an id opens their titles (`onLink`).
 */
function Credits({ details, onLink }: { details: TitleDetails; onLink: SheetPlace["onLink"] }) {
  const cast = details.cast.slice(0, 8);

  const makers = details.directors.slice(0, 2).map((name) => ({
    name,
    tmdbId: details.directorCredits?.find((credit) => credit.name === name)?.tmdbId,
  }));

  if (cast.length === 0 && makers.length === 0) return null;

  return (
    // Padded so a link's focus ring shows inside the row that scrolls, and brought in whole by
    // the keyboard like the related row.
    <div className="-mx-1 mt-5 flex scroll-px-1 gap-5 overflow-x-auto p-1" onFocus={revealFocused}>
      {cast.map((person, index) => (
        <LinkButton
          key={`${person.name}:${person.role ?? ""}`}
          anchor={`cast:${index}`}
          link={person.tmdbId === undefined ? null : { kind: "person", id: person.tmdbId }}
          onLink={onLink}
          label={person.name}
          className="w-[5.5rem] flex-none text-center"
        >
          <CastMember person={person} />
        </LinkButton>
      ))}
      {makers.length > 0 && (
        <div className="w-28 flex-none self-center text-[0.8125rem]">
          <div className="text-muted-foreground">
            {details.kind === "movie" ? t("Directed by") : t("Created by")}
          </div>
          {makers.map(({ name, tmdbId }, index) => (
            <LinkButton
              key={tmdbId ?? name}
              anchor={`maker:${index}`}
              link={tmdbId === undefined ? null : { kind: "person", id: tmdbId }}
              onLink={onLink}
              label={name}
              className="block max-w-full truncate font-medium"
            >
              <span className="underline-offset-3 group-hover:underline group-focus-visible:underline">
                {name}
              </span>
            </LinkButton>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * A person's or franchise's link: a button that opens their titles, marked with `data-link` for
 * Back to give the keyboard to, or the same content as plain text when TMDB gave no id.
 */
function LinkButton({
  anchor,
  link,
  onLink,
  label,
  className,
  children,
}: {
  anchor: string;
  link: RelatedLink | null;
  onLink: SheetPlace["onLink"];
  label: string;
  className: string;
  children: ReactNode;
}) {
  if (!link) return <div className={className}>{children}</div>;

  return (
    <button
      type="button"
      data-link={`${anchor}:${link.kind}:${link.id}`}
      onClick={() => onLink(link, label, `${anchor}:${link.kind}:${link.id}`)}
      className={cn(
        "group rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-white",
        className,
      )}
    >
      {children}
    </button>
  );
}

function CastMember({ person }: { person: Person }) {
  // A photo that doesn't load leaves the initials.
  const [failed, setFailed] = useState(false);
  const photo = failed ? null : person.photoUrl;

  return (
    <>
      <div className="mx-auto size-16 overflow-hidden rounded-full bg-white/8 ring-1 ring-white/10">
        {photo ? (
          <img
            src={photo}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            onError={() => setFailed(true)}
            className="size-full object-cover"
          />
        ) : (
          <span
            aria-hidden
            className="grid size-full place-items-center text-sm font-semibold text-white/80"
          >
            {initials(person.name)}
          </span>
        )}
      </div>
      <div className="mt-2 truncate text-[0.8125rem] font-medium underline-offset-3 group-hover:underline group-focus-visible:underline">
        {person.name}
      </div>
      {person.role && <div className="truncate text-xs text-muted-foreground">{person.role}</div>}
    </>
  );
}

/** "AL" for Ada Lovelace. */
function initials(name: string): string {
  const words = name.split(/\s+/).filter(Boolean);

  return (
    (words[0]?.[0] ?? "") + (words.length > 1 ? (words.at(-1)?.[0] ?? "") : "")
  ).toUpperCase();
}

function MovieActions({
  details,
  versions,
  switching,
  saving,
}: {
  details: MovieDetails;
  versions: Versions;
  switching: boolean;
  saving: SaveToggle;
}) {
  const progress = useQuery(queries.progress({ movies: details.title.versions }));
  // Progress counts across a subscription's versions: Resume carries on from there in the
  // version that plays.
  const current = ownProgress(progress.data, versions.playing).toSorted((a, b) => b.at - a.at)[0];
  // A mark is of the film's versions in that subscription too, and stands over their progress.
  const film = filmScope(versions.title?.versions ?? details.title.versions, versions.playing);
  const filmMarks = useQuery(queries.filmMarks(film.versions));
  const ready = filmMarks.isSuccess && progress.isSuccess;
  const readError = filmMarks.error ?? progress.error;
  const mark = standingFilmMark(filmMarks.data ?? [], ownProgress(progress.data, versions.playing));
  const partly = ready && !mark && current && !current.finished && current.position > 0;
  const watched = mark ? mark.watched : current?.finished === true;
  const now = movieNow({ ...details.title, ...versions.playing }, details.backdropUrl);
  const removal = useRemoveFromContinue();
  const listed = useInContinueWatching(details.title);

  const marking = useTitleMarks(
    filmMarks.data && new Set(filmMarks.data.map((each) => each.revision)),
  );

  return (
    <Actions
      versions={versions}
      switching={switching}
      saving={saving}
      progress={partly ? current : undefined}
      primaryLabel={partly ? t("Resume") : t("Play")}
      primaryPending={!ready && !readError}
      onPrimary={() => {
        if (ready || readError) playTitle(now, resumePoint(partly ? current : undefined));
      }}
      onBeginning={partly ? () => playTitle(now, 0) : null}
      onRemove={listed ? () => removal.mutate(details.title) : null}
      removeError={removal.error}
      download={<MovieDownload title={now.title} />}
      markControl={
        // Until the marks are read, the sheet can't say which of the two the film needs.
        ready && (
          <MarkButton
            busy={marking.busy}
            watched={watched}
            onMark={(next) =>
              marking.mark(film, next, {
                name: details.title.title,
                episodes: false,
              })
            }
          />
        )
      }
      notice={
        <>
          <TitleMarkNotice marks={marking} className="mt-3" />
          {readError && (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {t("Couldn't read what you watched.")} {describeError(appError(readError))}{" "}
              <button
                onClick={() => {
                  void filmMarks.refetch();
                  void progress.refetch();
                }}
                className="text-white underline underline-offset-4"
              >
                {t("Try again")}
              </button>
            </p>
          )}
        </>
      }
    />
  );
}

/**
 * Mark watched, or Mark unwatched once it is: never disabled, so it keeps the keyboard's focus
 * while the mark is stored, and does nothing meanwhile.
 */
function MarkButton({
  busy,
  watched,
  onMark,
  label,
  size,
}: {
  /** A mark is being stored: the button takes no other meanwhile. */
  busy: boolean;
  watched: boolean;
  onMark: (watched: boolean) => void;
  /** What the button marks, as "Mark season watched"; a film's says only "Mark watched". */
  label?: { readonly watched: string; readonly unwatched: string };
  size?: "sm";
}) {
  return (
    <Button
      variant="ghost"
      size={size}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onClick={() => {
        if (!busy) onMark(!watched);
      }}
    >
      {watched ? <Circle /> : <Check />}
      {watched ? (label?.unwatched ?? t("Mark unwatched")) : (label?.watched ?? t("Mark watched"))}
    </Button>
  );
}

const NO_PROGRESS: readonly TitleProgress[] = [];

/**
 * How far the versions of `version`'s own subscription got. Another subscription's file is
 * another file, with its own length and its own episodes: where it stopped says nothing of where
 * this one resumes.
 */
function ownProgress(
  progress: readonly TitleProgress[] | undefined,
  version: { readonly subscriptionId: string },
): readonly TitleProgress[] {
  if (!progress) return NO_PROGRESS;

  return progress.filter((entry) => entry.title.subscriptionId === version.subscriptionId);
}

/**
 * How the episodes of the series version these details are of stand, in its own subscription,
 * as the main process last read them: what it read before stays when a later read fails.
 * `error` says why there is nothing to go by. No episode counts as unwatched on that.
 */
function useStanding(details: SeriesDetails) {
  // The sheet asked as it opened: a read that failed is tried again when the viewer says so, or
  // the record changes, and not by each part of the sheet that shows up.
  const read = useQuery({ ...queries.episodes(ownedId(details.title)), retryOnMount: false });

  return {
    standing: read.data,
    error: read.data || !read.error ? null : appError(read.error),
    retry: () => void read.refetch(),
  };
}

function SeriesActions({
  details,
  versions,
  switching,
  saving,
}: {
  details: SeriesDetails;
  versions: Versions;
  switching: boolean;
  saving: SaveToggle;
}) {
  const { standing, error, retry } = useStanding(details);
  const namedVersion = useVersionNames(versions.title)(versions.playing);
  const removal = useRemoveFromContinue();
  const listed = useInContinueWatching(details.title);

  const follow = (
    <FollowSeries title={versions.title} pending={versions.pending} version={versions.playing} />
  );

  const download = (
    <SeriesDownload
      key={ownedKey(versions.playing)}
      details={details}
      progress={standing?.progress ?? []}
      marks={standing?.marks ?? []}
      version={[namedVersion?.label, namedVersion?.source].filter(Boolean).join(" · ")}
      disabled={switching}
    />
  );

  if (!standing) {
    // Where the series goes on can't be said: nothing offers to play or resume on a guess. The
    // episodes below still play, each from its beginning.
    return (
      <div className="mt-6">
        <div className="flex flex-wrap items-center gap-3">
          {download}
          <SaveButton state={saving} />
          <TitleCollections
            title={versions.title}
            pending={versions.pending}
            version={versions.playing}
          />
          {follow}
        </div>
        <SaveError state={saving} />
        {error && (
          <p role="alert" className="mt-6 text-[0.9375rem] text-destructive">
            {t("Couldn't read what you watched.")} {describeError(error)}{" "}
            <button onClick={retry} className="text-white underline underline-offset-4">
              {t("Try again")}
            </button>
          </p>
        )}
      </div>
    );
  }

  const target = continuation(details, standing.progress, standing.marks);

  if (!target) {
    // Nothing to play yet, and still a series to save for when there is.
    return (
      <div className="mt-6">
        <div className="flex flex-wrap items-center gap-3">
          {download}
          <SaveButton state={saving} />
          <TitleCollections
            title={versions.title}
            pending={versions.pending}
            version={versions.playing}
          />
          {follow}
        </div>
        <SaveError state={saving} />
        <p className="mt-6 text-[0.9375rem] text-muted-foreground">{t("No episodes yet.")}</p>
      </div>
    );
  }

  const { episode, resume: partly, replay } = target;
  // Replay once every numbered episode is watched: the first of them, from its beginning.
  const which = { episode: episodeLabel(episode.season, episode.number) };

  const label = replay
    ? t("Replay {episode}", which)
    : partly
      ? t("Resume {episode}", which)
      : t("Play {episode}", which);

  const now = episodeNow(details, episode);

  return (
    <Actions
      versions={versions}
      switching={switching}
      saving={saving}
      progress={partly}
      primaryLabel={label}
      onPrimary={() => playTitle(now, resumePoint(partly))}
      onBeginning={partly ? () => playTitle(now, 0) : null}
      onRemove={listed ? () => removal.mutate(details.title) : null}
      removeError={removal.error}
      download={download}
      follow={follow}
    />
  );
}

function Actions({
  versions,
  switching,
  saving,
  progress,
  primaryLabel,
  primaryPending = false,
  onPrimary,
  onBeginning,
  onRemove,
  removeError,
  download,
  follow,
  markControl,
  notice,
}: {
  versions: Versions;
  /** Another version's details are on their way: nothing plays until they're here. */
  switching: boolean;
  saving: SaveToggle;
  progress: TitleProgress | undefined;
  primaryLabel: string;
  /** Keeps the initial focus while progress or marks are unresolved. */
  primaryPending?: boolean;
  onPrimary: () => void;
  onBeginning: (() => void) | null;
  /** Shown while Continue watching holds the title. */
  onRemove: (() => void) | null;
  /** Why the last removal failed. */
  removeError: Error | null;
  /** The selected movie or series download action, beside Play and Watchlist. */
  download?: ReactNode;
  /** A series' Follow, after Save and the collections menu. */
  follow?: ReactNode;
  /** Marks the title watched or unwatched, after the collections menu. */
  markControl?: ReactNode;
  /** Lines under the actions about what they did, as a mark's with Undo. */
  notice?: ReactNode;
}) {
  const { title, playing, automatic } = versions;
  const all = title?.versions ?? [];
  const named = useVersionNames(title);
  const said = named(playing);
  const several = title !== null && all.length > 1;

  return (
    <div className="mt-6">
      {progress && (
        <div className="mb-4 flex items-center gap-3">
          <Progress value={progress.position / progress.duration} className="w-56" />
          <span className="text-[0.8125rem] text-muted-foreground">{timeLeftOf(progress)}</span>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex">
          {/* Focused as the details arrive, so Enter plays. */}
          <Button
            variant="primary"
            size="lg"
            autoFocus
            disabled={switching}
            aria-busy={primaryPending || undefined}
            aria-disabled={primaryPending || undefined}
            onClick={onPrimary}
            className={cn(several && "rounded-r-none pr-5")}
          >
            <Play className="fill-current" />
            {primaryLabel}
          </Button>
          {several && (
            <VersionMenu
              title={title}
              picked={versions.picked}
              automatic={automatic}
              onPick={versions.onPick}
            >
              <ChevronDown />
            </VersionMenu>
          )}
        </div>
        {onBeginning && (
          <Button variant="secondary" size="lg" disabled={switching} onClick={onBeginning}>
            <RotateCcw />
            {t("From the beginning")}
          </Button>
        )}
        {download}
        <SaveButton state={saving} />
        <TitleCollections title={title} pending={versions.pending} version={playing} />
        {follow}
        {markControl}
        {onRemove && (
          <Button variant="ghost" onClick={onRemove}>
            {t("Remove from Continue watching")}
          </Button>
        )}
      </div>
      {/* What plays: "4K · English sound", and whose it is once several subscriptions list the
          title. A version without marks says nothing more. */}
      {said && (several || said.label !== t("Standard") || said.source) && (
        <div className="mt-3 text-[0.8125rem] text-muted-foreground">
          {[several || said.label !== t("Standard") ? said.label : null, said.source]
            .filter(Boolean)
            .join(" · ")}
        </div>
      )}
      <SaveError state={saving} />
      {removeError && (
        <p className="mt-3 text-sm text-destructive">{describeError(appError(removeError))}</p>
      )}
      {notice}
    </div>
  );
}

/**
 * What each version of `title` is called: what it sounds like and subtitles, and the name of its
 * subscription once the versions are of more than one. Versions that read the same are numbered
 * by their source-list order, matching the menu, within their own subscription.
 */
function useVersionNames(
  title: Title | null,
): (version: OwnedId) => { readonly label: string; readonly source: string | null } | null {
  const nameOf = useSubscriptionNames();
  const all = title?.versions ?? [];
  const owners = [...new Set(all.map((version) => version.subscriptionId))];

  const labels = new Map(
    versionOptions(all, title?.originalLanguage ?? null, owners).flatMap((group) =>
      group.versions.map(
        (version, at) =>
          [
            ownedKey(version),
            [
              group.quality,
              group.quality && group.label === t("Standard") ? null : group.label,
              group.versions.length > 1 ? t("Version {number}", { number: String(at + 1) }) : null,
            ]
              .filter(Boolean)
              .join(" · "),
          ] as const,
      ),
    ),
  );

  return (version) => {
    const label = labels.get(ownedKey(version));

    if (label === undefined) return null;

    return { label, source: owners.length > 1 ? nameOf(version.subscriptionId) : null };
  };
}

/** Guest stars an episode's row names. */
const GUESTS_SHOWN = 2;

/** "5 Mar 2024" from "2024-03-05"; a date written another way stays as it is. */
function airDate(text: string): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);

  return day
    ? formatDate(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])), "calendarDay")
    : text;
}

/** "Directed by Lotte Smit · With Ana Costa, Eva Vos", or "" when TMDB named no one. */
function creditsOf(episode: Partial<EpisodeDetails>): string {
  const directors = episode.directors ?? [];
  const guests = (episode.cast ?? []).slice(0, GUESTS_SHOWN).map((person) => person.name);

  return [
    directors.length > 0 ? t("Directed by {names}", { names: directors.join(", ") }) : null,
    guests.length > 0 ? t("With {names}", { names: guests.join(", ") }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Only the selected file's progress updates the still and facts, leaving episode selection alone. */
function EpisodeTransfer({ title }: { title: Extract<TitleRef, { kind: "episode" }> }) {
  const download = useDownloadOf(title.subscriptionId, title);
  const done = download ? transferred(download) : null;

  if (done === null) return null;

  return (
    <span aria-hidden className="absolute right-0 bottom-0 left-0 h-[3px] bg-white/20">
      <span
        className="block h-full bg-white"
        style={{ width: `${Math.min(100, Math.max(0, done * 100))}%` }}
      />
    </span>
  );
}

function EpisodeFacts({
  title,
  facts,
}: {
  title: Extract<TitleRef, { kind: "episode" }>;
  facts: string;
}) {
  const download = useDownloadOf(title.subscriptionId, title);

  return (
    <>
      <EpisodeDownloadStatus download={download} />
      {download && facts && <span aria-hidden>·</span>}
      <span className="min-w-0 truncate">{facts}</span>
    </>
  );
}

function Episodes({
  details,
  season: picked,
  onSeason: setSeason,
}: {
  details: SeriesDetails;
  /** The season picked here, which the sheet keeps for Back; null until one is. */
  season: number | null;
  onSeason: (season: number) => void;
}) {
  // How far the episodes got in this version's own subscription, and the ones marked there:
  // another subscription's are other files. While that can't be read, a row says nothing of how
  // its episode stands and offers no mark.
  const { standing } = useStanding(details);
  const stateOf = standing && episodeStates(standing.progress, standing.marks);
  const target = standing ? continuation(details, standing.progress, standing.marks) : null;
  const marking = useEpisodeMarks(ownedId(details.title), standing);

  // A season or the whole series at once, Undo going by the series' latest mark as it stands.
  const bulk = useTitleMarks(
    standing && new Set(standing.undoable === null ? [] : [standing.undoable]),
  );

  // Whose record a mark goes to, said once the title's versions are of several subscriptions.
  const source = useVersionNames(details.title)(details.title)?.source ?? null;
  // The season picked here, else the one being watched once progress has loaded.
  const season = picked ?? target?.episode.season ?? details.seasons[0]?.number ?? 1;
  const shown = details.seasons.find((each) => each.number === season) ?? details.seasons[0];

  // TMDB's details for the season shown, asked for as it shows. The provider's episodes stand
  // until they come, and the rows grow once, together.
  const enriched = useQuery({
    ...queries.season(details.title, shown?.number ?? season),
    enabled: shown !== undefined,
  });

  if (!shown) return null;
  const episodes: readonly (Episode & Partial<EpisodeDetails>)[] = enriched.data ?? shown.episodes;

  // A mark can move the series on to another season. The season in view stays, so the row just
  // marked keeps its place, with its dots and the keyboard's focus on them.
  const marks = {
    ...marking,
    // One mark at a time, of an episode or of many: while many are stored, no episode's line
    // or row speaks of an earlier one.
    change: bulk.busy ? null : marking.change,
    busy: marking.busy || bulk.busy,
    mark: (episode: Episode, watched: boolean) => {
      setSeason(shown.number);
      marking.mark(episode, watched);
    },
  };

  const series = ownedId(details.title);

  const every = (list: readonly Episode[]) =>
    !!stateOf && list.length > 0 && list.every((each) => stateOf(each).kind === "watched");

  const seasonWatched = every(episodes);
  const seriesWatched = every(details.seasons.flatMap((each) => each.episodes));

  // Only offered by a MarkButton, which takes none while a mark is stored.
  const markMany = (scope: MarkScope, watched: boolean, name: string) => {
    setSeason(shown.number);
    bulk.mark(scope, watched, { name, episodes: true });
  };

  // Offered once how the episodes stand was read, as each row's own marks are.
  const bulkMarks = stateOf && (
    <span className="flex flex-none items-center gap-1">
      <MarkButton
        busy={marks.busy}
        watched={seasonWatched}
        size="sm"
        label={{ watched: t("Mark season watched"), unwatched: t("Mark season unwatched") }}
        onMark={(watched) =>
          markMany({ kind: "season", series, season: shown.number }, watched, shown.name)
        }
      />
      <MarkButton
        busy={marks.busy}
        watched={seriesWatched}
        size="sm"
        label={{ watched: t("Mark series watched"), unwatched: t("Mark series unwatched") }}
        onMark={(watched) => markMany({ kind: "series", series }, watched, details.title.title)}
      />
    </span>
  );

  return (
    <section className="mt-10">
      {(details.seasons.length > 1 || bulkMarks) && (
        <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-2">
          {details.seasons.length > 1 && (
            <ChoiceStrip
              choices={details.seasons.map((each) => ({ value: each.number, label: each.name }))}
              picked={shown.number}
              onPick={setSeason}
            />
          )}
          <span className="ml-auto flex min-w-0 items-center gap-3">
            {source && <span className="min-w-0 text-xs text-muted-foreground">{source}</span>}
            {bulkMarks}
          </span>
        </div>
      )}
      <MarkNotice marks={marks} source={source} />
      <TitleMarkNotice marks={bulk} className="mx-2 mb-2" />
      <div>
        {episodes.map((episode) => {
          const state = stateOf?.(episode);

          const current =
            target?.episode &&
            sameOwned(target.episode, episodeFileVersion(episode, target.episode.id));

          const partly = state?.kind === "partial" ? state.progress : undefined;
          const file = episodeRef(episodeFileVersion(episode, partly?.title.id));
          const saving = marks.busy && marks.change?.episode.id === episode.id;

          const facts = [
            episode.airDate ? airDate(episode.airDate) : null,
            timeLeftOf(partly) ?? (episode.duration ? runtime(episode.duration) : null),
            saving ? t("Saving…") : null,
          ]
            .filter(Boolean)
            .join(" · ");

          const credits = creditsOf(episode);

          return (
            // The row plays, and the dots beside it mark: two buttons side by side, neither
            // inside the other. Rows hold their top as they grow, so what is in view stays put.
            <div
              key={episode.id}
              className={cn(
                "group grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4 rounded-xl px-2 py-3 hover:bg-white/5",
                current && "bg-white/[0.04]",
              )}
            >
              <button
                onMouseDown={(event) => event.preventDefault()}
                onClick={() =>
                  playTitle(
                    episodeNow(details, episodeFileVersion(episode, partly?.title.id)),
                    resumePoint(partly),
                  )
                }
                className="grid w-full min-w-0 grid-cols-[2.5rem_12.5rem_minmax(0,1fr)] items-start gap-4 text-left"
              >
                <span className="text-center text-lg text-muted-foreground tabular-nums">
                  {episode.number}
                </span>
                <span className="relative block aspect-video overflow-hidden rounded-lg">
                  <Artwork
                    url={episode.stillUrl}
                    name={episode.title}
                    size="wide"
                    className="text-[0.625rem]"
                  />
                  <EpisodeTransfer title={file} />
                </span>
                <span className="min-w-0">
                  <span className="flex items-baseline gap-3">
                    <span className="min-w-0 flex-1 truncate text-[0.9375rem] font-medium">
                      {episode.title}
                    </span>
                    {episode.rating != null && (
                      <span className="flex-none text-[0.8125rem] text-muted-foreground">
                        ★ {formatDecimal(episode.rating, 1)}
                      </span>
                    )}
                  </span>
                  <span className="flex h-4 min-w-0 items-center gap-1 text-xs text-muted-foreground">
                    <EpisodeFacts title={file} facts={facts} />
                  </span>
                  {partly && (
                    <Progress value={partly.position / partly.duration} className="mt-2 w-40" />
                  )}
                  {episode.plot && (
                    <span className="mt-1 line-clamp-3 block text-[0.8125rem] text-foreground/85">
                      {episode.plot}
                    </span>
                  )}
                  {credits && (
                    <span className="mt-1 block truncate text-xs text-muted-foreground">
                      {credits}
                    </span>
                  )}
                </span>
              </button>
              <span className="flex w-8 flex-none flex-col items-center gap-1.5 text-muted-foreground">
                <EpisodeDownload title={file} />
                {episode.versions && episode.versions.length > 1 && (
                  <EpisodeVersionMenu
                    episode={episode}
                    details={details}
                    progress={standing?.progress ?? []}
                    marks={standing?.marks ?? []}
                  />
                )}
                {/* While a mark is stored the row claims neither state. */}
                {saving ? (
                  <CircleDashed className="size-4 opacity-50" aria-hidden />
                ) : (
                  state?.kind === "watched" && (
                    <Check className="size-4" aria-label={t("Watched")} />
                  )
                )}
                {state && (
                  <EpisodeMenu episode={episode} state={state.kind} source={source} marks={marks} />
                )}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** Every imported episode file remains selectable, with progress owned by that exact id. */
function EpisodeVersionMenu({
  episode,
  details,
  progress,
  marks,
}: {
  episode: Episode;
  details: SeriesDetails;
  progress: readonly TitleProgress[];
  marks: readonly EpisodeMark[];
}) {
  return (
    <VersionMenu
      title={{
        ...details.title,
        versions: (episode.versions ?? []).map((version) => ({
          ...version,
          subscriptionId: episode.subscriptionId,
        })),
      }}
      picked={null}
      remember={false}
      trigger={
        <Button
          variant="ghost"
          size="icon-sm"
          title={t("{count} versions", { count: episode.versions?.length ?? 0 })}
          aria-label={t("Versions for {episode}", {
            episode: episodeLabel(episode.season, episode.number),
          })}
        />
      }
      onPick={(version) => {
        if (!version) return;

        const state = episodeStates(
          progress,
          marks,
        )({
          ...episode,
          id: version.id,
          ...defined({
            versions: episode.versions
              ? episode.versions.filter((file) => file.id === version.id)
              : undefined,
          }),
          exactVersion: true,
        });

        playTitle(
          episodeNow(details, episodeFileVersion(episode, version.id)),
          resumePoint(state.kind === "partial" ? state.progress : undefined),
        );
      }}
    >
      <ChevronDown />
    </VersionMenu>
  );
}
