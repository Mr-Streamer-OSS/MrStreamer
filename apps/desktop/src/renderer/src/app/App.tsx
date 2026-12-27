import {
  describeProfileError,
  profileStatus,
  subscribeProfiles,
  syncProfiles,
} from "../features/profiles/profiles.ts";
import { ProfileGate } from "../features/profiles/ProfileGate.tsx";
import { ProfileMenu } from "../features/profiles/ProfileMenu.tsx";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { hasTitles, ownedKey } from "@mrstreamer/contracts/subscription";
import { ConnectScreen } from "../features/connect/ConnectScreen.tsx";
import { DownloadsPage, RecoveryAlert } from "../features/downloads/DownloadsPage.tsx";
import { RecordingsPage } from "../features/recordings/RecordingsPage.tsx";
import { syncRecordings } from "../features/recordings/recordings.ts";
import { QuitDialog } from "../features/recordings/QuitDialog.tsx";
import { HomeScreen } from "../features/home/HomeScreen.tsx";
import { GuidePage } from "../features/live/GuidePage.tsx";
import { ReminderBanners } from "../features/reminders/ReminderBanners.tsx";
import { SearchPalette } from "../features/search/SearchPalette.tsx";
import { BarFrame, Brand, WindowBar } from "../components/WindowBar.tsx";
import { SettingsPage } from "../features/settings/SettingsPage.tsx";
import { TitlesPage } from "../features/titles/TitlesPage.tsx";
import { UpdateReminder } from "../features/updates/UpdateReminder.tsx";
import { DetailsView } from "../features/titles/DetailsView.tsx";
import { TitleWatch } from "../features/titles/TitleWatch.tsx";
import { SavedSheet } from "../features/watchlist/SavedSheet.tsx";
import { WatchlistPage } from "../features/watchlist/WatchlistPage.tsx";
import { ReceiverBar, useReceiverBar } from "../features/watch/ReceiverBar.tsx";
import { Flash } from "../features/watch/Flash.tsx";
import { WatchScreen } from "../features/watch/WatchScreen.tsx";
import { downloadsQuery } from "../lib/downloads.ts";
import { queries, useLastChannel } from "../lib/queries.ts";
import { cn } from "../lib/utils.ts";
import { PresentationVisible } from "../lib/presentation.ts";
import { outputs, useOutput } from "../player/output.ts";
import { player, usePlayer } from "../player/player.ts";
import { titlePlayer } from "../player/title-player.ts";
import { hasModifier } from "./platform.ts";
import { showReceiverPlayback } from "./receiver-playback.ts";
import { useFeatureEntries } from "./analytics.ts";
import { withoutTitles, useUi, type View } from "./ui-store.ts";

/** The window, and the question Quit asks while a recording's time goes on, whatever it shows. */
export function App() {
  const client = useQueryClient();
  const profile = useSyncExternalStore(subscribeProfiles, profileStatus);
  // Retry configures the durable selection when known, then reloads its language and output.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => syncProfiles(client), [client, attempt]);

  return (
    <>
      {profile.pending ? null : profile.locked && profile.owner ? (
        <ProfileGate key={`${profile.owner.id}:${profile.owner.revision}`} owner={profile.owner} />
      ) : profile.error !== null ? (
        <RecoveryScreen
          message={describeProfileError(profile.error)}
          onRetry={() => setAttempt((count) => count + 1)}
        />
      ) : (
        <Screen key={profile.owner ? `${profile.owner.id}:${profile.owner.revision}` : "initial"} />
      )}
      {/* Quit's question reads recordings and downloads, which a locked viewer can't. */}
      {!profile.pending && !profile.locked && <QuitDialog />}
    </>
  );
}

