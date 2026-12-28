import type { Json } from "@mrstreamer/contracts/json";
import { setLanguage } from "@mrstreamer/core/i18n";
import { sha256Hex } from "@mrstreamer/core/sha256";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));

vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "test" } } }));

/** The app's files folder, and what each file operation refuses. `notUtf8` in a file is byte 0xff. */
const disk = vi.hoisted(() => ({
  notUtf8: "\udcff",
  files: new Map<string, string>(),
  refuse: null as
    | ((
        operation: "read" | "write" | "move" | "move-after-delete",
        name: string,
        to?: string,
      ) => boolean)
    | null,
}));

vi.mock("expo-file-system", () => {
  const through = (...asked: Parameters<NonNullable<typeof disk.refuse>>) => {
    if (disk.refuse?.(...asked)) throw new Error("EIO");
  };

  return {
    Paths: { document: "files" },
    Directory: class {
      list() {
        return [...disk.files.keys()].map((name) => ({ name }));
      }
    },
    File: class {
      readonly name: string;
      constructor(_folder: string, name: string) {
        this.name = name;
      }
      get exists() {
        return disk.files.has(this.name);
      }
      create() {
        disk.files.set(this.name, "");
      }
      textSync() {
        through("read", this.name);

        return disk.files.get(this.name)!.replaceAll(disk.notUtf8, "\ufffd");
      }
      bytesSync() {
        through("read", this.name);

        return new Uint8Array(
          Array.from(disk.files.get(this.name)!).flatMap((each) =>
            each === disk.notUtf8 ? [0xff] : [...new TextEncoder().encode(each)],
          ),
        );
      }
      writeSync(text: string) {
        // A full disk truncates before it refuses.
        disk.files.set(this.name, "");
        through("write", this.name);
        disk.files.set(this.name, text);
      }
      delete() {
        disk.files.delete(this.name);
      }
      /** As Expo's: with `overwrite`, the file there is deleted before this one takes its name. */
      moveSync(target: { name: string }, options?: { overwrite?: boolean }) {
        through("move", this.name, target.name);

        if (disk.files.has(target.name)) {
          if (!options?.overwrite) throw new Error("EEXIST");
          disk.files.delete(target.name);
          through("move-after-delete", this.name, target.name);
        }

        disk.files.set(target.name, disk.files.get(this.name)!);
        disk.files.delete(this.name);
      }
    },
  };
});

import { createGuide } from "../src/guide/guide.ts";
import { createGuides, LINK_MAX, NAME_MAX } from "../src/guide/guide-sources.ts";
import { refusalText } from "../src/guide/present.ts";
import type { SecretStore } from "../src/guide/secrets.ts";
import { guideFixture } from "./guide-fixture.ts";

function setup() {
  const secrets = new Map<string, string>();
  let disk: Json = null;
  let refused = false;

  const sealed: SecretStore = {
    read: async (id) => secrets.get(id) ?? null,
    write: async (id, value) => {
      secrets.set(id, value);
    },
    remove: async (id) => {
      secrets.delete(id);
    },
  };

  const owner = {
    configure: vi.fn(),
    attach: vi.fn(async () => {}),
    forget: vi.fn(async () => true),
    refresh: vi.fn(async () => {}),
  };

  const guides = createGuides(
    sealed,
    owner,
    () => disk,
    (value) => {
      if (refused) throw new Error("disk");
      disk = value;
    },
    () => 1,
  );

  guides.load();

  return {
    guides,
    secrets,
    owner,
    file: () => disk,
    refuse: () => {
      refused = true;
    },
  };
}

it("keeps custom guides in order and links only in sealed storage", async () => {
  const { guides, secrets, file } = setup();
  expect(await guides.add("https://guide.test/first?token=canary", "First")).toBeNull();
  expect(await guides.add("https://guide.test/second?token=other", "Second")).toBeNull();
  expect(guides.links().map((g) => g.name)).toEqual(["First", "Second"]);
  expect([...secrets.values()][0]).toContain("canary");
  expect(JSON.stringify(file())).not.toContain("canary");
  expect(await guides.add("https://guide.test/first?token=canary")).toBe("duplicate");
  const first = guides.links()[0]!.id;
  expect(await guides.replace(first, "https://guide.test/new?token=replaced")).toBeNull();
  expect(guides.links().map((g) => g.name)).toEqual(["First", "Second"]);
  expect(secrets.has(first)).toBe(false);
});

