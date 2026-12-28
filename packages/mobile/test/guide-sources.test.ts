import type { Json } from "@mrstreamer/contracts/json";
import { sha256Hex } from "@mrstreamer/core/sha256";
import { expect, it, vi } from "vitest";
import type { GuideOrigin } from "../guide/guide.ts";
import { createGuides, GUIDES_FILE, isGuidesFile, type GuidesPlatform } from "../guide/sources.ts";

// The added guides both mobile apps keep. Each app's own suite proves its storage and secrets;
// these hold what an update must find as an earlier build left it.

class Damaged extends Error {
  readonly text: string;
  constructor(text: string) {
    super("damaged");
    this.text = text;
  }
}

function phone(saved: Json) {
  let origins: ReadonlyMap<string, GuideOrigin | undefined> = new Map();
  const written: Json[] = [];
  const links = new Map<string, string>();

  const secrets = {
    read: vi.fn(async (id: string) => links.get(id) ?? null),
    write: vi.fn(async (id: string, link: string) => void links.set(id, link)),
    remove: vi.fn(async (id: string) => void links.delete(id)),
  };

  const owner = {
    configure: vi.fn<GuidesPlatform["owner"]["configure"]>((guides) => {
      origins = guides;
    }),
    attach: vi.fn(async () => {}),
    forget: vi.fn(async () => true),
    refresh: vi.fn(async () => {}),
  };

  const guides = createGuides({
    secrets,
    owner,
    read: () => saved,
    write: (value) => void written.push(JSON.parse(JSON.stringify(value))),
    DamagedJson: Damaged,
    now: () => 0,
    userAgent: "MrStreamer/1.2.3 (Phone)",
    playlistSecrets: () => ["known"],
    playlistUncertain: () => ["maybe"],
    useStore: (source) => source.get(),
  });

  return { guides, secrets, owner, links, written, origin: (id: string) => origins.get(id) };
}

const link = "https://epg.example.com:8443/guide.xml?key=k1";

/** guides.json as every build so far writes it. */
const file = {
  version: 1,
  guides: [
    {
      id: "xmltv-m1",
      origin: "https://epg.example.com:8443",
      name: null,
      key: sha256Hex(new URL(link).href),
    },
  ],
  mappings: { "home:7": "bbc2.uk" },
  pendingSecrets: [],
};

it("reads an earlier build's guides, links and mappings, and writes nothing over them", async () => {
  expect(GUIDES_FILE).toBe("guides.json");
  expect(isGuidesFile(file)).toBe(true);
  const { guides, secrets, owner, links, written, origin } = phone(file);
  links.set("xmltv-m1", link);

  expect(guides.load()).toEqual({ ids: ["xmltv-m1"], kept: [] });
  await guides.restore();

  expect(guides.links()).toEqual([
    { id: "xmltv-m1", origin: "https://epg.example.com:8443", name: null, locked: false },
  ]);
  expect(guides.mappings()).toEqual(new Map([["home:7", "bbc2.uk"]]));
  expect(owner.attach).toHaveBeenCalledWith("xmltv-m1");
  expect(written).toEqual([]);
  expect(secrets.write).not.toHaveBeenCalled();
  expect(secrets.remove).not.toHaveBeenCalled();

  expect(origin("xmltv-m1")).toMatchObject({ login: ["known", link], uncertain: ["maybe"] });
  await expect(origin("xmltv-m1")?.provider.liveGuideRequest?.()).resolves.toEqual({
    kind: "request",
    url: link,
    headers: { "User-Agent": "MrStreamer/1.2.3 (Phone)" },
  });
});

it("writes an added guide in the shape an earlier build reads, its link apart from it", async () => {
  const { guides, links, written } = phone(null);
  guides.load();
  await expect(guides.add(link)).resolves.toBeNull();
  await expect(guides.map("home:7", "bbc2.uk")).resolves.toBeNull();

  const id = "xmltv-0";
  expect(written.at(-1)).toEqual({ ...file, guides: [{ ...file.guides[0], id }] });
  expect(JSON.stringify(written)).not.toContain("k1");
  expect(links).toEqual(new Map([[id, link]]));
});

it("tells the app's own damaged file, or one no build wrote, from one it can't read now", () => {
  const health = (read: () => Json) => {
    const { owner, secrets } = phone(null);

    const guides = createGuides({
      secrets,
      owner,
      read,
      write: () => {},
      DamagedJson: Damaged,
      now: () => 0,
      userAgent: "",
      playlistSecrets: () => [],
      playlistUncertain: () => [],
      useStore: (source) => source.get(),
    });

    guides.load();

    return guides.health();
  };

  const throwing = (cause: Error) => () => {
    throw cause;
  };

  expect(health(throwing(new Damaged("xmltv-m1")))).toBe("damaged");
  expect(health(() => ({ version: 1 }))).toBe("damaged");
  expect(health(throwing(new Error("disk")))).toBe("unreadable");
});
