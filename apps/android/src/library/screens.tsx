import { t as homeT } from "../home/copy.ts";
import { preview, providerRequired, isExample } from "../preview/session.ts";
import { t as previewCopy } from "../preview/copy.ts";
import { stopSeriesDownloads } from "../downloads/series.ts";
import {
  SeriesDialogs,
  SeriesDownloadRow,
  SeriesDownloadScope,
  type SeriesDownloadProps,
} from "../downloads/series-download.tsx";
import { router, useLocalSearchParams, useSegments } from "expo-router";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  FlatList,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  COLLECTION_SORTS,
  type Title,
  type TitleKind,
  type Episode,
} from "@mrstreamer/contracts/ondemand";
import { ownedKey } from "@mrstreamer/contracts/subscription";
import { formatDecimal, formatList, formatNumber } from "@mrstreamer/core/i18n";
import { collectionRows } from "@mrstreamer/core/ondemand/collections";
import { versionOptions } from "@mrstreamer/core/ondemand/version-options";
import type { Steps } from "@mrstreamer/core/steps";
import { TITLE_LANGUAGES } from "@mrstreamer/core/ondemand/languages";
import { languageName } from "@mrstreamer/core/ondemand/tracks";
import { runtime } from "@mrstreamer/core/viewing/continue";
import { layoutFor, type DestinationRoute } from "../navigation/destinations.ts";
import { destinationIn, useOpenShared } from "../navigation/open.ts";
import { Screen } from "../navigation/screen.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Sheet } from "../ui/sheet.tsx";
import { colors } from "../ui/theme.ts";
import { useStore } from "../platform/store.ts";
import { readJsonResult, writeJson } from "../platform/storage.ts";
import { inTasks } from "../platform/tasks.ts";
import { browseCollection, type BrowseChoices, type BrowsedCollection } from "./browse.ts";
import { useLocale } from "./catalogue.ts";
import { t } from "./i18n.ts";
import {
  libraryDownloads,
  libraryIntents,
  libraryViewing,
  type MediaIdentity,
  type ViewingPresentationAdapter,
} from "./intents.ts";
import type { DetailState, LibraryModel } from "./model.ts";
import {
  Artwork,
  CountRow,
  CountSummary,
  FilledButton,
  Icon,
  OutlinedButton,
  Poster,
  Press,
  RadioRow,
  Recovery,
  SheetHeading,
  sheetLine,
  StatusLine,
  TextButton,
  TextTabs,
  typeScale,
} from "./parts.tsx";
import { useLibraryModel } from "./runtime.ts";
import { collectionId, routeChoices } from "./route.ts";
import { chosenVersion, readableFallbackVersion, versionMemory } from "./versions.ts";

const sorts = {
  added: "Recently added",
  popular: "Popular",
  rating: "Rating",
  title: "Title",
} as const;

/** Tab labels, but 4K, which reads the same in every language. */
const tabs = {
  "for-you": "For you",
  new: "New",
  genres: "Genres",
  services: "Services",
  all: "All",
} as const;

/** From 840dp wide (Material's expanded class) a series' title column sits beside its episodes. */
const BESIDE = 840;

let memory: ReturnType<typeof versionMemory> | undefined;
const savedVersions = () => (memory ??= versionMemory({ readJson: readJsonResult, writeJson }));

/** Phones keep Paper A's 16dp margins; beside the rail, from 600dp, they are 24dp. */
function useMargins() {
  const { width } = useWindowDimensions();
  const rail = layoutFor(width) === "rail";

  return { width, rail, inset: rail ? 24 : 16 };
}

/**
 * Opens a title's details from a row that shows it. A row can be of lists since replaced: one that
 * now lists the title for adults only, or no longer, opens nothing, as on iOS.
 */
function openTitle(
  model: LibraryModel,
  destination: DestinationRoute,
  title: Title,
  requested: boolean | { readonly subscriptionId: string; readonly id: string } = false,
) {
  if (model.title(title.kind, title.key)?.adult !== false) return;
  const chosen = requested === true ? title : requested === false ? undefined : requested;

  router.push({
    pathname: `/${destination}/library/details`,
    params: {
      kind: title.kind,
      title: title.key,
      requested: chosen ? ownedKey(chosen) : "",
    },
  });
}

/** Whether any source lists a movie or a series. */
function hasTitles(model: LibraryModel) {
  return model.made("movie").size("all") + model.made("series").size("all") > 0;
}

/**
 * The state of the lists when a screen has nothing to show: still text while they load, the
 * providers that failed with Try again, or that there is nothing.
 */
function ListRecovery({ model, empty }: { model: LibraryModel; empty: string }) {
  const state = useStore(model.state);
  const open = useOpenShared();

  if (state.loading) return <Recovery message={t("Loading…")} />;

  const failures = state.failures.filter((label) => !state.needsLogin.includes(label));

  if (state.failures.length)
    return (
      <>
        {state.needsLogin.length ? (
          <Recovery
            message={t("Restore the login for {providers} in Settings.", {
              providers: formatList(state.needsLogin),
            })}
            action={<TextButton label={t("Settings")} onPress={() => open("settings")} />}
          />
        ) : null}
        {failures.length ? (
          <Recovery
            icon="cloud-off"
            message={t("Couldn't load movies and series from {providers}.", {
              providers: formatList(failures),
            })}
            action={
              <OutlinedButton
                label={t("Try again")}
                icon="refresh"
                onPress={() => void model.refresh()}
              />
            }
          />
        ) : null}
      </>
    );

  return <Recovery message={empty} />;
}

/** Docked above the navigation bar while an update failed and the last list still shows. */
function StaleStatus({ model }: { model: LibraryModel }) {
  const state = useStore(model.state);
  const open = useOpenShared();

  if (!hasTitles(model) || !state.failures.length) return null;

  const failures = state.failures.filter((label) => !state.needsLogin.includes(label));

  return (
    <>
      {state.needsLogin.length ? (
        <StatusLine
          message={t("Restore the login for {providers} in Settings.", {
            providers: formatList(state.needsLogin),
          })}
          actions={<TextButton label={t("Settings")} onPress={() => open("settings")} />}
        />
      ) : null}
      {failures.length ? (
        <StatusLine
          message={`${t("Couldn't update movies and series from {providers}.", {
            providers: formatList(failures),
          })} ${t("Showing the last list.")}`}
          actions={<TextButton label={t("Retry")} onPress={() => void model.refresh()} />}
        />
      ) : null}
    </>
  );
}

