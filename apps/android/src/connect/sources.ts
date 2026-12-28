import { type } from "arktype";
import type { Json } from "@mrstreamer/contracts/json";
import type { Decode, FileRead } from "@mrstreamer/contracts/persisted-file";
import { appError, AppFailure, type AppError } from "@mrstreamer/contracts/errors";
import type { LoginInput } from "@mrstreamer/contracts/ipc";
import type { PlaylistCatalogue, PlaylistStream } from "@mrstreamer/core/playlist/catalogue";
import type { LiveCatalogue, Provider } from "@mrstreamer/core/provider";
import { sha256Hex } from "@mrstreamer/core/sha256";
import {
  httpsUnavailable,
  parseLogin,
  xtreamProvider,
  type ParsedLogin,
} from "@mrstreamer/core/xtream";
import { signIns } from "@mrstreamer/mobile/accounts/sign-ins";
import type { Part } from "../guide/guide.ts";
import { listedSteps, partSteps, type Listed } from "../guide/part.ts";
import type { Authority, Credentials } from "../platform/credentials.ts";
import { store, type Store } from "../platform/store.ts";
import { inTasks } from "../platform/tasks.ts";
import { describeRegistryFailure } from "./copy.ts";
import { playlistReader } from "./playlist.ts";
import type { Piece, SavedChannels } from "./saved-channels.ts";

// The viewer's saved sources (Xtream logins and M3U links) and the channels each lists, all shown
// together. A source's authority lives only in the protected credentials; the registry file holds
// its id, kind and host, so nothing written to app storage, state or a failure carries a login.
//
// Only an authoritative read (the committed registry, or a genuinely absent file on first launch)
// erases orphaned authorities; an unreadable, malformed, newer or uncommitted temporary file keeps
// bytes and credentials untouched and stays retryable. A refused erase keeps its source listed, so
// nothing claims a deletion that didn't happen. An answer for a login replaced, removed or read
// again since is dropped (@mrstreamer/mobile/accounts/sign-ins).

/** What a source answers for: checking its login and listing its channels. */
export interface CatalogueReader {
  authenticate(signal?: AbortSignal): Promise<void | Awaited<ReturnType<Provider["authenticate"]>>>;
  liveCatalogue(signal?: AbortSignal): Promise<LiveCatalogue>;
  /**
   * A playlist link's channels with their addresses, which can hold a login. With `check`, an answer
   * `authenticate` would refuse fails as it does there.
   */
  playlist?(signal?: AbortSignal, check?: boolean): Promise<PlaylistCatalogue>;
}

/** Where the channels of a playlist stream from, as its rows show them: in memory only. */
export interface LoadedPlaylist {
  readonly link: string;
  /** By channel id. The player empties it once the playlist turns out to have moved on. */
  streams: ReadonlyMap<string, PlaylistStream>;
}

/** A signed-in Xtream source's movie and series reads; M3U playlists have none. */
export type OnDemandReader = Pick<Provider, "onDemandCatalogue" | "movieDetails" | "seriesDetails">;

/** A channel as the catalogue shows it, named as the desktop app names it. */
export interface ChannelRow {
  /** Unique across sources: the source's id, then the channel's. */
  readonly key: string;
  readonly sourceId: string;
  readonly title: string;
  readonly number: number | null;
  /** The name of its first category, as the provider wrote it. */
  readonly category: string | null;
}

export type Channels =
  | { readonly kind: "loading"; readonly channels?: readonly ChannelRow[] }
  | { readonly kind: "ready"; readonly rows: readonly ChannelRow[] }
  | {
      readonly kind: "failed";
      readonly error: AppError;
      readonly channels?: readonly ChannelRow[];
    };

/** The rows a source shows: its last list, while it is read again or after that failed too. */
export const shownRows = (channels: Channels) =>
  channels.kind === "ready" ? channels.rows : channels.channels;

export interface SavedSource {
  readonly id: string;
  readonly kind: Authority["kind"];
  /** The provider's host, as screens name it: "tv.example.net", with a port that isn't the default. */
  readonly label: string;
}

export interface ConnectedSource extends SavedSource {
  readonly channels: Channels;
}

export type RegistryFailure = "unreadable" | "newer";

export type Sources =
  | { readonly kind: "restoring" }
  | { readonly kind: "failed"; readonly reason: RegistryFailure }
  | { readonly kind: "ready"; readonly sources: readonly ConnectedSource[] };