function Screen() {
  const subscriptions = useQuery(queries.subscriptions());
  const confirmed = subscriptions.data;
  const ready = confirmed !== undefined;
  const preferences = useQuery({ ...queries.preferences(), enabled: ready });
  const updateOffer = !!useQuery({ ...queries.updates(), enabled: ready }).data?.offer;

  const remembered = useQuery({
    ...queries.rememberedLiveBrowse(),
    enabled: ready && confirmed.length > 0,
  });

  // Main resolves supported remembered discovery and legacy downgrade writes once per startup.
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    if (!subscriptions.data?.length) {
      setRestored(false);

      return;
    }

    if (restored || remembered.isPending) return;
    useUi.setState({ list: remembered.data ?? { kind: "all" } });
    setRestored(true);
  }, [subscriptions.data, remembered.data, remembered.isPending, restored]);

  // Connect shows only with no subscription saved. One whose password or link can't be read
  // stays in the lists with what it loaded, and Settings is where it is entered again.
  const connect = ready && confirmed.length === 0;
  useFeatureEntries(
    subscriptions.isSuccess && !preferences.isPending,
    connect,
    subscriptions.isSuccess && !subscriptions.data.some(hasTitles),
    updateOffer,
  );

  // Downloads and Recordings stand alone without one: Connect opens them, and Add subscription
  // goes back.
  const offline = useUi((state) =>
    state.view === "downloads" || state.view === "recordings" ? state.view : null,
  );

  // The login form replaces everything, and a receiver's controls with it: what it plays ends.
  useEffect(() => {
    if (connect) outputs.stop();
  }, [connect]);
  // A download names the subscription of its account as it is now.
  const client = useQueryClient();
  useEffect(() => {
    void client.invalidateQueries({ queryKey: downloadsQuery().queryKey });
  }, [client, subscriptions.data]);
  useEffect(() => syncRecordings(client), [client]);

  const retryFailed = () => {
    if (subscriptions.isError) void subscriptions.refetch();

    if (preferences.isError) void preferences.refetch();
  };

  if (!ready && subscriptions.isError) {
    return (
      <RecoveryScreen
        message={describeProfileError(subscriptions.error)}
        busy={subscriptions.isFetching}
        onRetry={retryFailed}
      />
    );
  }

  if (!ready || preferences.isPending) return null;

  const refreshFailure = subscriptions.isError
    ? subscriptions.error
    : preferences.isError
      ? preferences.error
      : null;

  const content = connect ? (
    offline ? (
      <Offline page={offline} />
    ) : (
      <ConnectScreen />
    )
  ) : restored ? (
    <Shell liveOnly={!confirmed.some(hasTitles)} alerted={refreshFailure !== null} />
  ) : null;

  // The first Home read belongs to restored discovery, not the temporary default All list.
  if (!content) return null;

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1">{content}</div>
      {refreshFailure !== null && (
        <div
          className="max-h-[40%] flex-none overflow-y-auto border-t border-white/10 bg-black px-6 py-3"
          style={connect ? undefined : { marginBottom: "var(--receiver-bar, 0px)" }}
        >
          <RecoveryAlert
            message={describeProfileError(refreshFailure)}
            busy={
              (subscriptions.isError && subscriptions.isFetching) ||
              (preferences.isError && preferences.isFetching)
            }
            onRetry={retryFailed}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Full-window recovery when the current profile or its initial subscription list cannot be read:
 * keeps the drag bar and profile switcher without mounting pages or personal reads.
 */
function RecoveryScreen({
  message,
  busy = false,
  onRetry,
}: {
  message: string;
  busy?: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="flex h-full flex-col">
      <BarFrame>
        <Brand />
        <div className="ml-auto flex shrink-[1000] items-center gap-1.5">
          <ProfileMenu />
        </div>
      </BarFrame>
      <div className="min-h-0 flex-1 overflow-y-auto p-10">
        <RecoveryAlert message={message} busy={busy} onRetry={onRetry} />
      </div>
    </div>
  );
}

/**
 * The page (Home, Live TV, Movies, Series, Watchlist, Downloads or Recordings), with details, Watch and a playing title
 * opening over it. The page stays laid out underneath, so leaving any of them finds it scrolled
 * where it was, and takes no input meanwhile. Search and settings are available everywhere.
 * Subscriptions with live TV only, unmapped playlists, have no Movies or Series: Home stands in
 * for them. While a receiver on the network is connected, its bar stands at the foot of every
 * page, and the pages end above. A reminder that told shows its notice over all of them. The
 * launch's update reminder waits for the page with nothing over it.
 */
function Shell({ liveOnly, alerted = false }: { liveOnly: boolean; alerted?: boolean }) {
  const view = useUi((state) => (liveOnly && !withoutTitles(state.view) ? "home" : state.view));
  const watching = useUi((state) => state.watching);
  const playingTitle = useUi((state) => state.playingTitle);
  const details = useUi((state) => state.details);
  const visit = useUi((state) => state.visit);
  const savedEntry = useUi((state) => state.savedEntry);
  const settingsOpen = useUi((state) => state.settings !== null);
  const searchOpen = useUi((state) => state.searchOpen);
  const updateDialog = useUi((state) => state.updateDialog);
  const covered = watching || playingTitle;
  useReceiverBar();
  const client = useQueryClient();
  // A receiver that plays as the window opens gets its controls back, unless the pages have gone
  // by the time the lists say what it plays.
  useEffect(() => {
    const leaving = new AbortController();
    void showReceiverPlayback(client, leaving.signal).catch(() => {});

    return () => leaving.abort();
  }, [client]);
  // Watch and a playing title play sound, at the viewer's volume; the page underneath goes back to
  // a muted preview. One place decides, so a channel picked over a playing title, which opens Watch
  // before the title has gone, keeps its sound.
  useEffect(() => player.setAudible(covered), [covered]);
  usePreview(covered, view);
  // The login form replaces everything: nothing may keep playing, or holding the connection,
  // behind it. What a receiver played has ended by now (see App), and is forgotten here.
  useEffect(
    () => () => {
      titlePlayer.close();
      player.makeWay();
    },
    [],
  );

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!hasModifier(event)) return;

      if (event.key === "k") useUi.setState((state) => ({ searchOpen: !state.searchOpen }));
      else if (event.key === ",") useUi.setState({ settings: "general", searchOpen: false });
      else return;
      event.preventDefault();
    }

    window.addEventListener("keydown", onKey);

    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const pageActive = !covered && !details && !savedEntry;

  const liveHasFlash =
    view === "live" && pageActive && !settingsOpen && !searchOpen && !updateDialog;

  return (
    <>
      <div
        className={cn(
          alerted ? "h-full" : "h-[calc(100%-var(--receiver-bar,0px))]",
          covered && "invisible",
        )}
        inert={!pageActive || settingsOpen ? true : undefined}
      >
        <PresentationVisible value={!covered}>
          {view === "home" ? (
            <HomeScreen active={pageActive} />
          ) : view === "live" ? (
            <GuidePage active={pageActive} />
          ) : view === "watchlist" ? (
            <WatchlistPage active={pageActive} />
          ) : view === "downloads" ? (
            <DownloadsPage />
          ) : view === "recordings" ? (
            <RecordingsPage />
          ) : (
            // Its own page per kind, so one never shows the other's lists while its own load.
            <TitlesPage
              key={view}
              kind={view === "movies" ? "movie" : "series"}
              active={pageActive}
            />
          )}
        </PresentationVisible>
      </div>
      {/* Closed under Settings, whose Escape would otherwise reach the sheet's focus first. The
          page's bar is inert behind them, so details keep one of their own for Back. Each visit
          gets a sheet of its own, the same title's on Back too, so what Back restores applies
          once. */}
      {details && !covered && !settingsOpen && (
        <DetailsView
          key={`${visit}:${details.kind}:${ownedKey(details)}`}
          target={details}
          bar={<WindowBar className="bg-black" />}
        />
      )}
      {savedEntry && !covered && !settingsOpen && (
        <SavedSheet key={ownedKey(savedEntry)} entry={savedEntry} />
      )}
      {!covered && <ReceiverBar />}
      {watching && <WatchScreen />}
      {playingTitle && <TitleWatch />}
      <ReminderBanners />
      <UpdateReminder />
      <SearchPalette />
      <SettingsPage />
      {!covered && !liveHasFlash && <Flash />}
    </>
  );
}