/**
 * A collection's posters in rows that fill the width: 120dp posters with 10dp gaps on phones,
 * 132dp with 12dp beside the rail, as many to a row as fit, never fewer than two.
 */
function PosterGrid({
  titles,
  onOpen,
}: {
  titles: readonly Title[];
  onOpen: (title: Title) => void;
}) {
  const { width, rail, inset } = useMargins();
  const insets = useSafeAreaInsets();
  const [measured, setMeasured] = useState(0);
  const space = (measured || width - (rail ? 88 : 0)) - inset * 2;
  const gap = rail ? 12 : 10;
  const columns = Math.max(2, Math.floor((space + gap) / ((rail ? 132 : 120) + gap)));
  const poster = Math.floor((space - gap * (columns - 1)) / columns);
  const rows: Title[][] = [];

  for (let at = 0; at < titles.length; at += columns) rows.push(titles.slice(at, at + columns));

  return (
    <FlatList
      data={rows}
      keyExtractor={(row) => row[0]!.key}
      onLayout={(event) => setMeasured(event.nativeEvent.layout.width)}
      contentContainerStyle={{
        gap: rail ? 16 : 14,
        paddingHorizontal: inset,
        paddingTop: rail ? 20 : 16,
        paddingBottom: insets.bottom + 16,
      }}
      renderItem={({ item }) => (
        <View style={{ flexDirection: "row", gap }}>
          {item.map((title) => (
            <Poster key={title.key} title={title} width={poster} onPress={() => onOpen(title)} />
          ))}
        </View>
      )}
    />
  );
}

/** A row that opens a genre's or a service's collection, with its count in a right lane. */
function CollectionLink({
  name,
  count,
  inset,
  onPress,
}: {
  name: string;
  count: number;
  inset: number;
  onPress: () => void;
}) {
  return (
    <Press
      label={`${name} · ${formatNumber(count)}`}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: 56,
        paddingLeft: inset,
        paddingRight: 4,
      }}
    >
      <Text style={{ ...typeScale.body, flex: 1 }}>{name}</Text>
      <Text style={{ ...typeScale.meta, minWidth: 48, textAlign: "right" }}>
        {formatNumber(count)}
      </Text>
      <View style={{ width: 48, alignItems: "center" }}>
        <Icon name="chevron-right" color={colors.secondary} />
      </View>
    </Press>
  );
}

/** Every destination can host a collection; its media kind travels in the route params. */
export function CollectionScreen({
  kind = "movie",
  model,
}: {
  kind?: TitleKind;
  model?: LibraryModel;
}) {
  const params = useLocalSearchParams<{ kind?: string }>();
  const media = params.kind === "series" ? "series" : params.kind === "movie" ? "movie" : kind;

  return <BrowseScreen kind={media} pushed {...(model ? { model } : {})} />;
}

export function BrowseScreen({
  kind,
  pushed = false,
  model: injected,
}: {
  kind: TitleKind;
  pushed?: boolean;
  model?: LibraryModel;
}) {
  const model = useLibraryModel(injected);
  useLocale();
  useStore(model.state);
  const { rail, inset } = useMargins();
  const insets = useSafeAreaInsets();
  const [sheet, setSheet] = useState(false);

  const params = useLocalSearchParams<{
    tab?: string;
    collection?: string;
    sort?: string;
    filters?: string;
  }>();

  const choices = routeChoices(params);
  const made = model.made(kind);
  const visible = model.tabs(kind);
  // Keep a selected empty tab in the route after a refresh; only offer tabs with content.
  const [resolvedTab, setResolvedTab] = useState<string>();
  const tab = params.tab ?? resolvedTab ?? visible[0] ?? "all";
  useEffect(() => {
    if (!pushed && !params.tab && visible.length && !resolvedTab) {
      setResolvedTab(tab);
      router.setParams({ tab });
    }
  }, [pushed, params.tab, visible.length, resolvedTab, tab]);
  const id = pushed ? collectionId(params.collection) : tab === "4k" ? "4k" : "all";
  const destination = destinationIn(useSegments());
  const collectionTab = pushed || tab === "all" || tab === "4k";
  // The other tabs list rows, not a collection to filter and count.
  const result = collectionTab ? browseCollection(made, id, choices) : null;

  const change = (next: BrowseChoices) =>
    router.setParams({ sort: next.sort ?? "", filters: JSON.stringify(next.filters) });

  const collection = (collection: string) =>
    router.push({
      pathname: `/${destination}/library/collection`,
      params: { kind, collection, sort: params.sort ?? "", filters: params.filters ?? "{}" },
    });

  const heading = pushed
    ? (made.name(id) ?? t("Collection"))
    : t(kind === "movie" ? "Movies" : "Series");

  const summary = result && {
    count: t(kind === "movie" ? "{shown} of {count} movies" : "{shown} of {count} series", {
      shown: result.titles.length,
      count: result.total,
    }),
    label: t("Sort & filter"),
    active: Boolean(choices.sort || Object.keys(choices.filters).length),
    onPress: () => setSheet(true),
  };

  const counted = result && result.total > 0 ? summary : null;

  const open = (title: Title, requested = false) => {
    const listed = model.title(title.kind, title.key) ?? title;
    const isReadable = (sourceId: string) => model.reader(sourceId) !== undefined;
    const hasReadable = listed.versions.some((version) => isReadable(version.subscriptionId));

    const chosen =
      requested && isReadable(title.subscriptionId)
        ? title
        : (readableFallbackVersion(listed, isReadable, savedVersions().get(title.key)) ??
          (requested && !hasReadable));

    openTitle(model, destination, title, chosen);
  };

  const body = !made.size("all") ? (
    <ListRecovery model={model} empty={t("Nothing here.")} />
  ) : result ? (
    result.titles.length ? (
      <PosterGrid
        titles={result.titles}
        onOpen={(title) => open(title, id === "4k" || Object.keys(choices.filters).length > 0)}
      />
    ) : result.total ? (
      <Recovery
        icon="filter-list"
        message={t("No titles match these filters.")}
        action={<OutlinedButton label={t("Reset")} onPress={() => change({ filters: {} })} />}
      />
    ) : (
      <Recovery message={t("Nothing here.")} />
    )
  ) : !visible.some((shown) => shown === tab) ? (
    <Recovery message={t("Nothing here.")} />
  ) : (
    <ScrollView contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}>
      {tab === "genres"
        ? made
            .genres()
            .map((genre) => (
              <CollectionLink
                key={genre.name}
                name={genre.name}
                count={genre.count}
                inset={inset}
                onPress={() => collection(`genre:${genre.name}`)}
              />
            ))
        : tab === "services"
          ? made
              .services()
              .map((service) => (
                <CollectionLink
                  key={service.id}
                  name={service.name}
                  count={service.count}
                  inset={inset}
                  onPress={() => collection(`service:${service.id}`)}
                />
              ))
          : collectionRows(made, tab === "new" ? "new" : "for-you", null).map((row, at) => (
              <View key={row.id} style={{ paddingTop: at ? 12 : 16 }}>
                <Press
                  label={`${row.name} · ${t("All")} · ${formatNumber(row.total)}`}
                  onPress={() => collection(row.id)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    minHeight: 48,
                    paddingLeft: inset,
                    paddingRight: 4,
                  }}
                >
                  <Text accessibilityRole="header" style={{ ...typeScale.section, flex: 1 }}>
                    {row.name}
                  </Text>
                  <View style={{ width: 48, alignItems: "center" }}>
                    <Icon name="chevron-right" color={colors.secondary} />
                  </View>
                </Press>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: rail ? 12 : 10, paddingHorizontal: inset }}
                >
                  {row.titles.map((title) => (
                    <Poster
                      key={title.key}
                      title={title}
                      width={rail ? 132 : 120}
                      onPress={() => open(title)}
                    />
                  ))}
                </ScrollView>
              </View>
            ))}
    </ScrollView>
  );

  return (
    <Screen title={heading} pushed={pushed}>
      {!pushed && visible.length ? (
        <TextTabs
          tabs={visible.map((value) => ({
            value,
            label: value === "4k" ? "4K" : t(tabs[value]),
          }))}
          selected={tab}
          onSelect={(value) => router.setParams({ tab: value })}
          inset={rail ? 12 : 4}
          trailing={rail && counted ? <CountSummary {...counted} /> : undefined}
        />
      ) : null}
      {counted && (pushed || !rail) ? <CountRow inset={inset} {...counted} /> : null}
      {body}
      <StaleStatus model={model} />
      {result && summary ? (
        <FilterSheet
          kind={kind}
          visible={sheet}
          count={summary.count}
          choices={choices}
          result={result}
          onChange={change}
          onClose={() => setSheet(false)}
        />
      ) : null}
    </Screen>
  );
}

