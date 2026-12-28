import { preview, providerRequired, isExample } from "../preview/session.ts";
import { Fragment, createElement as h, useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { Programme } from "@mrstreamer/contracts/guide";
import { t as sharedT } from "@mrstreamer/core/i18n";
import { isSeparator } from "@mrstreamer/core/catalogue/normalize";
import type { LiveCatalogue, ProviderChannel } from "@mrstreamer/core/provider";
import { xtreamProvider } from "@mrstreamer/core/xtream";
import { shownRows, type Channels } from "../connect/sources.ts";
import { sources } from "../bootstrap/sources.ts";
import { playlistReader } from "../connect/playlist.ts";
import { libraryIntents } from "../library/intents.ts";
import { nativeCredentials } from "../platform/credentials.ts";
import { safeFetch, USER_AGENT } from "../platform/fetch.ts";
import { useStore } from "../platform/store.ts";
import { inTasks } from "../platform/tasks.ts";
import { colors, useLargeText } from "../ui/theme.ts";
import { programmeEntry } from "../play-entry/programme.ts";
import type { ChannelIdentity } from "./routes.ts";
import { catalogue } from "@mrstreamer/mobile/language";
import { Button } from "./ui.tsx";

const t = catalogue(
  {
    "No archive for this channel": "No archive for this channel",
    "Outside the provider's archive": "Outside the provider's archive",
    "Couldn't check playback": "Couldn't check playback",
    "Restore the source login in Settings": "Restore the source login in Settings",
  },
  {
    "nl-NL": {
      "No archive for this channel": "Geen archief voor deze zender",
      "Outside the provider's archive": "Buiten het archief van de provider",
      "Couldn't check playback": "Afspelen kon niet worden gecontroleerd",
      "Restore the source login in Settings": "Herstel de login van de bron in Instellingen",
    },
  },
);

type ArchiveAuthority = NonNullable<ReturnType<typeof sources.onDemand>> | Channels;

const archives = new WeakMap<ArchiveAuthority, Promise<LiveCatalogue>>();

// Cache by the signed-in reader (or playlist channel generation), never by unrelated store ticks.
function archiveCatalogue(key: ArchiveAuthority, sourceId: string) {
  let pending = archives.get(key);

  if (pending) return pending;
  pending = (async () => {
    const authority = await nativeCredentials().read(sourceId);

    if (!authority) throw new Error("login");

    const platform = { userAgent: USER_AGENT, inTasks, fetch: safeFetch };

    const reader =
      authority.kind === "xtream"
        ? xtreamProvider(authority, platform)
        : playlistReader(authority.link, platform);

    return reader.liveCatalogue();
  })();
  archives.set(key, pending);
  void pending.catch(() => {
    if (archives.get(key) === pending) archives.delete(key);
  });

  return pending;
}

function listedSource(state: ReturnType<typeof sources.state.get>, identity: ChannelIdentity) {
  const matches =
    state.kind === "ready" ? state.sources.filter((s) => s.id === identity.sourceId) : [];

  const source = matches.length === 1 ? matches[0] : undefined;
  const key = source?.kind === "xtream" ? sources.onDemand(source.id) : source?.channels;

  const listed =
    !!source &&
    shownRows(source.channels)?.filter(
      (r) => r.key === `${identity.sourceId}:${identity.channelId}`,
    ).length === 1;

  return { source, key, listed };
}

/**
 * Live uses the listed channel immediately. Archive support comes with the provider's list the app
 * loaded; only while that isn't in, or didn't come, is it a separate, cached read.
 */
export function ProgrammeActions({
  identity,
  programme,
  channelName,
  inset,
}: {
  identity: ChannelIdentity;
  programme: Programme;
  channelName: string;
  /** The programme's side padding: 16dp pushed, 24dp in a pane. */
  inset: number;
}) {
  const state = useStore(sources.state);
  const { play } = useStore(libraryIntents.state);
  const stacked = useLargeText();
  const [retry, setRetry] = useState(0);
  const { key, listed } = listedSource(state, identity);
  // Whether the archive could hold it: not before it starts, nor with times that make no sense.
  const aired = programme.start < Math.min(programme.stop, Date.now());
  const days = listed ? sources.catchupDays(identity.sourceId, identity.channelId) : undefined;
  const lookUp = listed && aired && days === undefined;

  const [answer, setAnswer] = useState<{
    key: ArchiveAuthority;
    channelId: string;
    channel: ProviderChannel | null;
    failed: boolean;
    login?: boolean;
  }>();

  useEffect(() => {
    if (!key || !lookUp) return;
    let active = true;
    void archiveCatalogue(key, identity.sourceId).then(
      (catalogue) => {
        // As the loaded list has it, without the entries between channels.
        const channels = catalogue.channels.filter(
          (c) => c.id === identity.channelId && !isSeparator(c.name),
        );

        const channel = channels.length === 1 ? channels[0]! : null;

        // A list without it, or with two, says nothing of its archive.
        if (active)
          setAnswer({ key, channelId: identity.channelId, channel, failed: channel === null });
      },
      // Promise rejections are untyped; narrow the external failure before using its message.
      // oxlint-disable-next-line anti-slop/no-unknown-parameters
      (error: unknown) => {
        if (active)
          setAnswer({
            key,
            channelId: identity.channelId,
            channel: null,
            failed: true,
            login: error instanceof Error && error.message === "login",
          });
      },
    );

    return () => {
      active = false;
    };
  }, [key, identity.sourceId, identity.channelId, lookUp, retry]);

  if (!play) return null;

  const looked =
    lookUp && answer?.key === key && answer?.channelId === identity.channelId ? answer : undefined;

  const ready =
    days === undefined
      ? looked
      : { channel: { id: identity.channelId, catchupDays: days }, failed: false, login: false };

  const entryNow = () =>
    programmeEntry(
      identity,
      ready?.channel ?? { id: identity.channelId, catchupDays: null },
      channelName,
      programme,
      Date.now(),
    );

  const entry = listed || (preview.get() && isExample(identity.sourceId)) ? entryNow() : null;

  const run = (archive: boolean) => {
    if (providerRequired("play", identity.sourceId)) return;
    const current = listedSource(sources.state.get(), identity);

    if (current.key !== key || !current.listed) return;

    const currentEntry = entryNow();
    const intent = archive ? currentEntry?.archive : currentEntry?.live;

    if (archive && !intent) setRetry((n) => n + 1);

    if (intent) libraryIntents.state.get().play?.(intent);
  };

  // A future programme already shows its time and Remind me, and bad guide times leave Live as is.
  const line =
    entry && (!key || ready?.login)
      ? t("Restore the source login in Settings")
      : ready?.failed
        ? t("Couldn't check playback")
        : !entry
          ? t("Channel unavailable")
          : !ready
            ? null
            : entry.reason === "none"
              ? t("No archive for this channel")
              : entry.reason === "outside"
                ? t("Outside the provider's archive")
                : null;

  return h(
    Fragment,
    null,
    entry
      ? h(
          View,
          {
            style: {
              flexDirection: stacked ? "column" : "row",
              gap: 8,
              paddingTop: 20,
              paddingHorizontal: inset,
            },
          },
          h(Button, {
            label: t("Watch live"),
            icon: "play-arrow",
            filled: true,
            grow: !stacked,
            onPress: () => run(false),
          }),
          entry.archive
            ? h(Button, {
                label: t(programme.stop <= Date.now() ? "Catch-up" : "Play from start"),
                icon: "replay",
                grow: !stacked,
                onPress: () => run(true),
              })
            : null,
        )
      : null,
    line
      ? h(
          View,
          {
            style: {
              flexDirection: stacked ? "column" : "row",
              alignItems: stacked ? "flex-start" : "center",
              gap: 8,
              paddingTop: 16,
              paddingHorizontal: inset,
            },
          },
          h(
            Text,
            {
              accessibilityLiveRegion: "polite",
              style: {
                ...(stacked ? null : { flex: 1 }),
                color: colors.text,
                fontSize: 14,
                lineHeight: 20,
              },
            },
            line,
          ),
          ready?.failed && !ready.login
            ? h(Button, {
                label: sharedT("Try again"),
                onPress: () => {
                  if (key) archives.delete(key);
                  setRetry((n) => n + 1);
                },
              })
            : null,
        )
      : null,
  );
}