export type Connected =
  | { readonly kind: "connected"; readonly id: string }
  /** The signal aborted before anything was saved, while the provider checked or after. */
  | { readonly kind: "cancelled" }
  /**
   * The provider refused, or couldn't be reached. `http` is the same login over plain http,
   * offered only when the viewer typed no scheme and https itself was the problem.
   */
  | { readonly kind: "failed"; readonly error: AppError; readonly http: LoginInput | null };

export interface SourcesPlatform {
  readonly credentials: Credentials;
  readonly readJson: <A, E>(
    name: string,
    decode: Decode<A, E>,
    unreadable: (cause: unknown) => E,
  ) => FileRead<A, E>;
  readonly writeJson: (name: string, value: Json) => void;
  readonly saved: SavedChannels;
  readonly fetch: typeof fetch;
  readonly userAgent: string;
}

const REGISTRY = "sources.json";
const REGISTRY_VERSION = 1;

const Version = type({ version: "number.integer" });

const Registry = type({
  version: "1",
  sources: type({ id: "string", kind: "'xtream' | 'm3u'", label: "string" }).array(),
});

type RegistryFile = typeof Registry.infer;

/** Validates parsed registry JSON, keeping newer-version files distinct from malformed ones. */
export const decodeRegistry: Decode<RegistryFile, RegistryFailure> = (raw) => {
  const version = Version(raw);

  if (!(version instanceof type.errors) && version.version > REGISTRY_VERSION)
    return { kind: "newer", error: "newer" };

  const parsed = Registry(raw);

  if (parsed instanceof type.errors) return { kind: "unreadable", error: "unreadable" };

  return { kind: "read", value: parsed };
};

const registryError = (reason: RegistryFailure): AppError => ({
  kind: "unexpected",
  detail: describeRegistryFailure(reason),
});

/** "tv.example.net:8080" from "http://tv.example.net:8080/path": the port only when it isn't the default. */
const hostOf = (address: string) => URL.parse(address)?.host ?? address;

/** A source's id, the same for the same account however often it is connected. */
function idOf(authority: Authority): string {
  const identity =
    authority.kind === "xtream" ? `${authority.server}\n${authority.username}` : authority.link;

  return `${authority.kind}:${sha256Hex(identity).slice(0, 16)}`;
}

function savedOf(authority: Authority): SavedSource {
  return {
    id: idOf(authority),
    kind: authority.kind,
    label: hostOf(authority.kind === "xtream" ? authority.server : authority.link),
  };
}

/**
 * Channels to show. Adults' are left out until a setting can show them: those the provider marks,
 * and those in a category named for adults, as the iOS app reads them (apps/ios/src/library.ts).
 */
function rowsOf(sourceId: string, categories: Listed["categories"]) {
  const names = new Map(categories.map((category) => [category.id, category.name]));

  return ({ streams, adult }: Piece): ChannelRow[] =>
    streams
      .filter((stream) => !adult.has(stream.id))
      .map((stream) => ({
        key: `${sourceId}:${stream.id}`,
        sourceId,
        title: stream.title,
        number: stream.number,
        category: names.get(stream.categoryIds[0] ?? "") ?? null,
      }));
}

export interface SourcesOwner {
  readonly state: Store<Sources>;
  /** On-demand reads bound to the current sign-in; obsolete answers reject without publishing. */
  onDemand(id: string): OnDemandReader | null;
  /** Reads the saved sources and signs each in again. Call at launch, or again to retry a failure. */
  restore(): Promise<void>;
  /** Checks and saves `input`, then lists its channels. `replaceId` re-enters a listed source. */
  connect(input: LoginInput, signal?: AbortSignal, replaceId?: string): Promise<Connected>;
  /** Checks a source's login and lists its channels again. */
  retry(id: string): void;
  /** Erases the source's authority, then stops its reads and forgets it. Throws when refused. */
  remove(id: string): Promise<void>;
}

/** What the player asks of the sources, and no screen does. */
export interface PlaylistSources {
  /** The playlist `id`'s rows show, if it still has the sign-in that listed them. */
  playlist(id: string): LoadedPlaylist | null;
  /** Whether source `id`'s list, as its provider last gave it, has `channelId` for adults. */
  adult(id: string, channelId: string): boolean;
}