/** A group of a sheet's radio rows under its heading, with a line above when `divided`. */
function SheetSection({
  heading,
  spaced = false,
  divided = false,
  children,
}: {
  heading: string;
  spaced?: boolean;
  divided?: boolean;
  children: ReactNode;
}) {
  return (
    <View
      accessibilityRole="radiogroup"
      style={{ paddingBottom: 8, borderTopWidth: divided ? 1 : 0, borderColor: sheetLine }}
    >
      <SheetHeading first={!spaced}>{heading}</SheetHeading>
      {children}
    </View>
  );
}

/** A sheet's fixed footer, padding the system's navigation bar under it. */
function SheetFooter({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 24,
        paddingTop: 12,
        paddingBottom: insets.bottom + 4,
        borderTopWidth: 1,
        borderColor: sheetLine,
        backgroundColor: colors.surface,
      }}
    >
      {children}
    </View>
  );
}

/** A sheet's rows under its title, scrolling clear of the system's navigation bar. */
function SheetScroll({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();

  return (
    <ScrollView
      style={{ flex: 1, borderTopWidth: 1, borderColor: sheetLine }}
      contentContainerStyle={{ paddingTop: 8, paddingBottom: insets.bottom + 8 }}
    >
      {children}
    </ScrollView>
  );
}

/** A sheet's title, and on its right the count it would show. */
function SheetTitle({ title, count }: { title: string; count?: string }) {
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "baseline",
        justifyContent: "space-between",
        columnGap: 12,
        paddingHorizontal: 24,
        paddingTop: 4,
        paddingBottom: 12,
      }}
    >
      <Text accessibilityRole="header" style={typeScale.title}>
        {title}
      </Text>
      {count ? <Text style={typeScale.meta}>{count}</Text> : null}
    </View>
  );
}

/**
 * Sort & filter: radio rows with their counts, Reset and "Show N" in a fixed footer. Beside the
 * rail it splits into Sort and Quality on the left, the languages on the right.
 */
function FilterSheet({
  kind,
  visible,
  count,
  choices,
  result,
  onChange,
  onClose,
}: {
  kind: TitleKind;
  visible: boolean;
  count: string;
  choices: BrowseChoices;
  result: BrowsedCollection;
  onChange(next: BrowseChoices): void;
  onClose(): void;
}) {
  const { rail: columns } = useMargins();
  const update = (filters: BrowseChoices["filters"]) => onChange({ ...choices, filters });

  const language = (value: string) =>
    TITLE_LANGUAGES.find((l) => l.code === value)?.name ??
    (value === "multi" ? t("Multiple languages") : t("Unknown"));

  const quality = (value: string) =>
    ({ "4k": "4K", "full-hd": "Full HD", hd: "HD", sd: "SD" })[value] ?? t("Unknown");

  const sort = (
    <SheetSection heading={t("Sort")}>
      {COLLECTION_SORTS.map((value) => (
        <RadioRow
          key={value}
          label={t(sorts[value])}
          selected={result.sort === value}
          onPress={() => onChange({ ...choices, sort: value })}
        />
      ))}
    </SheetSection>
  );

  const qualities = (
    <SheetSection heading={t("Quality")} spaced={columns} divided={!columns}>
      <RadioRow
        label={t("Any quality")}
        selected={!choices.filters.quality}
        onPress={() => {
          const { quality: _, ...rest } = choices.filters;
          update(rest);
        }}
      />
      {result.qualities.map(({ value, count }) => (
        <RadioRow
          key={value}
          label={quality(value)}
          count={count}
          selected={choices.filters.quality === value}
          onPress={() => update({ ...choices.filters, quality: value })}
        />
      ))}
    </SheetSection>
  );

  const languages = (
    <SheetSection heading={t("File language")} divided={!columns}>
      <Text style={{ ...typeScale.small, paddingHorizontal: 24, paddingBottom: 4 }}>
        {t("Quality and language are provider name hints, not verified tracks.")}
      </Text>
      <RadioRow
        label={t("Any file language")}
        selected={!choices.filters.language}
        onPress={() => {
          const { language: _, ...rest } = choices.filters;
          update(rest);
        }}
      />
      {result.languages.map(({ value, count }) => (
        <RadioRow
          key={value}
          label={language(value)}
          count={count}
          selected={choices.filters.language === value}
          onPress={() => update({ ...choices.filters, language: value })}
        />
      ))}
    </SheetSection>
  );

  const tracks = (
    <SheetSection heading={t("Known audio/subtitles")} spaced={columns} divided={!columns}>
      <RadioRow
        label={t("Any known track")}
        selected={!choices.filters.verified}
        onPress={() => {
          const { verified: _, ...rest } = choices.filters;
          update(rest);
        }}
      />
      {result.verified.map(({ value, count }) => (
        <RadioRow
          key={`${value.kind}:${value.language}`}
          label={t(value.kind === "audio" ? "Audio: {language}" : "Subtitles: {language}", {
            language: languageName(value.language) ?? t("Unknown"),
          })}
          count={count}
          selected={
            choices.filters.verified?.kind === value.kind &&
            choices.filters.verified.language === value.language
          }
          onPress={() => update({ ...choices.filters, verified: value })}
        />
      ))}
    </SheetSection>
  );

  return (
    <Sheet visible={visible} label={t("Sort & filter")} onClose={onClose}>
      <SheetTitle title={t("Sort & filter")} count={count} />
      <ScrollView style={{ flex: 1, borderTopWidth: 1, borderColor: sheetLine }}>
        {columns ? (
          <View style={{ flexDirection: "row" }}>
            <View style={{ width: 280, borderRightWidth: 1, borderColor: sheetLine }}>
              {sort}
              {qualities}
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              {languages}
              {tracks}
            </View>
          </View>
        ) : (
          <>
            {sort}
            {qualities}
            {languages}
            {tracks}
          </>
        )}
      </ScrollView>
      <SheetFooter>
        <TextButton label={t("Reset")} size={15} onPress={() => onChange({ filters: {} })} />
        <FilledButton
          label={t(kind === "movie" ? "Show {count} movies" : "Show {count} series", {
            count: result.titles.length,
          })}
          onPress={onClose}
        />
      </SheetFooter>
    </Sheet>
  );
}

