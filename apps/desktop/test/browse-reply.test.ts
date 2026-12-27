// A channel list as the main process sends it to the page: the library's answer, value for value,
// in a reply Electron carries across at once however long the list is.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { IpcMainInvokeEvent } from "electron";
import { type } from "arktype";
import { expect, it, vi } from "vitest";
import type { AppError } from "@mrstreamer/contracts/errors";
import type { IpcReply } from "@mrstreamer/contracts/ipc";
import type { LiveBrowseQuery, LiveBrowseResult } from "@mrstreamer/contracts/live-browse";
import { Failed } from "@mrstreamer/core/failure";
import { libraryHandlers } from "../src/main/handlers/library.ts";
import { registerIpc, type IpcHandlers } from "../src/main/ipc.ts";
import { Library } from "../src/main/services/library.ts";
import { Settings } from "../src/main/services/preferences.ts";
import { Roster } from "../src/main/services/roster.ts";
import { Subscriptions } from "../src/main/services/subscription.ts";
import { mainLayer } from "../src/main/runtime.ts";
import { demoLogin, fakeProvider, runtimeFor, tempDir, testConfig } from "./support.ts";

type Handler = (
  event: IpcMainInvokeEvent,
  input: LiveBrowseQuery,
) => Promise<IpcReply<LiveBrowseResult>>;

const boundary = vi.hoisted(() => new Map<string, Handler>());

vi.mock("electron", () => ({
  ipcMain: { handle: (method: string, handler: Handler) => boundary.set(method, handler) },
}));

const NAMES = ["📺 Één 🇧🇪", "أخبار", "\ud83d half", "__proto__", "nul\u0000l", 'quo"te\\\u2028'];

const query = (query: Partial<LiveBrowseQuery> = {}): LiveBrowseQuery => ({
  scope: { kind: "all" },
  filters: { browseTopics: [], countries: [], languages: [], subscriptions: [] },
  visibility: "viewer",
  ...query,
});

/** The app's library of `channels` channels, some with unusual names, and what a page is sent. */
async function connected(channels: number, browse?: IpcHandlers["library.browse"]) {
  const app = runtimeFor(Layer.fresh(mainLayer(testConfig(await tempDir()))));

  const provider = await fakeProvider({
    channels,
    adultChannels: true,
    channelOf: (channel) => ({
      ...channel,
      name: `${channel.name} ${NAMES[channel.streamId % 24] ?? ""}`,
    }),
  });

  const library = await app.runPromise(Library);
  const settings = await app.runPromise(Settings);
  const subscriptions = await app.runPromise(Subscriptions);
  const roster = await app.runPromise(Roster);
  const { id } = await app.runPromise(subscriptions.add(demoLogin(provider)));
  await app.runPromise(library.refresh(id));

  const handlers: Partial<IpcHandlers> = {
    ...libraryHandlers({ library, subscriptions, roster, settings }),
    ...(browse && { "library.browse": browse }),
  };

  registerIpc(app.runPromiseExit, handlers as IpcHandlers, () => true);
  const frame = { processId: 1, routingId: 1 };
  const event = { sender: { mainFrame: frame }, senderFrame: frame } as IpcMainInvokeEvent;

  return {
    app,
    library,
    settings,
    own: (channel: string) => ({ subscriptionId: id, id: channel }),
    /** The reply to a page's request, copied as Electron does. */
    sent: async (list: LiveBrowseQuery) => {
      const reply = await boundary.get("library.browse")?.(event, list);

      if (!reply) throw new Error("No handler");

      return structuredClone(reply);
    },
  };
}

/** What the page reads from a reply. */
function read(reply: IpcReply<LiveBrowseResult>): LiveBrowseResult {
  if (!reply.ok) throw new Error(reply.error.kind);

  return "json" in reply ? (JSON.parse(reply.json) as LiveBrowseResult) : reply.value;
}

/** How many objects and lists Electron copies to carry `value` across. */
function objectsIn<Value>(value: Value): number {
  return type.keywords.object.root.allows(value)
    ? Object.values(value).reduce((sum: number, each) => sum + objectsIn(each), 1)
    : 0;
}

it("sends the page exactly the channels, totals and facets the library answered in every kind of list", async () => {
  const { app, library, settings, own, sent } = await connected(300);
  const listed = await app.runPromise(library.browse(query()));
  const [first, second, third, fourth] = listed.channels.slice(10);

  if (!first || !second || !third || !fourth) throw new Error("Too few channels");
  await app.runPromise(settings.update({ adultTitles: true }));
  await app.runPromise(
    library.choose(own(first.id), {
      name: "Mijn 📺 zender",
      number: 42,
      fallbacks: [own(second.id)],
      audio: { id: 2, language: "nl" },
      subtitles: "off",
    }),
  );
  await app.runPromise(library.choose(own(third.id), { hidden: true }));
  const [category] = await app.runPromise(library.categories);

  if (!category) throw new Error("No categories");
  const { filters } = query();

  const lists = [
    query(),
    query({ visibility: "ordinary" }),
    query({ filters: { ...filters, browseTopics: ["sport", "news"] } }),
    query({ filters: { ...filters, countries: ["nowhere"] } }),
    query({ scope: { kind: "category", category: own(category.id) } }),
    query({
      scope: { kind: "channels", channels: [fourth, first, third].map(({ id }) => own(id)) },
    }),
    query({ scope: { kind: "channels", channels: [] } }),
  ];

  for (const list of lists)
    expect(read(await sent(list))).toStrictEqual(await app.runPromise(library.browse(list)));

  const all = read(await sent(query()));
  expect(all.channels.some((channel) => channel.adult)).toBe(true);
  expect(all.channels.some((channel) => channel.name.includes("\ud83d half"))).toBe(true);
  expect(all.channels.find((channel) => channel.id === first.id)).toMatchObject({
    title: "Mijn 📺 zender",
    provided: { title: first.title, number: first.number },
  });
});

it("sends a long channel list in as few objects as an empty one", async () => {
  const { sent } = await connected(300);
  const long = await sent(query());
  const empty = await sent(query({ scope: { kind: "channels", channels: [] } }));
  expect(read(long).channels.length).toBeGreaterThan(200);
  expect(objectsIn(long)).toBe(objectsIn(empty));
});

it("sends the library's own typed error for a list it can't read", async () => {
  const error: AppError = { kind: "channel-not-found", channelId: "9" };
  const { sent } = await connected(20, () => Effect.fail(new Failed({ error })));
  expect(await sent(query())).toStrictEqual({ ok: false, error });
});
