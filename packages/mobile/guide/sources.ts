import type { Json } from "@mrstreamer/contracts/json";
import { lazy, type Infer } from "@mrstreamer/contracts/lazy";
import type { GuideRequest } from "@mrstreamer/core/provider";
import { sha256Hex } from "@mrstreamer/core/sha256";
import { type } from "arktype";
import { store, type Store } from "../store.ts";
import type { createGuide, GuideOrigin } from "./guide.ts";

// XMLTV guides added in Settings > Guides, apart from every provider's own, and channels mapped
// by hand to a guide id, as each app's guide-sources.ts keeps them. Each guide is an owner of the
// native guide store (guide.ts) under its own id, so it downloads, publishes and keeps its last
// good guide as a provider's does. Its link can hold a key, so the phone's secret store (Android's
// Keystore, iOS's Keychain) holds it under the guide's id; guides.json in Documents holds what to
// show (the link's origin and a name) and a fingerprint to know the link again by. Each app
// restores them at launch and erases a removed subscription's mappings with its history.

const Link = lazy(() =>
  type({
    /** `xmltv-…`: the native store and the secret store name it by. */
    id: "string",
    origin: "string",
    name: "string | null",
    key: "string",
  }),
);

const File = lazy(() =>
  type({
    version: "1",
    /** In the order channels read them, after their own provider's guide. */
    guides: Link().array(),
    /** Guide ids by `Channel.key`. */
    mappings: "Record<string, string>",
    /** Ids whose stored link an add or removal was changing: launch removes those not saved. */
    pendingSecrets: "string[]",
  }),
);

export type GuidesFile = Infer<typeof File>;

/** What `GuidesPlatform.read` and `write` hold guides.json to. */
export const isGuidesFile = (value: Json) => File().allows(value);

/** An external guide as Settings shows it: nothing of its link but the origin. */
export interface GuideLink extends Omit<GuidesFile["guides"][number], "key"> {
  /** The secret store didn't give its link back: its saved guide shows, and nothing refreshes. */
  readonly locked: boolean;
}

/** Why an external guide wasn't added or a channel wasn't mapped. */
export type GuideRefusal =
  /** What was typed isn't an http(s) address. */
  | "address"
  /** That link is added already. */
  | "duplicate"
  /** The name holds an address ("://"), as a link pasted there: names aren't kept as secrets. */
  | "name"
  /** `GUIDE_LIMIT` guides are added already. */
  | "limit"
  /** A guide id longer than the native store reads, `MAPPING_MAX` bytes. */
  | "long"
  /** A new link longer than `LINK_MAX`. */
  | "long-link"
  /** A new guide's name longer than `NAME_MAX`. */
  | "long-name"
  /** The secret store or the file refused the change: nothing changed. */
  | "saving";

/**
 * How reading guides.json went. Unless it is "ready", no added guide shows and nothing is written
 * over the file: "unreadable" couldn't be read now and `retry` reads it again; "damaged" was read
 * and isn't a guides file, and only `startOver` replaces it.
 */
export type GuidesHealth = "ready" | "unreadable" | "damaged";

/** Each guide a channel without one is looked for in costs a native read: a handful at most. */
export const GUIDE_LIMIT = 8;

/** The longest guide id the native store reads (GuideIndex.kt and GuideIndex.swift). */
export const MAPPING_MAX = 512;

/** The longest link and name a new guide takes. One saved longer, by an earlier build, stays. */
export const LINK_MAX = 8192;
export const NAME_MAX = 200;

/** The file `GuidesPlatform.read` and `write` keep. */
export const GUIDES_FILE = "guides.json";

/** Every external guide's id starts with it, and no subscription's does. */
const PREFIX = "xmltv-";
const EMPTY: GuidesFile = { version: 1, guides: [], mappings: {}, pendingSecrets: [] };

/** The external guide ids a damaged file still names (`newId`). */
const idsIn = (text: string) => [...new Set(text.match(/xmltv-[\da-z]+(?:-\d+)?/g))];

/** Where the links are kept, by guide id. */
interface LinkStore {
  read(id: string): Promise<string | null>;
  write(id: string, link: string): Promise<void>;
  remove(id: string): Promise<void>;
}