/** The identity a Download intent carries, for a movie or one of a series' episodes. */
function mediaOf(title: Title, episode?: Episode, titleId = title.id): MediaIdentity {
  return {
    sourceId: title.subscriptionId,
    titleKey: title.key,
    titleId,
    version: chosenVersion(title, {}),
    ...(episode ? { kind: "episode", episodeId: episode.id } : { kind: "movie" }),
  };
}

const noDownloadSubscription = () => () => {};
const noDownloadSnapshot = () => undefined;

function useDownloadPresentation(media: MediaIdentity) {
  const adapter = useStore(libraryDownloads.state);
  useSyncExternalStore(
    adapter?.subscribe ?? noDownloadSubscription,
    adapter?.snapshot ?? noDownloadSnapshot,
  );

  return adapter?.read(media);
}

/** Rereads viewing actions after a committed change; refused writes retain their prior label. */
function useViewingPresentation(): ViewingPresentationAdapter | undefined {
  const adapter = useStore(libraryViewing.state);
  useSyncExternalStore(
    adapter?.subscribe ?? noDownloadSubscription,
    adapter?.snapshot ?? noDownloadSnapshot,
  );

  const browsing = useStore(preview);

  return browsing
    ? {
        subscribe: preview.subscribe,
        snapshot: () => 0,
        notice: () => null,
        play: () => {
          providerRequired("play");
        },
        watchlist: () => ({
          label: homeT("Add to Watchlist"),
          activate: () => {
            providerRequired("save");
          },
        }),
        episode: () => ({
          label: homeT("Mark watched"),
          activate: () => {
            providerRequired("save");
          },
        }),
        series: (_, details) => {
          const episode = details.seasons[0]?.episodes[0];

          return episode ? { episode, resumeAt: 0, resumed: false } : undefined;
        },
      }
    : adapter;
}

/** Paper A's primary series action follows this version's history, independent of the open season. */
function SeriesAction({
  title,
  titleId,
  details,
}: {
  title: Title;
  titleId: string;
  details: DetailState;
}) {
  const { play } = useStore(libraryIntents.state);
  const viewing = useViewingPresentation();

  const next =
    details.value?.kind === "series" && !details.providerFailed
      ? viewing?.series?.(title, details.value)
      : undefined;

  const container = next && details.containers.get(next.episode.id);

  if (!play || !next || !container) return null;
  const { episode, resumeAt } = next;

  return (
    <FilledButton
      label={`${t(next.resumed ? "Resume" : "Play")} S${formatNumber(episode.season)} E${formatNumber(episode.number)}`}
      icon="play-arrow"
      onPress={() => {
        const media = mediaOf(title, episode, titleId);
        viewing?.play(media, episode);
        play(
          {
            kind: "title",
            sourceId: episode.subscriptionId,
            media: "episode",
            id: episode.id,
            container,
            title: episode.title,
            resumeAt,
          },
          media,
        );
      }}
    />
  );
}

/** A movie's Play and Download, each only while its later owner handles it. */
function MovieActions({
  title,
  titleId,
  container,
}: {
  title: Title;
  titleId: string;
  container: string | undefined;
}) {
  const { play, download } = useStore(libraryIntents.state);

  const media = mediaOf(title, undefined, titleId);
  const viewing = useViewingPresentation();
  const saved = useDownloadPresentation(media);

  const playButton =
    play && container ? (
      <FilledButton
        label={t("Play")}
        icon="play-arrow"
        onPress={() => {
          viewing?.play(media);
          play(
            {
              kind: "title",
              sourceId: title.subscriptionId,
              media: "movie",
              id: title.id,
              container,
              title: title.title,
            },
            media,
          );
        }}
      />
    ) : null;

  // Paper A's Explore details: Play across the width over labelled Download and Cast, each of
  // which offers Add provider through its owner's admission before any native work.
  if (isExample(title.subscriptionId))
    return (
      <View style={{ gap: 8, paddingTop: 12 }}>
        {playButton ? <View style={{ flexDirection: "row" }}>{playButton}</View> : null}
        <View style={{ flexDirection: "row", gap: 8 }}>
          {download ? (
            <View style={{ flex: 1 }}>
              <OutlinedButton
                label={t("Download")}
                icon="download"
                onPress={() => download({ action: "download", media })}
              />
            </View>
          ) : null}
          <View style={{ flex: 1 }}>
            <OutlinedButton
              label={previewCopy("Cast")}
              icon="cast"
              onPress={() => providerRequired("cast", title.subscriptionId)}
            />
          </View>
        </View>
      </View>
    );

  if (!play && !download && !saved) return null;

  return (
    <View style={{ flexDirection: "row", gap: 8, paddingTop: 12 }}>
      {playButton}
      {saved ? (
        <View style={{ gap: 4 }}>
          <OutlinedButton
            label={saved.label}
            icon={saved.icon === "done" ? "play-arrow" : "download"}
            onPress={saved.activate}
          />
          <Text style={{ color: colors.secondary }}>{saved.text}</Text>
        </View>
      ) : download ? (
        <OutlinedButton
          label={t("Download")}
          icon="download"
          iconOnly
          onPress={() => download({ action: "download", media })}
        />
      ) : null}
    </View>
  );
}