it("keeps mapping changes retryable when the file refuses a write", async () => {
  const { guides, refuse } = setup();
  expect(await guides.map("xtream:source:channel", "news.tv")).toBeNull();
  expect(guides.mappings().get("xtream:source:channel")).toBe("news.tv");
  refuse();
  expect(await guides.map("xtream:source:channel", null)).toBe("saving");
  expect(guides.mappings().get("xtream:source:channel")).toBe("news.tv");
});

it("clears overrides to automatic and refuses damaged registry replacement", async () => {
  const { guides } = setup();
  await guides.map("xtream:source:channel", "news.tv");
  expect(await guides.map("xtream:source:channel", null)).toBeNull();
  expect(guides.mappings().size).toBe(0);
  const write = vi.fn();

  const damaged = createGuides(
    { read: vi.fn(), write: vi.fn(), remove: vi.fn() },
    { configure: vi.fn(), attach: vi.fn(), forget: vi.fn(), refresh: vi.fn() },
    () => {
      throw new Error("unreadable");
    },
    write,
  );

  expect(damaged.load()).toEqual({ ids: [], kept: ["xmltv-"] });
  expect(await damaged.add("https://guide.test/xml")).toBe("saving");
  expect(write).not.toHaveBeenCalled();
});

it("caps a new link and a new name before writing sealed storage", async () => {
  const { guides, secrets } = setup();
  const longest = "https://fixture.test/".padEnd(LINK_MAX, "x");
  expect(await guides.add("https://fixture.test/guide", "n".repeat(NAME_MAX + 1))).toBe(
    "long-name",
  );
  expect(await guides.add(`${longest}x`)).toBe("long-link");
  expect(secrets.size).toBe(0);
  expect(await guides.add(longest, "n".repeat(NAME_MAX))).toBeNull();
  const { id } = guides.links()[0]!;
  expect(await guides.replace(id, `${longest}y`)).toBe("long-link");
  expect(guides.links()[0]!.id).toBe(id);
});

it("says which cap a name or link is over, in each language", () => {
  const words = () => [refusalText("name"), refusalText("long-name"), refusalText("long-link")];
  expect(words()).toEqual([
    "A name can't be a link",
    "A name is at most 200 characters",
    "A link is at most 8,192 characters",
  ]);
  setLanguage({ locale: "nl-NL", formats: "nl-NL" });

  try {
    expect(words()).toEqual([
      "Een naam kan geen link zijn",
      "Een naam is hoogstens 200 tekens",
      "Een link is hoogstens 8.192 tekens",
    ]);
  } finally {
    setLanguage({ locale: "en-US", formats: "en-US" });
  }
});

