import { keychain } from "./keychain.ts";
import { guideFixture } from "./native-guide.ts";
import { nativePlayer } from "./native-player.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

// External guides and mappings across launches: the production account and guide sources over the
// real files stand-in and one native guide store, with one of the desktop tests' fake Xtream
// panels. A refused write keeps a mapping erasure pending, and the next launch finishes it; a
// launch that can't read guides.json keeps the guides it names, to retry or for the next, and one
// that finds it damaged keeps it until the viewer starts over.

const memory = vi.hoisted(() => ({ keychain: new Map<string, string>() }));

vi.mock("expo-file-system", () => import("./native-files.ts"));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "0.2.0" } } }));

vi.mock("../src/telemetry/index.ts", () => ({ noteAction: () => undefined }));

vi.mock("react-native", () => ({
  Alert: { alert: () => undefined },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
}));

vi.mock("expo-secure-store", () => keychain(() => memory.keychain));

vi.mock("expo-video", () => ({ createVideoPlayer: () => nativePlayer(() => undefined) }));

const { native } = await import("./native-files.ts");
const { background } = await import("./native-downloads.ts");

interface FakeProvider {
  readonly url: string;
  close(): Promise<void>;
}

/** The panel is typed by Node's own lib, which the app's tsconfig leaves out: imported by name. */
const FAKE_PROVIDER = "../../desktop/test/fake-provider.ts";

const { startFakeProvider } = (await import(FAKE_PROVIDER)) as {
  startFakeProvider(options: {
    readonly username: string;
    readonly password: string;
    readonly channels: number;
    readonly titles: number;
  }): Promise<FakeProvider>;
};

let panel: FakeProvider;

beforeAll(async () => {
  panel = await startFakeProvider({
    username: "one",
    password: "one+Pw@1",
    channels: 2,
    titles: 1,
  });
});

afterAll(() => panel.close());

const documents = join(native.root, "documents");
const guidesPath = join(documents, "guides.json");
const guidesFile = () => readFileSync(guidesPath, "utf8");

/** The native guide store, kept across launches as its directory on disk is. */
let store = guideFixture();

/** Writes of guides.json fail while this holds. */
let refused = false;

/** The app as a launch starts it: fresh modules over the same Documents and Keychain. */
async function launch() {
  background.die();
  vi.resetModules();
  const account = await import("../src/account.ts");
  const { guides } = await import("../src/guide-sources.ts");
  const { guide } = await import("../src/guide.ts");
  await account.restore();

  return { ...account, guides, guide };
}

beforeEach(async () => {
  await background.forceQuit();
  background.reset();

  for (const name of readdirSync(native.root))
    rmSync(join(native.root, name), { recursive: true, force: true });
  mkdirSync(documents);
  mkdirSync(join(native.root, "cache"));
  memory.keychain.clear();
  refused = false;
  store = guideFixture();
  store.control.prepare = async () => ({ kind: "ok", value: { kind: "candidate", id: "c" } });
  vi.stubGlobal("expo", { modules: { Guide: store.native } });
  native.sync = (operation, path) => {
    if (refused && operation === "write" && path.includes("guides.json"))
      throw new Error("The disk is full.");
  };
});

it("erases a removed provider's guide mappings with its history, finishing at the next launch", async () => {
  const app = await launch();
  const id = await app.add({ server: panel.url, username: "one", password: "one+Pw@1" });

  if (!id) throw new Error("The add was cancelled");
  expect(await app.guides.map(`${id}:1`, "news.test")).toBeNull();
  expect(await app.guides.map("other:1", "kept.test")).toBeNull();

  refused = true;
  await expect(app.remove(id, { keepHistory: false })).rejects.toThrow("The disk is full.");
  expect(guidesFile()).toContain(id);

  refused = false;
  const next = await launch();
  expect([...next.guides.mappings()]).toEqual([["other:1", "kept.test"]]);
  expect(guidesFile()).not.toContain(id);
});