/**
 * An episode's row: its still, number and name, length, and the actions its owners handle. One
 * TalkBack stop whose actions are Play, Mark watched and Download, each only while its owner
 * handles it; holding the row opens a sheet with Mark watched and Download.
 */
function EpisodeRow({
  title,
  titleId,
  episode,
  container,
  wide,
}: {
  title: Title;
  titleId: string;
  episode: Episode;
  container: string | undefined;
  wide: boolean;
}) {
  const { play, download } = useStore(libraryIntents.state);
  const media = () => mediaOf(title, episode, titleId);
  const saved = useDownloadPresentation(media());
  const viewing = useViewingPresentation();
  const candidate = viewing?.episode(title, episode);
  const mark = candidate?.available === false ? undefined : candidate;
  const insets = useSafeAreaInsets();
  const [held, setHeld] = useState(false);
  const name = `${formatNumber(episode.number)}. ${episode.title}`;

  const playing =
    play && container
      ? () => {
          viewing?.play(media(), episode);
          play(
            {
              kind: "title",
              sourceId: episode.subscriptionId,
              media: "episode",
              id: episode.id,
              container,
              title: episode.title,
            },
            media(),
          );
        }
      : undefined;

  const downloading = saved
    ? { label: saved.label, run: saved.activate }
    : download
      ? { label: t("Download"), run: () => download({ action: "download", media: media() }) }
      : undefined;

  const actions = [
    ...(playing ? [{ name: "play", label: t("Play"), run: playing }] : []),
    ...(mark ? [{ name: "mark", label: mark.label, run: mark.activate }] : []),
    ...(downloading ? [{ name: "download", ...downloading }] : []),
  ];

  const sheet = [
    mark ? actions.find((a) => a.name === "mark")! : null,
    downloading ? actions.at(-1)! : null,
  ].filter((action) => action !== null);

  return (
    <Pressable
      accessible
      accessibilityLabel={[
        name,
        episode.duration ? runtime(episode.duration) : null,
        mark?.detail,
        saved?.text,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityActions={actions.map(({ name, label }) => ({ name, label }))}
      onAccessibilityAction={({ nativeEvent }) =>
        actions.find((action) => action.name === nativeEvent.actionName)?.run()
      }
      onLongPress={sheet.length ? () => setHeld(true) : undefined}
      android_ripple={sheet.length ? { color: colors.ripple } : undefined}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: wide ? 16 : 12,
        minHeight: wide ? 112 : 88,
        paddingVertical: 8,
        paddingLeft: wide ? 24 : 16,
        paddingRight: wide ? 12 : 4,
      }}
    >
      <Artwork url={episode.stillUrl} width={wide ? 160 : 112} height={wide ? 90 : 63} radius={8} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={typeScale.row}>{name}</Text>
        {episode.duration || mark?.detail ? (
          <Text style={typeScale.small}>
            {[episode.duration ? runtime(episode.duration) : null, mark?.detail]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        ) : null}
        {saved ? <Text style={typeScale.small}>{saved.text}</Text> : null}
        {wide && episode.plot ? (
          <Text numberOfLines={2} style={typeScale.small}>
            {episode.plot}
          </Text>
        ) : null}
      </View>
      {playing ? (
        <IconButton
          icon="play-arrow"
          label={t("Play")}
          color={colors.secondary}
          onPress={playing}
        />
      ) : null}
      {saved ? (
        <Press
          label={`${saved.label}, S${episode.season} E${episode.number}, ${episode.title}`}
          onPress={saved.activate}
          style={{
            minWidth: 48,
            paddingHorizontal: 8,
            height: 48,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {saved.icon === "stop" || saved.icon === "empty" ? (
            <View
              style={{
                width: 26,
                height: 26,
                borderRadius: 13,
                borderWidth: 2,
                borderColor: colors.secondary,
                borderTopColor: saved.progress > 0 ? colors.text : colors.secondary,
                borderRightColor: saved.progress >= 0.25 ? colors.text : colors.secondary,
                borderBottomColor: saved.progress >= 0.5 ? colors.text : colors.secondary,
                borderLeftColor: saved.progress >= 0.75 ? colors.text : colors.secondary,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {saved.icon === "stop" ? <Icon name="stop" size={16} /> : null}
            </View>
          ) : saved.icon === "done" ? (
            <Text style={{ color: colors.text }}>{saved.label}</Text>
          ) : (
            <Icon name="refresh" />
          )}
        </Press>
      ) : download ? (
        <IconButton
          icon="radio-button-unchecked"
          label={t("Download")}
          color={colors.secondary}
          onPress={() => download({ action: "download", media: media() })}
        />
      ) : null}
      <Sheet visible={held} label={name} fit onClose={() => setHeld(false)}>
        <View style={{ paddingBottom: 24 + insets.bottom }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 16,
              paddingBottom: 12,
              paddingHorizontal: 24,
              borderBottomWidth: 1,
              borderColor: sheetLine,
            }}
          >
            <Artwork url={episode.stillUrl} width={80} height={45} radius={6} />
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text
                accessibilityRole="header"
                style={{ ...typeScale.body, fontWeight: "700", lineHeight: 20 }}
              >
                {name}
              </Text>
              <Text style={typeScale.meta}>
                {[title.title, `S${episode.season} E${episode.number}`, mark?.detail]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
          </View>
          <View style={{ paddingTop: 8 }}>
            {sheet.map((action) => (
              <Press
                key={action.name}
                label={action.label}
                onPress={() => {
                  setHeld(false);
                  action.run();
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 16,
                  minHeight: 56,
                  paddingHorizontal: 24,
                }}
              >
                <Icon name={action.name === "mark" ? "done" : "download"} />
                <Text style={{ ...typeScale.body, flex: 1, lineHeight: 20 }}>{action.label}</Text>
              </Press>
            ))}
          </View>
        </View>
      </Sheet>
    </Pressable>
  );
}

/**
 * The viewing line Details docks above the navigation bar: a kept episode mark with Undo, or a
 * refused mark or Watchlist change with Try again. It goes when Details closes.
 */
function ViewingLine() {
  const notice = useViewingPresentation()?.notice() ?? null;
  useEffect(() => () => libraryViewing.state.get()?.notice()?.dismiss(), []);

  if (!notice) return null;

  return (
    <View
      accessibilityLiveRegion="polite"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 56,
        paddingVertical: 4,
        paddingLeft: 16,
        paddingRight: 4,
        borderTopWidth: 1,
        borderColor: colors.hairline,
        backgroundColor: colors.background,
      }}
    >
      <Icon
        name={notice.failed ? "error-outline" : "done"}
        size={20}
        color={notice.failed ? colors.failure : colors.secondary}
      />
      <Text style={{ ...typeScale.meta, color: colors.text, flex: 1 }}>{notice.message}</Text>
      <TextButton label={notice.action} onPress={notice.run} />
    </View>
  );
}

/** A details line that something failed, with Try again in its trailing lane. */
function DetailNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <View
      accessibilityLiveRegion="polite"
      style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingTop: 8, minHeight: 48 }}
    >
      <Text style={{ ...typeScale.small, flex: 1 }}>{message}</Text>
      {onRetry ? <TextButton label={t("Try again")} onPress={onRetry} /> : null}
    </View>
  );
}

