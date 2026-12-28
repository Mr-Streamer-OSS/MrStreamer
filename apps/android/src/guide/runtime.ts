import { AppState } from "react-native";
import { useSyncExternalStore } from "react";
import { store } from "../platform/store.ts";
import { sources } from "../bootstrap/sources.ts";
import { nativeCredentials } from "../platform/credentials.ts";
import { safeFetch, USER_AGENT } from "../platform/fetch.ts";
import { inTasks } from "../platform/tasks.ts";
import { xtreamProvider } from "@mrstreamer/core/xtream";
import { nextProviderRedirect, providerFetch, type GuideRequest } from "@mrstreamer/core/provider";
import { m3uReader } from "@mrstreamer/core/playlist/m3u";
import { playlistReader } from "../connect/playlist.ts";
import type { CatalogueReader } from "../connect/sources.ts";
import { guide, origins, type GuideOrigin } from "./guide.ts";
import { GuideFault } from "@mrstreamer/mobile/guide/native";
import { guides } from "./guide-sources.ts";
import { listedSteps, partSteps } from "./part.ts";
import { playlistSecrets, playlistUncertain } from "./secrets.ts";

async function playlistGuide(link: string, signal?: AbortSignal): Promise<GuideRequest> {
  const login = { secrets: playlistSecrets(link), uncertain: playlistUncertain(link) };

  const response = await providerFetch(safeFetch, login)(link, {
    signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15000)]),
    headers: { "User-Agent": USER_AGENT },
  });

  if (!response.ok || !response.body) throw new Error("network");
  const pieces = response.body.getReader();
  const decoder = new TextDecoder();
  const reader = m3uReader();
  let bytes = 0;

  try {
    while (reader.playlist === null) {
      const { done, value } = await pieces.read();

      if (done) {
        reader.push(decoder.decode());
        reader.end();
        break;
      }

      // Never decode more than the bounded header, even if the response arrived in one chunk.
      const head = value.subarray(0, Math.max(0, 65536 - bytes));
      bytes += head.length;
      reader.push(decoder.decode(head, { stream: true }));

      if (reader.playlist === null && bytes >= 65536) throw new Error("body");
    }
  } finally {
    await pieces.cancel().catch(() => {});
  }

  if (!reader.playlist) throw new Error("xml");

  if (!reader.guideUrl) return { kind: "none" };

  const url = nextProviderRedirect({
    original: link,
    current: link,
    location: reader.guideUrl,
    followed: 0,
    login,
  });

  return { kind: "request", url, from: link, headers: { "User-Agent": USER_AGENT } };
}

export const catalogueFailures = store<ReadonlySet<string>>(new Set());
export let retryGuideChannels = () => {};

let started: Promise<void> | undefined;

/** Call from a guide-owning screen once. It observes the public source store without changing
 * its owner, cancels missing sources synchronously, and never logs a credential failure. */