/** A saved file whose contents aren't what was saved: `text` is all that was read. */
type Damaged = Error & { readonly text: string };

/** What each app keeps its guides in and tells them with. */
export interface GuidesPlatform {
  readonly secrets: LinkStore;
  readonly owner: Pick<
    ReturnType<typeof createGuide>,
    "configure" | "attach" | "forget" | "refresh"
  >;
  /** GUIDES_FILE's contents, null when there is none. Throws `DamagedJson` for a damaged one. */
  readonly read: () => Json;
  readonly write: (value: GuidesFile) => void;
  readonly DamagedJson: new (text: string) => Damaged;
  readonly now: () => number;
  /** What an external guide's download names the app as. */
  readonly userAgent: string;
  /** What of a link no saved programme may hold, and what of it may be a token or a setting. */
  readonly playlistSecrets: (link: string) => readonly string[];
  readonly playlistUncertain: (link: string) => readonly string[];
  /** The app's React hook for a store. */
  readonly useStore: <S>(source: Store<S>) => S;
}

/** Builds the owner; each app has one (its guide-sources.ts), tests their own. */
export function createGuides({
  secrets,
  owner,
  read,
  write,
  DamagedJson,
  now,
  userAgent,
  playlistSecrets,
  playlistUncertain,
  useStore,
}: GuidesPlatform) {
  let saved = EMPTY;
  const health = store<GuidesHealth>("ready");
  /** False until the file was looked at: nothing is written over what it may hold. */
  let loaded = false;
  /** The ids a damaged file names, whose links and saved guides go when the viewer starts over. */
  let stranded: readonly string[] = [];
  const origins = new Map<string, GuideOrigin>();
  /**
   * What `retry` attaches a guide with when the secret store didn't give its link back, as the
   * owner attaches none without an origin: its saved guide reads, with nothing to refresh from.
   */
  const linkless = new Map<string, GuideOrigin>();
  const shown = store<readonly GuideLink[]>([]);
  const mapped = store<ReadonlyMap<string, string>>(new Map());
  let revisions = 0;
  /** One change at a time, as each reads the file and writes it back. */
  let changing: Promise<unknown> = Promise.resolve();

  const serially = <A>(change: () => Promise<A>): Promise<A> => {
    const run = changing.then(change);
    changing = run.catch(() => undefined);

    return run;
  };

  const commit = (next: GuidesFile) => {
    if (!loaded || health.get() !== "ready") throw new Error("The guides file wasn't read.");
    write(next);
    saved = next;
  };

  /** Tells the guide owner and screens what is saved and signed in. */
  const publish = () => {
    shown.set(
      saved.guides.map(({ key: _key, ...link }) => ({ ...link, locked: !origins.has(link.id) })),
    );
    mapped.set(new Map(Object.entries(saved.mappings)));
    owner.configure(
      new Map(saved.guides.map(({ id }) => [id, origins.get(id) ?? linkless.get(id)])),
      mapped.get(),
    );
  };

  const originFor = (link: string): GuideOrigin => {
    const request: GuideRequest = {
      kind: "request",
      url: link,
      headers: { "User-Agent": userAgent },
    };

    return {
      revision: ++revisions,
      provider: {
        async liveGuideRequest(signal) {
          signal?.throwIfAborted();

          return request;
        },
      },
      // What no saved programme may hold, as a playlist source's.
      login: [...playlistSecrets(link), link],
      uncertain: playlistUncertain(link),
    };
  };

  const newId = () => {
    const taken = new Set([...saved.guides.map(({ id }) => id), ...saved.pendingSecrets]);
    const base = `${PREFIX}${now().toString(36)}`;
    let id = base;

    for (let next = 2; taken.has(id); next++) id = `${base}-${next}`;

    return id;
  };

  /** Removes `id`'s link from the secret store, then the pending ones; the next launch retries. */
  const dropSecret = (id: string) =>
    secrets
      .remove(id)
      .then(() =>
        commit({ ...saved, pendingSecrets: saved.pendingSecrets.filter((each) => each !== id) }),
      )
      .catch(() => undefined);

  /**
   * Cancels and closes the owner's work on `id`, already out of the file and the owner's guides,
   * before its guide is erased, then takes its link out of the secret store. A guide or link the
   * disk or secret store keeps goes at the next launch.
   */
  const retire = async (id: string) => {
    await owner.forget(id);
    await dropSecret(id);
  };

  /**
   * Adds `link` last, or in the place of guide `replacing`, which goes in the same write, and
   * downloads it.
   */
  const added = async (
    link: string,
    name: string | null,
    replacing?: string,
  ): Promise<GuideRefusal | null> => {
    const url = URL.parse(link.trim());

    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return "address";
    const key = sha256Hex(url.href);

    if (saved.guides.some((each) => each.key === key && each.id !== replacing)) return "duplicate";
    const at = replacing ? saved.guides.findIndex((each) => each.id === replacing) : -1;

    // A guide's own link again isn't a new one, however long an earlier build let it be.
    if (link.trim().length > LINK_MAX && saved.guides[at]?.key !== key) return "long-link";
    const id = newId();

    try {
      commit({ ...saved, pendingSecrets: [...saved.pendingSecrets, id] });
      await secrets.write(id, url.href);
      const guide = { id, origin: url.origin, name, key };
      commit({
        ...saved,
        guides: at === -1 ? [...saved.guides, guide] : saved.guides.toSpliced(at, 1, guide),
        pendingSecrets: [
          ...saved.pendingSecrets.filter((each) => each !== id),
          ...(replacing ? [replacing] : []),
        ],
      });
    } catch {
      return "saving";
    }

    origins.set(id, originFor(url.href));

    if (replacing) {
      origins.delete(replacing);
      linkless.delete(replacing);
    }

    publish();
    void owner.attach(id);

    if (replacing) await retire(replacing);

    return null;
  };

  /** Takes `id` out of the file and the owner, then retires it. */
  const removed = async (id: string): Promise<GuideRefusal | null> => {
    if (!saved.guides.some((each) => each.id === id)) return null;

    try {
      commit({
        ...saved,
        guides: saved.guides.filter((each) => each.id !== id),
        pendingSecrets: [...saved.pendingSecrets, id],
      });
    } catch {
      return "saving";
    }

    origins.delete(id);
    linkless.delete(id);
    publish();
    await retire(id);

    return null;
  };

  /** Reads the file into `saved`, or shows none and says why not. */
  const load = () => {
    let next: GuidesHealth = "ready";
    saved = EMPTY;
    stranded = [];

    try {
      const contents = read();
      const parsed = contents === null ? EMPTY : File()(contents);

      if (parsed instanceof type.errors) throw new DamagedJson(JSON.stringify(contents));
      saved = parsed;
    } catch (cause) {
      next = cause instanceof DamagedJson ? "damaged" : "unreadable";

      if (cause instanceof DamagedJson) stranded = idsIn(cause.text);
    }

    loaded = true;
    health.set(next);
    origins.clear();
    publish();
  };

  /** Removes links left pending, and signs each guide in. */
  const signIn = async () => {
    for (const id of saved.pendingSecrets)
      if (!saved.guides.some((each) => each.id === id)) await dropSecret(id);

    for (const { id, key } of saved.guides) {
      const link = await secrets.read(id).catch(() => null);

      if (link && sha256Hex(link) === key) origins.set(id, originFor(link));
    }

    publish();

    for (const id of origins.keys()) void owner.attach(id);
  };

  return {
    useHealth: () => useStore(health),
    health: health.get,
    useLinks: () => useStore(shown),
    links: shown.get,
    useMappings: () => useStore(mapped),
    mappings: mapped.get,
    /**
     * At launch, before the native guide store restores: the saved guides' ids, which it restores,
     * and the id prefixes it keeps unread (guide.ts `restore`). Without a file it starts empty,
     * and every external guide's saved programmes go. A file that can't be read now, or is damaged
     * (`GuidesHealth`), shows none: its guides' saved programmes and links stay until it is read
     * or the viewer starts over.
     */
    load(): { readonly ids: readonly string[]; readonly kept: readonly string[] } {
      load();

      return {
        ids: saved.guides.map(({ id }) => id),
        kept: health.get() === "ready" ? [] : [PREFIX],
      };
    },
    /** After the native store restored: removes links left pending, and signs each guide in. */
    restore: () => serially(signIn),
    /**
     * Reads a file again that couldn't be read. Once it can, signs its guides in and shows every
     * one's saved programmes, a locked one's too.
     */
    retry: () =>
      serially(async () => {
        if (health.get() === "ready") return;
        load();

        if (health.get() !== "ready") return;
        await signIn();

        // The launch restored none of these from the native store, so the locked ones need it too.
        for (const { id, locked } of shown.get())
          if (locked) linkless.set(id, { revision: ++revisions, provider: {}, login: [] });

        if (!linkless.size) return;
        publish();

        for (const id of linkless.keys()) void owner.attach(id);
      }),
    /**
     * Once the viewer confirms it: replaces a damaged file with an empty one, then erases the saved
     * guides and links of the ids it still named. Answers "saving", leaving it damaged, when the
     * empty file isn't written, with what was saved still on disk.
     */
    startOver: () =>
      serially(async (): Promise<GuideRefusal | null> => {
        if (health.get() !== "damaged") return null;
        const ids = stranded;
        const next = { ...EMPTY, pendingSecrets: [...ids] };

        try {
          write(next);
        } catch {
          return "saving";
        }

        saved = next;
        stranded = [];
        health.set("ready");
        publish();

        for (const id of ids) await retire(id);

        return null;
      }),
    /**
     * Adds an XMLTV guide by its link, named `name` or by its origin, and downloads it. Answers
     * why it wasn't added, or null.
     */
    add: (link: string, name = "") =>
      serially(async () => {
        if (saved.guides.length >= GUIDE_LIMIT) return "limit";

        if (name.includes("://")) return "name";
        const named = name.trim();

        if (named.length > NAME_MAX) return "long-name";

        return added(link, named || null);
      }),
    /**
     * Gives guide `id` a new link, its own one again included: a new guide in its place, with its
     * name, and `id` removed as `remove` does, so nothing of the old link's guide or work stays.
     */
    replace: (id: string, link: string) =>
      serially(async (): Promise<GuideRefusal | null> => {
        const old = saved.guides.find((each) => each.id === id);

        if (!old) return null;
        const url = URL.parse(link.trim());

        // A guide whose link the secret store lost takes it back under its id, keeping its guide.
        if (url && sha256Hex(url.href) === old.key && !origins.has(id)) {
          try {
            await secrets.write(id, url.href);
          } catch {
            return "saving";
          }

          origins.set(id, originFor(url.href));
          linkless.delete(id);
          publish();
          void owner.attach(id);

          return null;
        }

        return added(link, old.name, id);
      }),
    remove: (id: string) => serially(() => removed(id)),
    refresh: (id: string) => owner.refresh(id),
    /** Reads channel `key`'s programmes by `guideId` before its own, or by its own with null. */
    map: (key: string, guideId: string | null) =>
      serially(async (): Promise<GuideRefusal | null> => {
        const id = guideId?.trim() || null;

        if (id && new TextEncoder().encode(id).length > MAPPING_MAX) return "long";
        const { [key]: _old, ...others } = saved.mappings;

        try {
          commit({ ...saved, mappings: id ? { ...others, [key]: id } : others });
        } catch {
          return "saving";
        }

        publish();

        return null;
      }),
    /** Erases the mappings of subscription `id`'s channels, as its history goes. */
    erase: (subscriptionId: string) =>
      serially(async () => {
        // Mappings not read can't be known erased: the erasure stays pending.
        if (!loaded || health.get() !== "ready") throw new Error("The guides file wasn't read.");
        const prefix = `${subscriptionId}:`;
        const kept = Object.entries(saved.mappings).filter(([key]) => !key.startsWith(prefix));

        if (kept.length === Object.keys(saved.mappings).length) return;
        commit({ ...saved, mappings: Object.fromEntries(kept) });
        publish();
      }),
  };
}