async function until(ready: () => boolean, what: string) {
  for (let waited = 0; !ready(); waited += 10) {
    if (waited > 8_000) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

it.each([
  [
    "can't read",
    () =>
      (native.sync = (operation, path) => {
        if (operation === "text" && path === guidesPath)
          throw new Error("Locked until first unlock.");
      }),
  ],
  ["another build wrote", () => writeFileSync(guidesPath, JSON.stringify({ version: 2 }))],
])("keeps external guides through a launch whose guides.json it %s", async (_, hide) => {
  const app = await launch();
  const provider = await app.add({ server: panel.url, username: "one", password: "one+Pw@1" });

  if (!provider) throw new Error("The add was cancelled");

  for (const link of ["kept", "removed", "replaced"])
    expect(await app.guides.add(`https://${link}.test/epg.xml`, link)).toBeNull();
  const [kept, removed, replaced] = app.guides.links().map(({ id }) => id);
  await until(
    () =>
      [provider, kept!, removed!, replaced!].every(
        (id) => app.guide.status(id).availability === "available",
      ),
    "every guide published",
  );
  const generation = (id: string) => store.control.activations.get(id)?.generation?.id;
  const saved = generation(kept!);
  // Their native erase fails, so only the next launch's cleanup takes them.
  store.control.forget = async () => false;
  expect(await app.guides.remove(removed!)).toBeNull();
  expect(await app.guides.replace(replaced!, "https://new.test/epg.xml")).toBeNull();
  const replacement = app.guides.links()[1]!.id;
  store.control.forget = async () => true;
  const file = guidesFile();
  // A removed subscription's guide, which no launch keeps.
  store.control.activations.set("xtream-gone", { lease: "gone", generation: null });

  hide();
  const blind = await launch();
  expect(blind.guides.links()).toEqual([]);
  expect(blind.guide.status(provider).availability).toBe("available");
  expect(blind.guide.status(kept!).availability).toBe("unknown");
  expect(store.control.activations.has("xtream-gone")).toBe(false);

  native.sync = null;
  writeFileSync(guidesPath, file);
  const next = await launch();
  expect(next.guides.links().map(({ id }) => id)).toEqual([kept, replacement]);
  expect(next.guide.status(kept!).availability).toBe("available");
  expect(generation(kept!)).toBe(saved);
  // Removed and replaced guides' leftovers are erased, never shown again.
  expect(generation(removed!)).toBeUndefined();
  expect(generation(replaced!)).toBeUndefined();
  // Their links stayed in the Keychain too.
  await until(() => next.guides.links().every(({ locked }) => !locked), "the links read");
});

it.each([
  ["no guides.json", () => rmSync(guidesPath)],
  [
    "one listing none",
    () =>
      writeFileSync(
        guidesPath,
        JSON.stringify({ version: 1, guides: [], mappings: {}, pendingSecrets: [] }),
      ),
  ],
])("erases every external guide's saved programmes at a launch with %s", async (_, change) => {
  const app = await launch();
  expect(await app.guides.add("https://kept.test/epg.xml")).toBeNull();
  const { id } = app.guides.links()[0]!;
  await until(() => app.guide.status(id).availability === "available", "the guide published");
  change();
  const next = await launch();
  expect(next.guides.links()).toEqual([]);
  expect(store.control.activations.has(id)).toBe(false);
});

const nextPath = `${guidesPath}.next`;

/** A launch with one added guide, its programmes published. */
async function withGuide() {
  const app = await launch();
  expect(await app.guides.add("https://kept.test/epg.xml", "Kept")).toBeNull();
  expect(await app.guides.map("other:1", "kept.test")).toBeNull();
  const { id } = app.guides.links()[0]!;
  await until(() => app.guide.status(id).availability === "available", "the guide published");

  return { id, whole: guidesFile() };
}

const keychainHolds = (id: string) => [...memory.keychain.keys()].some((key) => key.includes(id));

it.each([
  ["cut short", (whole: string) => whole.slice(0, -12)],
  ["of another shape", (whole: string) => whole.replace('"guides"', '"guidez"')],
  [
    "that isn't text",
    (whole: string) => Buffer.concat([Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from(whole)]),
  ],
  [
    "with a byte that isn't text in a guide's id",
    (whole: string) => {
      const at = whole.indexOf("[") + 1;

      return Buffer.concat([
        Buffer.from(`${whole.slice(0, at)}{"id":"xmltv-`),
        Buffer.from([0xff]),
        Buffer.from(`","origin":"https://b.test","name":null,"key":"k"},${whole.slice(at)}`),
      ]);
    },
  ],
])("keeps a guides.json %s untouched until the viewer starts over", async (_, damage) => {
  const { id, whole } = await withGuide();
  writeFileSync(guidesPath, damage(whole));
  const damaged = readFileSync(guidesPath);

  const blind = await launch();
  expect(blind.guides.health()).toBe("damaged");
  expect(blind.guides.links()).toEqual([]);
  expect(await blind.guides.add("https://new.test/epg.xml")).toBe("saving");
  expect(await blind.guides.map("other:2", "new.test")).toBe("saving");
  await blind.guides.retry();
  expect(blind.guides.health()).toBe("damaged");
  expect(readFileSync(guidesPath)).toEqual(damaged);
  // Its saved programmes and link stay with it.
  expect(store.control.activations.has(id)).toBe(true);
  expect(keychainHolds(id)).toBe(true);

  refused = true;
  expect(await blind.guides.startOver()).toBe("saving");
  expect(blind.guides.health()).toBe("damaged");
  expect(readFileSync(guidesPath)).toEqual(damaged);

  refused = false;
  expect(await blind.guides.startOver()).toBeNull();
  expect(blind.guides.health()).toBe("ready");
  expect(JSON.parse(guidesFile())).toEqual({
    version: 1,
    guides: [],
    mappings: {},
    pendingSecrets: [],
  });
  expect(readdirSync(documents)).not.toContain("guides.json.next");
  expect(store.control.activations.has(id)).toBe(false);
  expect(keychainHolds(id)).toBe(false);
  expect(await blind.guides.add("https://new.test/epg.xml", "New")).toBeNull();
  expect((await launch()).guides.links()).toMatchObject([{ name: "New" }]);
});

it("reads guides.json again on Retry once the disk lets it, and never starts over from that", async () => {
  const { id, whole } = await withGuide();
  native.sync = (operation, path) => {
    if (operation === "text" && path === guidesPath) throw new Error("Locked until first unlock.");
  };

  const blind = await launch();
  expect(blind.guides.health()).toBe("unreadable");
  expect(await blind.guides.startOver()).toBeNull();
  await blind.guides.retry();
  expect(blind.guides.health()).toBe("unreadable");
  native.sync = null;
  expect(guidesFile()).toBe(whole);

  await blind.guides.retry();
  expect(blind.guides.health()).toBe("ready");
  expect(blind.guides.links()).toMatchObject([{ id, name: "Kept", locked: false }]);
  expect([...blind.guides.mappings()]).toEqual([["other:1", "kept.test"]]);
  await until(() => blind.guide.status(id).availability === "available", "the saved guide shown");
});

const missing = () => !existsSync(guidesPath);

/** What startOver's disk refuses, and whether what was saved is back in place after it. */
const refusals: [string, () => NonNullable<typeof native.sync>, boolean][] = [
  ["the write", () => (operation) => refuseIf(operation === "write"), true],
  ["every move", () => (operation) => refuseIf(operation === "move"), true],
  [
    "the move once, with nothing left at guides.json",
    () => {
      let done = false;

      return (operation, _, to) => {
        if (done || !operation.startsWith("move") || to !== guidesPath || !missing()) return;
        done = true;
        refuseIf(true);
      };
    },
    true,
  ],
  [
    "each move onto guides.json, with nothing left there",
    () => (operation, _, to) =>
      refuseIf(operation.startsWith("move") && to === guidesPath && missing()),
    false,
  ],
];

function refuseIf(refuse: boolean) {
  if (refuse) throw new Error("The disk is full.");
}

const notText = (whole: string) =>
  Buffer.concat([Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from(whole)]);

const damages: [string, (whole: string) => Record<string, Buffer>][] = [
  ["guides.json", (whole) => ({ "guides.json": Buffer.from(whole.slice(0, -12)) })],
  ["a sole guides.json.next", (whole) => ({ "guides.json.next": notText(whole) })],
  [
    "both files",
    (whole) => ({
      "guides.json": notText(whole),
      "guides.json.next": Buffer.from('{"guides":[{"id":"xmltv-other"}]}'),
    }),
  ],
];

const saves = () =>
  Object.fromEntries(
    readdirSync(documents)
      .filter((name) => name.startsWith("guides.json"))
      .map((name) => [name, readFileSync(join(documents, name))]),
  );

it.each(
  damages.flatMap(([what, damage]) =>
    refusals.map(([step, refuse, back]) => ({ what, damage, step, refuse, back })),
  ),
)("keeps a damaged $what when starting over fails at $step", async ({ damage, refuse, back }) => {
  const { id, whole } = await withGuide();
  const files = damage(whole);
  rmSync(guidesPath);

  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(documents, name), bytes);
  const blind = await launch();
  expect(blind.guides.health()).toBe("damaged");
  native.sync = refuse();
  expect(await blind.guides.startOver()).toBe("saving");
  expect(blind.guides.health()).toBe("damaged");
  native.sync = null;

  if (back) expect(saves()).toEqual(files);
  else expect(Object.values(saves())).toEqual(expect.arrayContaining(Object.values(files)));

  // A relaunch neither takes the empty list nor forgets which guides were saved.
  const next = await launch();
  expect(next.guides.health()).toBe("damaged");
  expect(store.control.activations.has(id)).toBe(true);
  expect(keychainHolds(id)).toBe(true);
  expect(await next.guides.startOver()).toBeNull();
  expect(store.control.activations.has(id)).toBe(false);
  expect(keychainHolds(id)).toBe(false);

  if (files["guides.json"] && files["guides.json.next"])
    expect(store.control.calls).toContain("forget:xmltv-other");
  expect(Object.keys(saves())).toEqual(["guides.json"]);
  expect((await launch()).guides.health()).toBe("ready");
});

it("doesn't give a later version's file up for an older guides.json.next", async () => {
  const { id, whole } = await withGuide();
  writeFileSync(guidesPath, '{"version":2,"guides":[{"id":"xmltv-later"}]}');
  writeFileSync(nextPath, whole);
  const { guides } = await launch();
  expect(guides.health()).toBe("damaged");
  expect(guidesFile()).toContain("xmltv-later");
  expect(await guides.startOver()).toBeNull();
  expect(store.control.calls).toEqual(
    expect.arrayContaining(["forget:xmltv-later", `forget:${id}`]),
  );
  expect(Object.keys(saves())).toEqual(["guides.json"]);
});

it("shows every guide's saved programmes on Retry, a locked one's too", async () => {
  const app = await launch();
  expect(await app.guides.add("https://kept.test/epg.xml", "Kept")).toBeNull();
  expect(await app.guides.add("https://lost.test/epg.xml", "Locked")).toBeNull();
  const [kept, locked] = app.guides.links().map(({ id }) => id);

  const shown = (from: typeof app) =>
    [kept!, locked!].every((id) => from.guide.status(id).availability === "available");

  await until(() => shown(app), "both guides published");

  for (const key of memory.keychain.keys()) if (key.includes(locked!)) memory.keychain.delete(key);
  native.sync = (operation, path) => refuseIf(operation === "text" && path === guidesPath);
  const blind = await launch();
  expect(blind.guides.health()).toBe("unreadable");
  expect(blind.guide.status(locked!).availability).toBe("unknown");

  native.sync = null;
  await blind.guides.retry();
  expect(blind.guides.links()).toMatchObject([{ locked: false }, { locked: true }]);
  await until(() => shown(blind), "both saved guides shown");

  // Its own link unlocks it as after any launch, its saved guide staying.
  expect(await blind.guides.replace(locked!, "https://lost.test/epg.xml")).toBeNull();
  expect(blind.guides.links()).toMatchObject([{ locked: false }, { id: locked, locked: false }]);
  await until(() => shown(blind), "both saved guides shown");
});

it.each([
  ["damaged", () => writeFileSync(guidesPath, "{")],
  ["of another shape", () => writeFileSync(guidesPath, "{}")],
  ["gone", () => rmSync(guidesPath)],
])(
  "takes guides.json.next when guides.json is %s, and a refused write keeps it",
  async (_, lose) => {
    const { id, whole } = await withGuide();
    writeFileSync(nextPath, whole);
    lose();
    const next = await launch();
    expect(next.guides.health()).toBe("ready");
    expect(next.guides.links()).toMatchObject([{ id, name: "Kept" }]);
    expect(store.control.activations.has(id)).toBe(true);

    refused = true;
    expect(await next.guides.add("https://new.test/epg.xml")).toBe("saving");
    refused = false;
    expect((await launch()).guides.links()).toMatchObject([{ id, name: "Kept" }]);
  },
);

it("takes guides.json.next over what an earlier Start over left aside, and a save clears that", async () => {
  const { id, whole } = await withGuide();
  rmSync(guidesPath);
  writeFileSync(nextPath, whole);
  writeFileSync(`${guidesPath}.damaged`, '{"version":2,"guides":[{"id":"xmltv-later"}]}');
  writeFileSync(`${guidesPath}.reset`, "{");
  const { guides } = await launch();
  expect(guides.health()).toBe("ready");
  expect(guides.links()).toMatchObject([{ id, name: "Kept" }]);
  expect(store.control.activations.has(id)).toBe(true);
  expect(await guides.map("other:1", null)).toBeNull();
  expect(Object.keys(saves())).toEqual(["guides.json"]);
  expect((await launch()).guides.links()).toMatchObject([{ id, name: "Kept" }]);
});

it("keeps the only whole copy, set aside by an earlier build, when a write fails", async () => {
  const { id, whole } = await withGuide();
  rmSync(guidesPath);
  writeFileSync(`${guidesPath}.damaged`, whole);
  const { guides } = await launch();
  refused = true;
  expect(await guides.map("other:1", null)).toBe("saving");
  refused = false;
  expect((await launch()).guides.links()).toMatchObject([{ id, name: "Kept" }]);
});

it("is damaged when neither guides.json nor guides.json.next is whole", async () => {
  await withGuide();
  writeFileSync(guidesPath, "{");
  writeFileSync(nextPath, '{"version":1,');
  expect((await launch()).guides.health()).toBe("damaged");
  expect(guidesFile()).toBe("{");
  expect(readFileSync(nextPath, "utf8")).toBe('{"version":1,');
});