/** What the guide asks of the sources, and no other screen does. */
export interface GuideSources {
  /**
   * How many days of catch-up the provider keeps of `channelId`, or null for none. Undefined while
   * that is unknown: until the provider's own list is in, as a saved one doesn't say.
   */
  catchupDays(id: string, channelId: string): number | null | undefined;
  /**
   * The guide's channels of the rows `channels` shows, worked out once no source's list is on its
   * way any more, or from the first time anything asks here, and those of a saved list only then:
   * null when others took their place first, undefined while none show or when it failed.
   */
  part(channels: Channels): Promise<Part | null> | undefined;
  /**
   * How often the viewer has asked for `id` since launch, by signing in or loading its channels
   * again. `state` alone doesn't say: a launch's own load goes through the same steps.
   */
  asked(id: string): number;
}

export function sourcesOwner(
  platform: SourcesPlatform,
): SourcesOwner & PlaylistSources & GuideSources {
  const state = store<Sources>({ kind: "restoring" });
  /** Settles once the initial restore() finishes (ready or failed), so connect() waits for it. */
  let settledInitial!: () => void;
  const initialRestore = new Promise<void>((resolve) => (settledInitial = resolve));
  let restoring: Promise<void> | null = null;

  /** Each signed-in source's reader, and its channel reads. */
  const readers = signIns<CatalogueReader & Partial<OnDemandReader>>();

  const listed = () => {
    const now = state.get();

    return now.kind === "ready" ? now.sources : [];
  };

  const authorities = new WeakMap<CatalogueReader, Authority>();
  /** What the list saved of each login is named by (platform/credentials.ts). */
  const marks = new WeakMap<CatalogueReader, string>();
  const playlists = new WeakMap<CatalogueReader, LoadedPlaylist>();
  /** The channels for adults of the last list each login's provider gave, the saved one included. */
  const adults = new WeakMap<CatalogueReader, ReadonlySet<string>>();
  /** The days of the channels with catch-up in the last list each login's provider gave itself. */
  const catchup = new WeakMap<CatalogueReader, ReadonlyMap<string, number>>();
  /** By the very rows a source shows, so none outlives its list or answers for another. */
  const parts = new WeakMap<readonly ChannelRow[], Promise<Part | null>>();

  /**
   * The rows of a saved list, each with whether the provider's `list` is the same, so they stay, and
   * how the guide's channels of it are worked out once asked for. Both read the very list the rows
   * came from again: until the provider's is in, which needs the memory, only the rows are kept.
   */
  const savedRows = new WeakMap<
    readonly ChannelRow[],
    {
      readonly same: (list: Listed, wanted: () => boolean) => Promise<boolean>;
      readonly part: () => Promise<Part | null>;
    }
  >();

  /** Whether the guide has asked for its channels, which it then waits for. */
  const guideOpen = store(false);

  /** How often the viewer signed in to each source or loaded its channels again. */
  const asks = new Map<string, number>();
  const asked = (id: string) => asks.get(id) ?? 0;

  function readerOf(authority: Authority): CatalogueReader & Partial<OnDemandReader> {
    const options = { userAgent: platform.userAgent, fetch: platform.fetch };

    const reader =
      authority.kind === "xtream"
        ? xtreamProvider(authority, { ...options, inTasks })
        : playlistReader(authority.link, options);

    authorities.set(reader, authority);

    return reader;
  }

  function setChannels(id: string, channels: Channels) {
    state.set((now) =>
      now.kind === "ready"
        ? {
            kind: "ready",
            sources: now.sources.map((source) =>
              source.id === id ? { ...source, channels } : source,
            ),
          }
        : now,
    );
  }

  const channelsOf = (id: string) => listed().find((source) => source.id === id)?.channels;

  const rowsShown = (id: string) => {
    const channels = channelsOf(id);

    return channels && shownRows(channels);
  };

  /**
   * Works out the guide's channels of `rows`, which source `id` is about to show, from the list
   * `given` once they do, and while they do.
   */
  function workOut(
    id: string,
    reader: CatalogueReader,
    rows: readonly ChannelRow[],
    given: (wanted: () => boolean) => Promise<Listed | null>,
  ): Promise<Part | null> {
    const wanted = () => readers.current(id) === reader && rowsShown(id) === rows;

    const part = Promise.resolve()
      .then(() => given(wanted))
      .then((list) => list && inTasks(partSteps(id, list), wanted));

    parts.set(rows, part);
    // One that came to nothing isn't kept, so asking again can help.
    const drop = () => void parts.delete(rows);
    part.then((made) => made ?? drop(), drop);

    return part;
  }

  /**
   * At launch: shows the list saved of `id`'s login until its provider's is in, and with the
   * failure of one that doesn't come. A row of it plays as any other, except that a playlist's
   * channel is looked up in the playlist, as no address is saved.
   */
  async function showSaved(id: string) {
    const reader = readers.current(id);
    const mark = reader && marks.get(reader);

    if (!mark) return;

    const waiting = () => readers.current(id) === reader && !rowsShown(id);
    let rows: ChannelRow[] = [];
    let adult = new Set<string>();

    // Only its rows are made: a whole list takes several times their memory.
    const number = await platform.saved.read(
      mark,
      (categories) => {
        const rowsIn = rowsOf(id, categories);
        rows = [];
        adult = new Set();

        return (piece) => {
          rows.push(...rowsIn(piece));

          for (const each of piece.adult) adult.add(each);
        };
      },
      waiting,
    );

    const now = channelsOf(id);

    if (number === null || !waiting() || !now || now.kind === "ready") return;

    savedRows.set(rows, {
      same: (list, wanted) => platform.saved.same(mark, number, list, wanted),
      part: () => workOut(id, reader, rows, (wanted) => platform.saved.list(mark, number, wanted)),
    });
    // Together with the rows, for what plays a channel without one.
    adults.set(reader, adult);
    setChannels(id, { ...now, channels: rows });
  }

  /** Deletes the list saved of source `id`'s login, before it signs out or in anew. */
  function dropSaved(id: string) {
    const reader = readers.current(id);
    const mark = reader && marks.get(reader);

    if (mark) void platform.saved.drop((each) => each === mark);
  }

  /**
   * Resolves once no source's list is on its way, which working out the guide's channels would hold
   * up, or once the guide is open or `wanted` fails.
   */
  const listsFirst = (wanted: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        const waits = listed().some(({ channels }) => channels.kind === "loading");

        if (waits && !guideOpen.get() && wanted()) return;

        for (const stop of stops) stop();
        resolve();
      };

      const stops = [state.subscribe(check), guideOpen.subscribe(check)];
      check();
    });

  /**
   * Lists `id`'s channels, checking its login too unless connect() just did, and dropping the
   * answer of any read begun before. An account's login is asked about first; a playlist link is
   * checked by the one read of its list, as some providers refuse a second right after another.
   */
  function load(id: string, checked = false) {
    const read = readers.begin(id, "live");

    if (!read) return;
    const { login: reader, signal, stands } = read;
    const channels = rowsShown(id);
    setChannels(id, channels ? { kind: "loading", channels } : { kind: "loading" });
    (checked || reader.playlist ? Promise.resolve() : reader.authenticate(signal))
      .then(async () => {
        const playlist = await reader.playlist?.(signal, !checked);

        // Worked out a few slices per task so taps and Back go on. The provider's own list isn't
        // kept by name here, so its memory can go as soon as that is done.
        const list = await inTasks(
          listedSteps(playlist ?? (await reader.liveCatalogue(signal))),
          stands,
        );

        const mark = marks.get(reader);
        const shown = rowsShown(id);

        // A saved list that still holds: its rows and the guide's channels stay as they are.
        const same = list && shown && (await savedRows.get(shown)?.same(list, stands));

        return { playlist, mark, list, kept: same ? shown : undefined };
      })
      .then(
        ({ playlist, mark, list, kept }) => {
          if (!list || !stands()) return;
          const authority = authorities.get(reader);

          // Together with the rows: a row never plays an address of another list.
          if (playlist && authority?.kind === "m3u")
            playlists.set(reader, { link: authority.link, streams: playlist.streams });
          adults.set(reader, list.adult);
          const days = new Map<string, number>();

          for (const { id: channelId, catchupDays } of list.streams)
            if (catchupDays) days.set(channelId, catchupDays);
          catchup.set(reader, days);
          const rows = kept ?? rowsOf(id, list.categories)(list);

          // Those of a saved list that stays may be worked out already.
          const part =
            parts.get(rows) ??
            workOut(id, reader, rows, async (wanted) => {
              await listsFirst(wanted);

              return list;
            });

          setChannels(id, { kind: "ready", rows });

          if (!authority || !mark || kept) return;
          // Last, so the rows and the guide's channels don't wait for it.
          const save = () => void platform.saved.save(mark, authority, list, stands);
          part.then(save, save);
        },
        (cause: unknown) => {
          if (stands()) {
            const error = appError(cause);

            // The link is refused: so may be every address it gave.
            if (error.kind === "incomplete-login") playlists.delete(reader);
            // A saved list may have come since this began.
            const channels = rowsShown(id);
            setChannels(
              id,
              channels ? { kind: "failed", error, channels } : { kind: "failed", error },
            );
          }
        },
      );
  }

  function writeRegistry(sources: readonly SavedSource[]) {
    platform.writeJson(REGISTRY, {
      version: 1,
      sources: sources.map(({ id, kind, label }) => ({ id, kind, label })),
    });
  }

  const onDemandReaders = new WeakMap<CatalogueReader, OnDemandReader>();

  async function runRestore() {
    const read = platform.readJson(REGISTRY, decodeRegistry, () => "unreadable" as const);

    if (read.kind === "unreadable" || read.kind === "newer") {
      state.set({ kind: "failed", reason: read.kind });
      settledInitial();

      return;
    }

    const saved = read.kind === "read" ? read.value.sources : [];
    // Best effort: only an authoritative read (committed file or genuinely absent) cleans orphans.
    await platform.credentials.retain(saved.map((source) => source.id)).catch(() => {});

    /** The marks of the logins saved, and whether one of them couldn't be read. */
    const known = new Set<string | null>();
    let unsure = false;

    const restoredSources = await Promise.all(
      saved.map(async (source): Promise<ConnectedSource> => {
        // Without it nothing is shown or saved this time: the provider's list alone.
        const mark = await platform.credentials.mark(source.id).catch(() => {
          unsure = true;

          return null;
        });

        if (mark) known.add(mark);
        // A missing, unknown or unreadable authority all ask for the login again.
        const authority = await platform.credentials.read(source.id).catch(() => null);

        if (!authority)
          return {
            ...source,
            channels: {
              kind: "failed",
              error: { kind: "needs-secret", subscriptionId: source.id },
            },
          };
        const reader = readerOf(authority);

        if (mark) marks.set(reader, mark);
        readers.set(source.id, reader);

        return { ...source, channels: { kind: "loading" } };
      }),
    );

    state.set({ kind: "ready", sources: restoredSources });
    settledInitial();

    // Lists no login is known to have, unless one may just not have said so.
    if (!unsure) void platform.saved.drop((mark) => !known.has(mark));

    for (const source of restoredSources) {
      load(source.id);
      // One that can't be shown is as good as none.
      showSaved(source.id).catch(() => {});
    }
  }

  return {
    state,

    onDemand(id) {
      const login = readers.current(id);

      if (!login?.onDemandCatalogue || !login.movieDetails || !login.seriesDetails) return null;
      const cached = onDemandReaders.get(login);

      if (cached) return cached;
      const catalogue = login.onDemandCatalogue.bind(login);
      const movie = login.movieDetails.bind(login);
      const series = login.seriesDetails.bind(login);

      async function read<T>(list: string, ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
        if (readers.current(id) !== login) throw new Error("Source changed");
        const load = readers.begin(id, list);

        if (!load || load.login !== login) throw new Error("Source changed");
        const result = await ask(load.signal);

        if (!load.stands()) throw new Error("Source changed");

        return result;
      }

      const bound: OnDemandReader = {
        onDemandCatalogue: () => read("on-demand", catalogue),
        movieDetails: (title) => read(`movie:${title}`, (signal) => movie(title, signal)),
        seriesDetails: (title) => read(`series:${title}`, (signal) => series(title, signal)),
      };

      onDemandReaders.set(login, bound);

      return bound;
    },

    playlist(id) {
      const reader = readers.current(id);

      return (reader && playlists.get(reader)) ?? null;
    },

    adult(id, channelId) {
      const reader = readers.current(id);

      return !!reader && !!adults.get(reader)?.has(channelId);
    },

    catchupDays(id, channelId) {
      const reader = readers.current(id);
      const days = reader && catchup.get(reader);

      return days && (days.get(channelId) ?? null);
    },

    part(channels) {
      guideOpen.set(true);
      const rows = shownRows(channels);

      return rows && (parts.get(rows) ?? savedRows.get(rows)?.part());
    },

    asked,

    async restore() {
      if (state.get().kind === "ready") return;

      if (!restoring) {
        restoring = runRestore().finally(() => {
          restoring = null;
        });
      }

      await restoring;
    },

    async connect(input, signal, replaceId) {
      const initial = state.get();

      if (initial.kind === "failed" && !restoring)
        return { kind: "failed", error: registryError(initial.reason), http: null };

      const replacing = replaceId ? readers.current(replaceId) : undefined;

      const replacementStands = () =>
        !replaceId ||
        (listed().some((source) => source.id === replaceId) &&
          readers.current(replaceId) === replacing);

      let parsed: ParsedLogin;

      try {
        parsed = parseLogin(input);
      } catch (cause) {
        return { kind: "failed", error: appError(cause), http: null };
      }

      const { account: authority, schemeless } = parsed;
      const reader = readerOf(authority);

      try {
        await reader.authenticate(signal);
      } catch (cause) {
        if (signal?.aborted) return { kind: "cancelled" };
        const error = appError(cause);

        const http =
          schemeless && httpsUnavailable(error)
            ? { ...input, server: `http://${input.server.trim()}` }
            : null;

        return { kind: "failed", error, http };
      }

      const identity = savedOf(authority);
      const saved = replaceId ? { ...identity, id: replaceId } : identity;
      await initialRestore;

      while (restoring) await restoring;

      if (signal?.aborted || !replacementStands()) return { kind: "cancelled" };
      const afterRestore = state.get();

      if (afterRestore.kind !== "ready")
        return {
          kind: "failed",
          error: registryError(afterRestore.kind === "failed" ? afterRestore.reason : "unreadable"),
          http: null,
        };
      const known = listed().some((source) => source.id === saved.id);
      // What a cancel or a refused list puts back: the login this source had, or none. A new
      // login left behind no list names, and the next launch erases it.
      const previous = known ? await platform.credentials.read(saved.id).catch(() => null) : null;

      const undo = () => {
        const current = readers.current(saved.id);
        const restore = current && current !== replacing ? authorities.get(current) : previous;

        return (
          restore
            ? platform.credentials.write(saved.id, restore)
            : platform.credentials.remove(saved.id)
        ).catch(() => {});
      };

      if (signal?.aborted || !replacementStands()) return { kind: "cancelled" };

      try {
        marks.set(reader, await platform.credentials.write(saved.id, authority));
      } catch (cause) {
        return { kind: "failed", error: appError(cause), http: null };
      }

      if (!replacementStands()) {
        if (listed().some((source) => source.id === saved.id)) await undo();
        else await platform.credentials.remove(saved.id).catch(() => {});

        return { kind: "cancelled" };
      }

      if (signal?.aborted) {
        await undo();

        return { kind: "cancelled" };
      }

      // Read after the write: a source removed meanwhile stays removed.
      const others = listed().filter((source) => source.id !== saved.id);

      try {
        writeRegistry([...others, saved]);
      } catch (cause) {
        await undo();

        return { kind: "failed", error: appError(cause), http: null };
      }

      dropSaved(saved.id);
      readers.set(saved.id, reader);
      asks.set(saved.id, asked(saved.id) + 1);
      state.set({
        kind: "ready",
        sources: [...others, { ...saved, channels: { kind: "loading" } }],
      });
      load(saved.id, true);

      return { kind: "connected", id: saved.id };
    },

    retry(id) {
      asks.set(id, asked(id) + 1);
      load(id);
    },

    async remove(id) {
      const current = state.get();

      if (current.kind !== "ready")
        throw new AppFailure(
          registryError(current.kind === "failed" ? current.reason : "unreadable"),
        );

      await platform.credentials.remove(id);
      dropSaved(id);
      readers.drop(id);
      const others = listed().filter((source) => source.id !== id);

      try {
        writeRegistry(others);
      } catch (cause) {
        // Still listed, with nothing left to sign in with: Remove can be pressed again.
        setChannels(id, { kind: "failed", error: { kind: "needs-secret", subscriptionId: id } });
        throw cause;
      }

      state.set({ kind: "ready", sources: others });
    },
  };
}