export function DetailsScreen({ model: injected }: { model?: LibraryModel }) {
  const model = useLibraryModel(injected);
  const viewing = useViewingPresentation();
  const list = useStore(model.state);
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();

  const params = useLocalSearchParams<{
    kind?: string;
    title?: string;
    requested?: string;
    version?: string;
    season?: string;
  }>();

  const kind = params.kind === "series" || params.kind === "movie" ? params.kind : undefined;
  const title = kind ? model.title(kind, params.title ?? "") : undefined;
  const versions = savedVersions();
  const versionState = useStore(versions.state);
  const example = title ? isExample(title.subscriptionId) : false;
  const [menu, setMenu] = useState(false);

  const [failedSave, setFailedSave] = useState<{
    readonly titleKey: string;
    readonly next: string | null;
    readonly revision: number;
  } | null>(null);

  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<{ key: string; state: DetailState } | null>(null);
  const manual = params.version === "automatic" ? null : params.version;
  const remembered = title && !example ? versions.get(title.key) : undefined;
  const versionRevision = title ? (versionState.revisions[title.key] ?? 0) : 0;

  const failedSaveValid =
    !example &&
    title !== undefined &&
    failedSave !== null &&
    failedSave.titleKey === title.key &&
    failedSave.revision === versionRevision &&
    (failedSave.next === null || title.versions.some((v) => ownedKey(v) === failedSave.next));

  useEffect(() => {
    if (title && !example) versions.read();
  }, [versions, title?.key, example]);

  // While the lists load, a title they still have can be missing until they are worked out again.
  const settled = title !== undefined || !list.loading;

  useEffect(() => {
    if (failedSave && !failedSaveValid && settled) setFailedSave(null);
  }, [failedSave, failedSaveValid, settled]);

  const version = title
    ? chosenVersion(title, {
        manual,
        requested: params.requested,
        remembered,
      })
    : undefined;

  const key = `${title?.key}:${version ? ownedKey(version) : ""}`;
  const locale = useLocale();
  const reader = version ? model.reader(version.subscriptionId) : undefined;
  useEffect(() => {
    let current = true;

    if (title && version)
      void model
        .details({ ...title, ...version }, (state) => {
          if (current) setAnswer({ key, state });
        })
        .then((state) => {
          if (current) setAnswer({ key, state });
        });

    return () => {
      current = false;
    };
  }, [model, key, reader, attempt, locale]);
  const details = answer?.key === key ? answer.state : null;
  const shown = title && version ? { ...title, ...version } : undefined;
  const value = details?.value;
  const seasons = value?.kind === "series" ? value.seasons : [];
  const selectedSeason = seasons.find((s) => String(s.number) === params.season) ?? seasons[0];
  const beside = kind === "series" && width >= BESIDE;

  const groups = title
    ? versionOptions(
        title.versions,
        title.originalLanguage,
        title.versions.map((v) => v.subscriptionId),
      )
    : [];

  const savePick = (titleKey: string, next: string | null) => {
    const result = versions.set(titleKey, next);

    setFailedSave(
      result.kind === "written"
        ? null
        : { titleKey, next, revision: versions.state.get().revisions[titleKey] ?? 0 },
    );
  };

  const retrySave = () => {
    if (!failedSave || !failedSaveValid) {
      setFailedSave(null);

      return;
    }

    savePick(failedSave.titleKey, failedSave.next);
  };

  const pick = (next: string | null) => {
    // Accepting a version, even the one shown, ends what a bulk download's sheet reviewed.
    stopSeriesDownloads("version");

    if (!title) return;

    if (example) setFailedSave(null);
    else savePick(title.key, next);

    router.setParams({ version: next ?? "automatic" });
    setMenu(false);
  };

  if (!title)
    return (
      <Screen title={t("Title")} pushed>
        <Recovery
          message={t(
            !kind
              ? "This title isn't available"
              : list.loading
                ? "Loading…"
                : "The provider no longer lists this title.",
          )}
        />
      </Screen>
    );

  const automatic =
    manual === null ||
    ![manual, params.requested, remembered].some((key) =>
      title.versions.some((v) => ownedKey(v) === key),
    );

  const versionLabel = automatic
    ? t("Automatic")
    : (groups.find((g) => g.versions.some((v) => ownedKey(v) === ownedKey(version!)))?.label ??
      t("Version"));

  const multiSource = new Set(title.versions.map((v) => v.subscriptionId)).size > 1;

  const group =
    version && groups.find((g) => g.versions.some((v) => ownedKey(v) === ownedKey(version)));

  const seasonLabel = (number: number) =>
    number === 0 ? t("Specials") : t("Season {number}", { number });

  // Downloads' bulk rows for the shown version, once its details name every episode's file.
  const bulkProps: SeriesDownloadProps | null =
    value?.kind === "series" && version && details
      ? {
          details: value,
          version,
          containers: details.containers,
          seasonLabel,
          versionLabel: group ? [group.quality, group.label].filter(Boolean).join(" · ") : "",
          sourceLabel: model.sourceLabel(version.subscriptionId) ?? "",
          reader: () => model.reader(version.subscriptionId),
        }
      : null;

  const numberedSeasons = seasons.filter((s) => s.number > 0).length;

  const facts = [
    title.year ? formatNumber(title.year) : null,
    kind === "movie" && value?.duration ? runtime(value.duration) : null,
    numberedSeasons ? t("{count} seasons", { count: numberedSeasons }) : null,
    (value?.genres.length ? value.genres : title.genres).join(", ") || null,
    title.rating !== null ? formatDecimal(title.rating, 1) : null,
  ].filter(Boolean);

  const backdrop = value?.backdropUrl ?? title.backdropUrl;

  const header = (
    <>
      {backdrop ? <Artwork url={backdrop} height={beside ? 220 : 190} radius={12} /> : null}
      {isExample(title.subscriptionId) ? (
        // Paper A's Explore details: EXAMPLE leads the facts, and TalkBack reads it first.
        <View
          accessible
          accessibilityLabel={[previewCopy("Example"), ...facts].join(", ")}
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "baseline",
            columnGap: 12,
            paddingTop: backdrop ? 16 : 4,
          }}
        >
          <Text
            style={{
              color: colors.text,
              fontSize: 12,
              lineHeight: 16,
              fontWeight: "700",
              letterSpacing: 0.48,
              textTransform: "uppercase",
            }}
          >
            {previewCopy("Example")}
          </Text>
          {facts.length ? <Text style={typeScale.meta}>{facts.join(" · ")}</Text> : null}
        </View>
      ) : facts.length ? (
        <Text style={{ ...typeScale.meta, paddingTop: backdrop ? 12 : 4 }}>
          {facts.join(" · ")}
        </Text>
      ) : null}
      <Press
        label={`${t("Version")}: ${versionLabel}`}
        onPress={() => setMenu(true)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 16,
          minHeight: 56,
          marginTop: 8,
          borderTopWidth: 1,
          borderBottomWidth: 1,
          borderColor: colors.hairline,
        }}
      >
        <Icon name="layers" color={colors.secondary} />
        <View style={{ flex: 1, minWidth: 0, paddingVertical: 6 }}>
          <Text style={{ ...typeScale.small, fontSize: 12, lineHeight: 16 }}>{t("Version")}</Text>
          <Text style={typeScale.row}>{versionLabel}</Text>
        </View>
        <Icon name="arrow-drop-down" />
      </Press>
      {shown && kind === "movie" ? (
        <MovieActions
          title={shown}
          titleId={title.id}
          container={shown.container?.trim() || details?.containers.get(shown.id)}
        />
      ) : null}
      {shown && kind === "series" && details ? (
        <SeriesAction title={shown} titleId={title.id} details={details} />
      ) : null}
      {shown && viewing && viewing.watchlist(shown).available !== false ? (
        <OutlinedButton
          label={viewing.watchlist(shown).label}
          onPress={viewing.watchlist(shown).activate}
        />
      ) : null}
      {failedSaveValid ? (
        <DetailNotice message={t("Couldn't save version.")} onRetry={retrySave} />
      ) : !example && versionState.kind === "failed" ? (
        <DetailNotice
          message={t("Couldn't read saved versions.")}
          onRetry={() => versions.read()}
        />
      ) : null}
      {!details ? <DetailNotice message={t("Loading…")} /> : null}
      {details?.providerFailed ? (
        <DetailNotice
          message={t("Couldn't load details.")}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      ) : null}
      {details?.metadataFailed ? (
        <DetailNotice
          message={t("TMDB isn't answering.")}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      ) : null}
      {value?.plot ? (
        <Text style={{ ...typeScale.meta, color: colors.text, lineHeight: 21, paddingTop: 16 }}>
          {value.plot}
        </Text>
      ) : null}
      {value?.directors.length ? (
        <Text style={{ ...typeScale.meta, lineHeight: 20, paddingTop: 12 }}>
          {t("Directed by {names}", { names: formatList(value.directors) })}
        </Text>
      ) : null}
      {value?.cast.length ? (
        <Text
          style={{ ...typeScale.meta, lineHeight: 20, paddingTop: value.directors.length ? 0 : 12 }}
        >
          {t("With {names}", { names: formatList(value.cast.map((p) => p.name)) })}
        </Text>
      ) : null}
      {beside && bulkProps ? <SeriesDownloadRow key={key} {...bulkProps} inline /> : null}
    </>
  );

  const episodes = seasons.length ? (
    <>
      <TextTabs
        tabs={seasons.map((s) => ({
          value: String(s.number),
          label: seasonLabel(s.number),
        }))}
        selected={selectedSeason ? String(selectedSeason.number) : undefined}
        onSelect={(season) => router.setParams({ season })}
        inset={beside ? 12 : 4}
      />
      {bulkProps && selectedSeason ? (
        <SeriesDownloadRow key={key} {...bulkProps} season={selectedSeason.number} />
      ) : null}
      {shown
        ? selectedSeason?.episodes.map((episode) => (
            <EpisodeRow
              key={`${episode.subscriptionId}:${episode.id}`}
              title={shown}
              titleId={title.id}
              episode={episode}
              container={details?.containers.get(episode.id)}
              wide={beside}
            />
          ))
        : null}
      {!beside && bulkProps ? <SeriesDownloadRow key={key} {...bulkProps} /> : null}
    </>
  ) : null;

  return (
    <SeriesDownloadScope key={key}>
      <Screen title={title.title} pushed>
        {beside ? (
          <View style={{ flex: 1, flexDirection: "row" }}>
            <ScrollView
              style={{ width: 440, flexGrow: 0 }}
              contentContainerStyle={{
                paddingHorizontal: 24,
                paddingTop: 4,
                paddingBottom: insets.bottom + 16,
              }}
            >
              {header}
            </ScrollView>
            <ScrollView
              style={{ flex: 1, borderLeftWidth: 1, borderColor: colors.hairline }}
              contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
            >
              {episodes}
            </ScrollView>
          </View>
        ) : (
          <ScrollView contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}>
            <View
              style={{
                width: "100%",
                maxWidth: 640,
                paddingHorizontal: width >= 600 ? 24 : 16,
                paddingTop: 4,
              }}
            >
              {header}
            </View>
            {episodes ? <View style={{ paddingTop: 12 }}>{episodes}</View> : null}
          </ScrollView>
        )}
        <ViewingLine />
        <SeriesDialogs />
        <Sheet visible={menu} label={t("Version")} onClose={() => setMenu(false)}>
          <SheetTitle title={t("Version")} />
          <SheetScroll>
            <View accessibilityRole="radiogroup">
              <RadioRow
                label={t("Automatic")}
                height={56}
                selected={automatic}
                onPress={() => pick(null)}
              />
              {groups.flatMap((group) =>
                group.versions.map((v, at) => (
                  <RadioRow
                    key={ownedKey(v)}
                    label={[
                      group.quality,
                      group.label,
                      group.versions.length > 1 ? formatNumber(at + 1) : "",
                      multiSource ? model.sourceLabel(v.subscriptionId) : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    height={56}
                    selected={!automatic && ownedKey(v) === ownedKey(version!)}
                    onPress={() => pick(ownedKey(v))}
                  />
                )),
              )}
            </View>
          </SheetScroll>
        </Sheet>
      </Screen>
    </SeriesDownloadScope>
  );
}

