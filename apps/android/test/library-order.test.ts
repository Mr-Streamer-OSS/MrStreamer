import { Window, type HTMLElement } from "happy-dom";
import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sourcesOwner, type SourcesOwner } from "../src/connect/sources.ts";
import { fixture } from "./library-fixture.ts";
import { nothingSaved } from "./nothing-saved.ts";

// In what order the app asks its subscriptions for their lists after a launch: the channels Live
// opens on, then movies and series, unless somebody already looks at those. The real owner of
// saved sources and the real provider adapter ask a fake panel.

const bootstrap = vi.hoisted(() => ({}) as { sources: SourcesOwner });

vi.mock("../src/bootstrap/sources.ts", () => bootstrap);

const window = new Window();

Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });

const reactDom = "react-dom/client";

const { createRoot } = (await import(reactDom)) as {
  createRoot(container: HTMLElement): { render(node: ReactNode): void; unmount(): void };
};

/** The subscriptions asked for their movies, in order. */
let asked: string[];
let close = () => {};

beforeEach(() => {
  // Each test opens the app anew: which screens have opened is the app's own memory.
  vi.resetModules();
  asked = [];
  close = () => {};
});

afterEach(() => close());

/** Opens the app with these saved subscriptions, each answering for its channels as given. */
async function launch(live: Readonly<Record<string, () => Promise<Response>>>) {
  const panel = fixture();
  const saved = Object.keys(live).map((id) => ({ id, kind: "xtream" as const, label: id }));

  const owner = sourcesOwner({
    saved: nothingSaved,
    credentials: {
      read: async (id) => ({
        kind: "xtream",
        server: `https://${id}.invalid`,
        username: "u",
        password: "p",
      }),
      mark: async () => "mark",
      write: async () => "mark",
      remove: async () => {},
      retain: async () => {},
    },
    readJson: () => ({ kind: "read", value: { version: 1, sources: saved } }) as never,
    writeJson: () => {},
    userAgent: "test",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const id = url.hostname.replace(".invalid", "");
      const action = url.searchParams.get("action");

      if (action === "get_live_streams") return live[id]!();

      if (action === "get_vod_streams") asked.push(id);

      return panel.fetchImpl(input, init);
    },
  });

  bootstrap.sources = owner;
  const listening = listeners(owner);
  const { library } = await import("../src/library/runtime.ts");
  const model = library();
  const own = listening();
  await owner.restore();
  await answered();

  return {
    owner,
    model,
    /** Listeners beside the library's own. */ waiting: () => listening() - own,
  };
}

/** How many listeners the saved sources have, counted from now on. */
function listeners(owner: SourcesOwner) {
  let listening = 0;
  const { subscribe } = owner.state;

  vi.spyOn(owner.state, "subscribe").mockImplementation((listener) => {
    const stop = subscribe(listener);
    listening += 1;

    return () => {
      listening -= 1;
      stop();
    };
  });

  return () => listening;
}

/** The panel answers at once, so a few turns of the event loop see every open request through. */
async function answered() {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Opens a screen that shows titles. */
async function openTitles() {
  const { useLibraryModel } = await import("../src/library/runtime.ts");
  const root = createRoot(window.document.createElement("div"));
  const Titles = () => createElement("p", null, String(useLibraryModel().state.get().loading));
  close = () => act(() => root.unmount());
  await act(async () => root.render(createElement(Titles)));
}

/** An answer that comes when told to. */
function held() {
  let give!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => (give = resolve));

  return { live: () => response, give };
}

const never = () => new Promise<Response>(() => {});

it.each([
  ["are listed", () => Response.json([{ stream_id: 1, name: "News" }])],
  ["turn out to be none", () => Response.json([])],
  ["fail", () => new Response(null, { status: 503 })],
])("asks for movies and series once the channels %s", async (_, answer) => {
  const channels = held();
  const { model } = await launch({ home: channels.live });
  expect(asked).toEqual([]);

  channels.give(answer());
  await vi.waitFor(() => expect(model.state.get().loading).toBe(false));
  expect(asked).toEqual(["home"]);
  expect(model.state.get().failures).toEqual([]);
  expect(model.made("movie").size("all")).toBeGreaterThan(0);
  expect(model.made("series").size("all")).toBeGreaterThan(0);
});

it("reads one subscription's titles while another's channels are still on their way", async () => {
  const slow = held();
  const { model } = await launch({ quick: async () => Response.json([]), slow: slow.live });
  await vi.waitFor(() => expect(model.made("movie").size("all")).toBeGreaterThan(0));
  expect(asked).toEqual(["quick"]);

  slow.give(Response.json([]));
  await vi.waitFor(() => expect(model.state.get().loading).toBe(false));
  expect(asked).toEqual(["quick", "slow"]);
});

it("asks every subscription at once for somebody who opens titles, though channels hang", async () => {
  const { model } = await launch({ one: never, other: never });
  expect(asked).toEqual([]);

  await openTitles();
  await vi.waitFor(() => expect(model.state.get().loading).toBe(false));
  expect(asked).toEqual(["one", "other"]);
  expect(model.made("movie").size("all")).toBeGreaterThan(0);

  // Nor do they wait again: Retry on a titles screen asks right away.
  await model.refresh();
  expect(asked).toEqual(["one", "other", "one", "other"]);
});

it("asks a subscription removed while its channels were loading for nothing", async () => {
  const { owner, model } = await launch({ stays: async () => Response.json([]), leaves: never });
  await owner.remove("leaves");
  await vi.waitFor(() => expect(model.state.get().loading).toBe(false));
  await answered();
  expect(asked).not.toContain("leaves");
  expect(model.state.get().failures).toEqual([]);
});

it("asks once for the latest of several refreshes begun while the channels were loading", async () => {
  const channels = held();
  const { model, waiting } = await launch({ home: channels.live });
  void model.refresh();
  const latest = model.refresh();
  await answered();
  expect(waiting()).toBe(1);

  channels.give(Response.json([]));
  await latest;
  await answered();
  expect(asked).toEqual(["home"]);
  expect(model.made("movie").size("all")).toBeGreaterThan(0);
  expect(waiting()).toBe(0);
});

it("waits for nothing when the library is replaced as its refresh begins", async () => {
  const { model, waiting } = await launch({ home: never });
  const { setLibraryMetadata } = await import("../src/library/runtime.ts");
  const stop = model.state.subscribe(() => setLibraryMetadata(undefined));
  void model.refresh();
  stop();
  await answered();
  // The library's own listener is gone too.
  expect(waiting()).toBe(-1);
  expect(asked).toEqual([]);
});

it("asks for nothing once the library it was for is replaced", async () => {
  const channels = held();
  const { waiting } = await launch({ home: channels.live });
  expect(waiting()).toBe(1);

  const { setLibraryMetadata } = await import("../src/library/runtime.ts");
  setLibraryMetadata(undefined);
  await answered();
  // Neither the wait nor the library's own listener is left.
  expect(waiting()).toBe(-1);

  channels.give(Response.json([]));
  await answered();
  expect(asked).toEqual([]);
});