export function startGuide(): Promise<void> {
  return (started ??= (async () => {
    if (sources.state.get().kind !== "ready") {
      await new Promise<void>((resolve) => {
        const stop = sources.state.subscribe(() => {
          if (sources.state.get().kind === "ready") {
            stop();
            resolve();
          }
        });
      });
    }

    const custom = guides.load();
    const snapshot = sources.state.get();
    const initial = snapshot.kind === "ready" ? snapshot.sources.map((s) => s.id) : [];
    await guide.restore([...initial, ...custom.ids], custom.kept);
    await guides.restore();
    let revision = 0;
    const pending = new Map<string, AbortController>();
    const managed = new Set(initial);
    const observed = new Map<string, unknown>();
    /** The login each subscription's origin was made for, and which of the viewer's asks it met. */
    const made = new Map<string, { readonly login: string; readonly asks: number }>();
    /** How often the viewer pressed the guide's own Try again or came back to the app. */
    let again = 0;

    /** What ends each wait for a download that was under way as the viewer asked again. */
    const waits = new Map<string, () => void>();

    /**
     * Whether a guide's last download failed, or its provider said it has none and isn't being
     * asked again. One that ran out of time has failed while it still winds down.
     */
    const unanswered = (id: string) => {
      const { activity, availability, error } = guide.status(id);

      return error !== null || (activity !== "loading" && availability === "none");
    };

    const stopWaiting = (id: string) => {
      waits.get(id)?.();
      waits.delete(id);
    };

    /**
     * Has the download under way meet `asks`, or goes through `id` again if it fails, as its
     * channels may not change any more. It follows the guide no longer than that, which keeps the
     * guide's minute meanwhile.
     */
    const waitForDownload = (id: string, login: string, asks: number) => {
      const stop = guide.subscribe(() => {
        const { activity, error } = guide.status(id);

        if (error === null && activity === "loading") return;
        stopWaiting(id);

        if (error === null) {
          if (made.get(id)?.login === login) made.set(id, { login, asks });

          return;
        }

        observed.delete(id);
        sync();
      });

      waits.set(id, stop);
    };

    const sync = () => {
      const snapshot = sources.state.get();

      if (snapshot.kind !== "ready") return;
      const ids = new Set(snapshot.sources.map((s) => s.id));

      for (const id of new Set([...managed, ...origins.keys(), ...pending.keys()]))
        if (!ids.has(id)) {
          pending.get(id)?.abort();
          pending.delete(id);
          managed.delete(id);
          observed.delete(id);
          made.delete(id);
          stopWaiting(id);
          origins.delete(id);
          void guide.forget(id);
          void guides.erase(id).catch(() => {
            /* An unreadable registry remains retryable. */
          });
        }

      for (const source of snapshot.sources) {
        if (pending.has(source.id) && observed.get(source.id) === source.channels) continue;
        pending.get(source.id)?.abort();
        managed.add(source.id);
        observed.set(source.id, source.channels);
        const controller = new AbortController();
        pending.set(source.id, controller);
        const wanted = () => !controller.signal.aborted && pending.get(source.id) === controller;
        void (async () => {
          const authority = await nativeCredentials().read(source.id);

          if (!wanted()) return;

          if (!authority) throw new GuideFault("login");

          const login = JSON.stringify(authority);
          const asks = sources.asked(source.id) + again;
          const before = made.get(source.id);

          if (before && before.login !== login) guide.clearPart(source.id);
          stopWaiting(source.id);

          // One login keeps its origin, and so the download under way, whatever its channel list
          // does. Only a viewer who asks again gets another at once, after it came to nothing.
          const renew = before?.login !== login || (before.asks !== asks && unanswered(source.id));

          let reader: CatalogueReader;
          let origin: Omit<GuideOrigin, "revision">;

          if (authority.kind === "xtream") {
            const provider = xtreamProvider(authority, {
              fetch: safeFetch,
              userAgent: USER_AGENT,
              inTasks,
            });

            reader = provider;
            origin = { login: [authority.username, authority.password], provider };
          } else {
            const { link } = authority;
            reader = playlistReader(link, { fetch: safeFetch, userAgent: USER_AGENT });
            origin = {
              login: [...playlistSecrets(link), link],
              uncertain: playlistUncertain(link),
              provider: { liveGuideRequest: (signal) => playlistGuide(link, signal) },
            };
          }

          if (renew) {
            origins.set(source.id, { ...origin, revision: ++revision });
            made.set(source.id, { login, asks });
          } else if (before.asks !== asks) {
            if (guide.status(source.id).activity === "loading")
              waitForDownload(source.id, login, asks);
            else made.set(source.id, { login, asks });
          }

          // With the same origin too: this tries again when attaching it failed before.
          await guide.attach(source.id);

          const listed = sources.part(source.channels);

          // A list on its way comes with the state that shows it.
          if (!listed && source.channels.kind === "loading") return;

          const read = async () => {
            const catalogue = await reader.liveCatalogue(controller.signal);
            const list = await inTasks(listedSteps(catalogue), wanted);

            return list && inTasks(partSteps(source.id, list), wanted);
          };

          const kept = await listed;

          if (!wanted()) return;

          // A list that failed or came empty is asked for here once more, unless it is on its way.
          const part = kept?.byId.size || source.channels.kind === "loading" ? kept : await read();

          if (part && wanted()) {
            guide.setPart(part);
            catalogueFailures.set(
              new Set([...catalogueFailures.get()].filter((id) => id !== source.id)),
            );
          }
        })().catch(async () => {
          if (!wanted()) return;
          pending.delete(source.id);
          observed.delete(source.id);
          catalogueFailures.set(new Set([...catalogueFailures.get(), source.id]));

          if (origins.has(source.id)) return;
          origins.set(source.id, {
            revision: ++revision,
            login: [],
            provider: {
              liveGuideRequest: async () => {
                throw new GuideFault("login");
              },
            },
          });
          await guide.attach(source.id);
        });
      }
    };

    const retry = () => {
      again++;
      sync();
    };

    retryGuideChannels = retry;
    sources.state.subscribe(sync);
    sync();
    AppState.addEventListener("change", (state) => {
      if (state === "active") {
        retry();
        guide.foreground();
      } else guide.background();
    });
  })());
}

export const useGuideStatus = () => useSyncExternalStore(guide.subscribe, guide.getSnapshot);

export { guide };