/** A Search result: a small poster, the name, and what it is with its year. */
function ResultRow({
  title,
  inset,
  onPress,
}: {
  title: Title;
  inset: number;
  onPress: () => void;
}) {
  const what = t(title.kind === "movie" ? "Movie" : "Series");

  return (
    <Press
      label={title.title}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 16,
        minHeight: 72,
        paddingVertical: 6,
        paddingHorizontal: inset,
      }}
    >
      <Artwork url={title.posterUrl} width={40} height={60} radius={4} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={2} style={typeScale.row}>
          {title.title}
        </Text>
        <Text style={typeScale.small}>
          {title.year ? `${what} · ${formatNumber(title.year)}` : what}
        </Text>
      </View>
    </Press>
  );
}

/** How many pages of 20 the route asks for. */
function pagesOf(param: string | undefined) {
  const parsed = Number(param);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1;
}

interface Found {
  readonly query: string;
  readonly results: readonly {
    readonly kind: TitleKind;
    readonly pages: number;
    readonly titles: readonly Title[];
    readonly total: number;
  }[];
}

/**
 * What the last finished search found, worked out in tasks so typing never waits for it: newer
 * text, pages or lists stop a search under way, and what it would replace shows until then. Null
 * without text, or before the first search of the lists there are. Without text, the names every
 * search reads are prepared.
 */