/**
 * Downloads or Recordings with no subscription saved: the page alone, and a copy or a recording
 * playing over it. Nothing else plays, so that is all the sound there is.
 */
function Offline({ page }: { page: "downloads" | "recordings" }) {
  const playingTitle = useUi((state) => state.playingTitle);
  useEffect(() => player.setAudible(playingTitle), [playingTitle]);
  useEffect(() => () => titlePlayer.close(), []);

  return (
    <>
      <div className={cn("h-full", playingTitle && "invisible")} inert={playingTitle || undefined}>
        {page === "downloads" ? <DownloadsPage standalone /> : <RecordingsPage standalone />}
      </div>
      {playingTitle && <TitleWatch />}
    </>
  );
}

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);

  return () => document.removeEventListener("visibilitychange", onChange);
}

/**
 * Pages that show the last channel's muted preview. Movies, Series and the Watchlist show artwork
 * instead.
 */
const PREVIEWS: Record<View, boolean> = {
  home: true,
  live: true,
  movies: false,
  series: false,
  watchlist: false,
  downloads: false,
  recordings: false,
};

/**
 * Keeps the last channel playing, muted, behind Home and the guide. Movies, Series and the
 * Watchlist stop it, and coming back starts it again, muted. A minimised or hidden window stops
 * a muted preview too, and showing it again starts the preview again. A preview that failed, as
 * when another device holds the connection, stays failed. Watch and a playing title are left
 * alone. Nothing previews while a receiver is connected, which the provider's one connection is
 * for; back here, it starts again.
 */
function usePreview(covered: boolean, view: View): void {
  const visible = useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState === "visible",
  );

  const playing = usePlayer((state) => state.channel);
  const audible = usePlayer((state) => state.audible);
  const failed = usePlayer((state) => state.phase.kind === "failed");
  const last = useLastChannel();
  const channel = playing ?? last;
  // Channels for adults show only in Live TV, while Settings shows them, so none plays behind
  // Home, nor behind the guide once they are turned off.
  const adults = useQuery(queries.preferences()).data?.adultTitles ?? false;
  const previews = PREVIEWS[view] && !(channel?.adult && (view === "home" || !adults));
  const here = useOutput((state) => state.status.output.kind === "local");
  useEffect(() => {
    if (covered || !here) return;

    if (!previews) {
      player.setAudible(false);

      if (!failed) player.suspend();

      return;
    }

    if (!visible) {
      if (!audible && !failed) player.suspend();
    } else if (channel) player.preview(channel);
  }, [covered, previews, visible, audible, failed, channel, here]);
}