describe("guides.json", () => {
  const FILE = "guides.json";
  const NEXT = "guides.json.next";
  const ASIDE = "guides.json.damaged";
  const RESET = "guides.json.reset";
  const LINK = "https://guide.test/epg?token=canary";
  let links = new Map<string, string>();

  beforeEach(() => {
    disk.files.clear();
    disk.refuse = null;
    links = new Map([["xmltv-kept", LINK]]);
  });

  const saved = (name = "Kept", link = LINK) =>
    JSON.stringify({
      version: 1,
      guides: [{ id: "xmltv-kept", origin: "https://guide.test", name, key: sha256Hex(link) }],
      mappings: { "xtream:a:1": "news.tv" },
      pendingSecrets: [],
    });

  /** The app's own guides over the files as they are, after a launch. */
  async function launch() {
    const owner = {
      configure: vi.fn(),
      attach: vi.fn(async () => {}),
      forget: vi.fn(async () => true),
      refresh: vi.fn(async () => {}),
    };

    const guides = createGuides(
      {
        read: async (id) => links.get(id) ?? null,
        write: async (id, link) => void links.set(id, link),
        remove: async (id) => void links.delete(id),
      },
      owner,
    );

    const restored = guides.load();
    await guides.restore();

    return { guides, owner, restored };
  }

  it.each([
    ["cut short", saved().slice(0, -12)],
    ["of another shape", saved().replace('"guides"', '"guidez"')],
    ["another build wrote", saved().replace('"version":1', '"version":2')],
    [
      "with a byte that isn't text in a guide's id",
      saved().replace(
        '"guides":[',
        `"guides":[{"id":"xmltv-${disk.notUtf8}","origin":"https://b.test","name":null,"key":"k"},`,
      ),
    ],
  ])("stays as it is, %s, until the viewer starts over", async (_, damaged) => {
    disk.files.set(FILE, damaged);
    const { guides, owner, restored } = await launch();
    expect(guides.health()).toBe("damaged");
    expect(restored).toEqual({ ids: [], kept: ["xmltv-"] });
    expect(await guides.add("https://new.test/epg")).toBe("saving");
    await guides.retry();
    expect(guides.health()).toBe("damaged");
    expect([...disk.files]).toEqual([[FILE, damaged]]);
    expect(links.size).toBe(1);

    disk.refuse = (operation) => operation === "write";
    expect(await guides.startOver()).toBe("saving");
    expect(guides.health()).toBe("damaged");
    expect([...disk.files]).toEqual([[FILE, damaged]]);

    disk.refuse = null;
    expect(await guides.startOver()).toBeNull();
    expect(guides.health()).toBe("ready");
    expect([...disk.files.keys()]).toEqual([FILE]);
    expect(JSON.parse(disk.files.get(FILE)!)).toEqual({
      version: 1,
      guides: [],
      mappings: {},
      pendingSecrets: [],
    });
    // The damaged file still named it: its saved programmes and link go too.
    expect(owner.forget).toHaveBeenCalledWith("xmltv-kept");
    expect(links.size).toBe(0);
    expect(await guides.add("https://new.test/epg", "New")).toBeNull();
    expect((await launch()).guides.links()).toMatchObject([{ name: "New" }]);
  });

  it("is read again on Retry once the disk lets it, and never starts over from that", async () => {
    disk.files.set(FILE, saved());
    disk.refuse = (operation) => operation === "read";
    const { guides, owner, restored } = await launch();
    expect(guides.health()).toBe("unreadable");
    expect(restored).toEqual({ ids: [], kept: ["xmltv-"] });
    expect(await guides.startOver()).toBeNull();
    await guides.retry();
    expect(guides.health()).toBe("unreadable");
    expect([...disk.files]).toEqual([[FILE, saved()]]);

    disk.refuse = null;
    await guides.retry();
    expect(guides.health()).toBe("ready");
    expect(guides.links()).toMatchObject([{ id: "xmltv-kept", name: "Kept", locked: false }]);
    expect(guides.mappings().get("xtream:a:1")).toBe("news.tv");
    expect(owner.attach).toHaveBeenCalledWith("xmltv-kept");
  });

  /** What startOver's disk refuses, and whether what was saved is back in place after it. */
  const refusals: [string, () => NonNullable<typeof disk.refuse>, boolean][] = [
    ["the write", () => (operation) => operation === "write", true],
    ["every move", () => (operation) => operation === "move", true],
    [
      "the move once, with nothing left at guides.json",
      () => {
        let refused = false;

        return (operation, _, to) =>
          !refused && operation.startsWith("move") && to === FILE && !disk.files.has(FILE)
            ? (refused = true)
            : false;
      },
      true,
    ],
    [
      "each move onto guides.json, with nothing left there",
      () => (operation, _, to) =>
        operation.startsWith("move") && to === FILE && !disk.files.has(FILE),
      false,
    ],
  ];

  const other = '{"guides":[{"id":"xmltv-other"}]}';

  const damages: [string, [string, string][]][] = [
    ["guides.json", [[FILE, saved().slice(0, -12)]]],
    ["a sole guides.json.next", [[NEXT, saved().slice(0, -12)]]],
    [
      "both files",
      [
        [FILE, saved().slice(0, -12)],
        [NEXT, other],
      ],
    ],
  ];

  it.each(
    damages.flatMap(([what, files]) =>
      refusals.map(([step, refuse, whole]) => ({ what, files, step, refuse, whole })),
    ),
  )("keeps a damaged $what when starting over fails at $step", async ({ files, refuse, whole }) => {
    for (const [name, text] of files) disk.files.set(name, text);
    const { guides } = await launch();
    disk.refuse = refuse();
    expect(await guides.startOver()).toBe("saving");
    expect(guides.health()).toBe("damaged");
    disk.refuse = null;

    if (whole) expect([...disk.files].toSorted()).toEqual(files.toSorted());
    else expect([...disk.files.values()]).toEqual(expect.arrayContaining(files.map(([, t]) => t)));

    // A relaunch neither takes the empty list nor forgets which guides were saved.
    const next = await launch();
    expect(next.guides.health()).toBe("damaged");
    expect(next.restored).toEqual({ ids: [], kept: ["xmltv-"] });
    expect(await next.guides.startOver()).toBeNull();
    expect(next.owner.forget.mock.calls.flat().toSorted()).toEqual(
      files.length > 1 ? ["xmltv-kept", "xmltv-other"] : ["xmltv-kept"],
    );
    expect([...disk.files.keys()]).toEqual([FILE]);
    expect((await launch()).guides.health()).toBe("ready");
  });

  it("doesn't give a later version's file up for an older guides.json.next", async () => {
    const later = '{"version":2,"guides":[{"id":"xmltv-later"}]}';
    disk.files.set(FILE, later);
    disk.files.set(NEXT, saved());
    const { guides, owner } = await launch();
    expect(guides.health()).toBe("damaged");
    expect(disk.files.get(FILE)).toBe(later);
    expect(await guides.startOver()).toBeNull();
    expect(owner.forget.mock.calls.flat()).toEqual(["xmltv-later", "xmltv-kept"]);
    expect([...disk.files.keys()]).toEqual([FILE]);
  });

  it("shows every guide's saved programmes on Retry, a locked one's too", async () => {
    const parsed = JSON.parse(saved());
    parsed.guides.push({ ...parsed.guides[0], id: "xmltv-locked", name: "Locked", key: "lost" });
    disk.files.set(FILE, JSON.stringify(parsed));
    const { native, control } = guideFixture();
    const generation = { id: "db", fetchedAt: Date.now(), until: Date.now() + 86_400_000 };

    for (const id of ["xmltv-kept", "xmltv-locked"])
      control.activations.set(id, { lease: id, generation });

    const owner = createGuide(
      () => native,
      Date.now,
      () => undefined,
    );

    const guides = createGuides(
      {
        read: async (id) => links.get(id) ?? null,
        write: async (id, link) => void links.set(id, link),
        remove: async (id) => void links.delete(id),
      },
      owner,
    );

    disk.refuse = (operation) => operation === "read";
    const { ids, kept } = guides.load();
    await owner.restore(ids, kept);
    await guides.restore();
    expect(owner.status("xmltv-locked").availability).toBe("unknown");

    disk.refuse = null;
    await guides.retry();
    await vi.waitFor(() =>
      expect(["xmltv-kept", "xmltv-locked"].map((id) => owner.status(id).availability)).toEqual([
        "available",
        "available",
      ]),
    );
    expect(guides.links()).toMatchObject([{ locked: false }, { locked: true }]);

    // Channels read from the locked one alone too.
    const channel = { id: "1", key: "xtream:a:1", title: "News" };
    owner.setPart({
      subscriptionId: "xtream:a",
      byId: new Map([["1", channel]]),
      guideIds: new Map(),
    });
    expect(await guides.remove("xmltv-kept")).toBeNull();
    control.query = async () => ({
      kind: "ok",
      value: { guideId: "news.tv", rows: [], more: false },
    });
    expect(await owner.preview(channel.key, "news.tv")).toMatchObject({ guide: "xmltv-locked" });
  });

  it.each([
    ["damaged", "{"],
    ["of another shape", "{}"],
    ["gone", null],
  ])("gives way to a whole guides.json.next when %s", async (_, main) => {
    if (main !== null) disk.files.set(FILE, main);
    disk.files.set(NEXT, saved());
    const { guides, restored } = await launch();
    expect(guides.health()).toBe("ready");
    expect(restored).toEqual({ ids: ["xmltv-kept"], kept: [] });
    expect(guides.links()).toMatchObject([{ name: "Kept", locked: false }]);

    // The write that would have replaced the only whole copy fails: it is still there.
    disk.refuse = (operation) => operation === "write";
    expect(await guides.map("xtream:a:1", null)).toBe("saving");
    disk.refuse = null;
    expect((await launch()).guides.links()).toMatchObject([{ name: "Kept" }]);
    expect(await guides.map("xtream:a:1", null)).toBeNull();
    expect([...disk.files.keys()]).toEqual([FILE]);
  });

  it("takes guides.json.next over what an earlier Start over left aside, and a save clears that", async () => {
    disk.files.set(ASIDE, '{"version":2,"guides":[{"id":"xmltv-later"}]}');
    disk.files.set(RESET, "{");
    disk.files.set(NEXT, saved());
    const { guides, restored } = await launch();
    expect(guides.health()).toBe("ready");
    expect(restored).toEqual({ ids: ["xmltv-kept"], kept: [] });
    expect(await guides.map("xtream:a:1", null)).toBeNull();
    expect([...disk.files.keys()]).toEqual([FILE]);
    expect((await launch()).guides.links()).toMatchObject([{ name: "Kept" }]);
  });

  it("keeps the only whole copy, set aside by an earlier build, when a write fails", async () => {
    disk.files.set(ASIDE, saved());
    const { guides } = await launch();
    disk.refuse = (operation) => operation === "write";
    expect(await guides.map("xtream:a:1", null)).toBe("saving");
    disk.refuse = null;
    expect((await launch()).guides.links()).toMatchObject([{ name: "Kept" }]);
  });

  it("is damaged when neither it nor guides.json.next is whole", async () => {
    disk.files.set(FILE, "{");
    disk.files.set(NEXT, saved().slice(0, -5));
    const { guides } = await launch();
    expect(guides.health()).toBe("damaged");
    expect(disk.files.get(FILE)).toBe("{");
    expect(disk.files.get(NEXT)).toBe(saved().slice(0, -5));
  });

  it("isn't damaged when guides.json.next, which might be whole, can't be read now", async () => {
    disk.files.set(FILE, "{");
    disk.files.set(NEXT, saved());
    disk.refuse = (operation, name) => operation === "read" && name === NEXT;
    expect((await launch()).guides.health()).toBe("unreadable");
  });

  it("keeps a guide saved with a longer name and link, and still replaces its link", async () => {
    const name = "n".repeat(300);
    const link = `https://guide.test/${"x".repeat(9000)}`;
    disk.files.set(FILE, saved(name, link));
    links = new Map();
    const { guides } = await launch();
    expect(guides.links()).toMatchObject([{ name, locked: true }]);
    // Its own link again isn't a new one, whether the Keystore lost it or not.
    expect(await guides.replace("xmltv-kept", link)).toBeNull();
    expect(guides.links()).toMatchObject([{ id: "xmltv-kept", name, locked: false }]);
    expect(await guides.replace("xmltv-kept", link)).toBeNull();
    expect(await guides.replace(guides.links()[0]!.id, "https://new.test/epg")).toBeNull();
    expect(guides.links()).toMatchObject([{ origin: "https://new.test", name, locked: false }]);
  });

  it("isn't written before it was looked at", async () => {
    disk.files.set(FILE, saved());
    const secrets = { read: async () => null, write: async () => {}, remove: async () => {} };

    const guides = createGuides(secrets, {
      configure: vi.fn(),
      attach: vi.fn(),
      forget: vi.fn(),
      refresh: vi.fn(),
    });

    expect(await guides.add("https://new.test/epg")).toBe("saving");
    expect(disk.files.get(FILE)).toBe(saved());
  });
});