function useFound(
  model: LibraryModel,
  listed: boolean,
  query: string,
  { movie, series }: Readonly<Record<TitleKind, number>>,
): Found | null {
  const { revision } = useStore(model.state);
  const [found, setFound] = useState<Found | null>(null);
  useEffect(() => {
    let wanted = true;

    // Both kinds in one piece of work, which waits for its turn once.
    function* search(): Steps<Found> {
      const results: Found["results"][number][] = [];

      for (const [kind, pages] of [
        ["movie", movie],
        ["series", series],
      ] as const)
        results.push({ kind, pages, ...(yield* model.searchSteps(kind, query, pages)) });

      return { query, results };
    }

    if (listed && query)
      void inTasks(search(), () => wanted).then((next) => {
        if (next && wanted) setFound(next);
      });
    else {
      setFound(null);

      if (listed) void inTasks(model.searchNamesSteps(), () => wanted);
    }

    return () => {
      wanted = false;
    };
  }, [model, revision, listed, query, movie, series]);

  return query ? found : null;
}

export function SearchScreen({ model: injected }: { model?: LibraryModel }) {
  const model = useLibraryModel(injected);
  useLocale();
  useStore(model.state);
  const { inset } = useMargins();
  const insets = useSafeAreaInsets();

  const params = useLocalSearchParams<{
    query?: string;
    moviesPage?: string;
    seriesPage?: string;
  }>();

  const destination = destinationIn(useSegments());

  const query = params.query?.trim() ?? "";
  const listed = hasTitles(model);
  const setQuery = (query: string) => router.setParams({ query, moviesPage: "1", seriesPage: "1" });

  const found = useFound(model, listed, query, {
    movie: pagesOf(params.moviesPage),
    series: pagesOf(params.seriesPage),
  });

  const results = found?.results.filter(({ total }) => total > 0) ?? [];

  return (
    <Screen title={t("Search")} pushed>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: 56,
          paddingLeft: inset,
          paddingRight: 4,
          borderBottomWidth: 1,
          borderColor: colors.hairline,
        }}
      >
        <TextInput
          accessibilityLabel={t("Search")}
          placeholder={t("Search")}
          placeholderTextColor={colors.secondary}
          selectionColor={colors.text}
          cursorColor={colors.text}
          autoFocus
          autoCorrect={false}
          returnKeyType="search"
          style={{ ...typeScale.body, fontSize: 18, lineHeight: 24, flex: 1, minHeight: 48 }}
          value={params.query ?? ""}
          onChangeText={setQuery}
        />
        {params.query ? (
          <IconButton
            icon="close"
            label={t("Clear")}
            color={colors.secondary}
            onPress={() => setQuery("")}
          />
        ) : null}
      </View>
      {!listed ? (
        <ListRecovery model={model} empty={t("Nothing here.")} />
      ) : query && !results.length ? (
        <Recovery message={t(found?.query === query ? "Nothing here." : "Loading…")} />
      ) : (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
        >
          {results.map(({ kind, pages, titles, total }, at) => {
            const more = t(
              kind === "movie" ? "Show {count} more movies" : "Show {count} more series",
              { count: Math.min(20, total - titles.length) },
            );

            return (
              <View key={kind}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "baseline",
                    justifyContent: "space-between",
                    gap: 12,
                    paddingTop: at ? 20 : 12,
                    paddingBottom: 8,
                    paddingHorizontal: inset,
                  }}
                >
                  <Text accessibilityRole="header" style={typeScale.section}>
                    {t(kind === "movie" ? "Movies" : "Series")}
                  </Text>
                  <Text style={typeScale.meta}>
                    {t("{shown} of {count}", { shown: titles.length, count: total })}
                  </Text>
                </View>
                {titles.map((title) => (
                  <ResultRow
                    key={title.key}
                    title={title}
                    inset={inset}
                    onPress={() => openTitle(model, destination, title)}
                  />
                ))}
                {total > titles.length ? (
                  <Press
                    label={more}
                    onPress={() => {
                      // The next page of what shows, not of a query still being searched.
                      if (found?.query === query)
                        router.setParams({
                          [kind === "movie" ? "moviesPage" : "seriesPage"]: String(pages + 1),
                        });
                    }}
                    style={{
                      justifyContent: "center",
                      minHeight: 56,
                      paddingHorizontal: inset,
                      borderBottomWidth: 1,
                      borderColor: colors.hairline,
                    }}
                  >
                    <Text style={{ ...typeScale.label, fontSize: 15 }}>{more}</Text>
                  </Press>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
      )}
      <StaleStatus model={model} />
    </Screen>
  );
}
