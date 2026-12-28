import {
  indexCatalogue,
  searchPage,
  type CatalogueSource,
} from "@mrstreamer/core/ondemand/catalogue";
import { factsOf, titleOf, type SavedMember } from "@mrstreamer/core/ondemand/watchlist";
import { xtreamProvider } from "@mrstreamer/core/xtream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeProvider } from "../../desktop/test/fake-provider.ts";
import { browseControls, browseTitles } from "../scripts/browse-profile.ts";

// The simulator fixture's browse profile (scripts/fixture-server.ts, FIXTURE_PROFILE=browse) as
// the app reads it: both providers' lists over HTTP, through core's catalogue, Search and the
// watchlist's identity, with the profile's controls changing what the panels answer.

type Controls = ReturnType<typeof browseControls>;

/** A provider as the fixture server starts it with the profile, and its controls. */
async function start(second: boolean) {
  const login = { username: "fixture", password: second ? "second-pass" : "fixture-pass" };

  const provider = await startFakeProvider({
    ...login,
    second,
    titlesOf: (built) => browseTitles(built, second),
  });

  return { provider, controls: browseControls(provider, second), login };
}

/** Answers a control route the way the fixture server's control port does. */
function control(controls: Controls, route: string) {
  const answered = controls.control("POST", new URL(route, "http://control.test"));

  if (!answered) throw new Error(`no route ${route}`);

  return answered;
}

describe("the browse profile", () => {
  let first: Awaited<ReturnType<typeof start>>;
  let second: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    [first, second] = await Promise.all([start(false), start(true)]);
  });
  afterAll(async () => {
    for (const each of [first, second]) {
      each.controls.stop();
      await each.provider.close();
    }
  });

  /** Both providers' lists as the app reads them now. */
  async function lists(): Promise<CatalogueSource[]> {
    return Promise.all(
      (
        [
          ["alpha", first],
          ["beta", second],
        ] as const
      ).map(async ([subscriptionId, { provider, login }]) => ({
        subscriptionId,
        catalogue: await xtreamProvider(
          { server: provider.url, ...login },
          { userAgent: "fixture" },
        ).onDemandCatalogue(),
      })),
    );
  }

  it("keeps a saved shared title through the other provider when its first member goes", async () => {
    const { shared, unrelated } = first.controls.declared;

    if (!unrelated) throw new Error("the first provider declares the unrelated title");
    const beta = second.controls.declared.shared.id;

    /** What Search finds for the name, by TMDB id, with each one's versions. */
    const read = async () => {
      const catalogue = indexCatalogue(await lists(), "en");
      const found = searchPage(catalogue, "movie", "Quiet Lighthouse").titles;

      const versions = Object.fromEntries(
        found.map((title) => [
          title.tmdbId,
          title.versions.map((version) => `${version.subscriptionId}:${version.id}`).toSorted(),
        ]),
      );

      return { catalogue, found, versions };
    };

    const before = await read();
    // One title with a version from each provider, and an unrelated one of the same name.
    expect(before.versions).toEqual({
      [shared.tmdb]: [`alpha:${shared.id}`, `beta:${beta}`],
      [unrelated.tmdb]: [`alpha:${unrelated.id}`],
    });
    const title = before.found.find((each) => each.tmdbId === shared.tmdb)!;

    const saved: SavedMember = {
      ...factsOf(title, "alpha"),
      id: "saved",
      savedAt: 1,
      sequence: 1,
      subscriptionId: "alpha",
    };

    // A successful refresh without the first provider's member: the second's version remains.
    expect(control(first.controls, "/shared?listed=false").body).toMatchObject({
      sharedListed: false,
    });
    const gone = await read();
    expect(gone.versions).toEqual({
      [shared.tmdb]: [`beta:${beta}`],
      [unrelated.tmdb]: [`alpha:${unrelated.id}`],
    });
    expect(titleOf(gone.catalogue, saved)?.key).toBe(title.key);

    // Gone from both, it is unlisted, and back when they list it again.
    control(second.controls, "/shared?listed=false");
    expect(titleOf((await read()).catalogue, saved)).toBeNull();
    control(first.controls, "/shared?listed=true");
    control(second.controls, "/shared?listed=true");
    expect((await read()).versions).toEqual(before.versions);

    // A failed refresh says nothing of it: reading fails, rather than answering lists without it.
    first.provider.failTitles(503);

    try {
      await expect(lists()).rejects.toThrow();
    } finally {
      first.provider.failTitles(null);
    }

    expect(control(first.controls, "/shared?listed=maybe").status).toBe(400);
  });
});
