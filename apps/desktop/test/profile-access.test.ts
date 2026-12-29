// Main, personal PINs, the launch lock and profile pictures, through the real lifecycle handlers
// and IPC dispatch: every rule holds against direct calls, not only the window's controls.
import { describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { IpcMainInvokeEvent } from "electron";
import type { IpcInput, IpcMethod } from "@mrstreamer/contracts/ipc";
import type { Json } from "@mrstreamer/contracts/json";
import type { Result } from "@mrstreamer/contracts/errors";
import {
  DEFAULT_PROFILE_ID,
  type ActiveProfile,
  type LocalProfile,
  type ProfileRequest,
} from "@mrstreamer/contracts/profiles";
import { defined } from "@mrstreamer/core/defined";
import { mainLayer } from "../src/main/runtime.ts";
import { ProfileSessions } from "../src/main/services/profiles.ts";
import { profileHandlers } from "../src/main/handlers/profiles.ts";
import { viewingHandlers } from "../src/main/handlers/viewing.ts";
import { registerIpc, type IpcHandlers } from "../src/main/ipc.ts";
import { runtimeFor, tempDir, testConfig } from "./support.ts";

const boundary = vi.hoisted(
  () =>
    new Map<
      string,
      (
        event: IpcMainInvokeEvent,
        raw: Json | ProfileRequest<IpcInput<IpcMethod>> | undefined,
      ) => Promise<Result<unknown>>
    >(),
);

vi.mock("electron", () => ({
  ipcMain: {
    handle: (
      method: string,
      handler: (
        event: IpcMainInvokeEvent,
        raw: Json | ProfileRequest<IpcInput<IpcMethod>> | undefined,
      ) => Promise<Result<unknown>>,
    ) => boundary.set(method, handler),
  },
}));

const MAIN_ONLY = "Only the Main profile can do this.";
const PROFILE_PIN = "Profile PIN: enter the correct PIN.";
const HOUSEHOLD_PIN = "Kids policy: enter the correct PIN.";
const NOT_YOURS = "Only this profile can change its own settings.";
const STALE = "Viewing profile changed; retry this request.";

/** Starts the app on `dataDir` as a restart would, with the window's IPC registered. */
async function started(dataDir: string) {
  const app = runtimeFor(
    mainLayer({
      ...testConfig(dataDir),
      profiles: {
        consent: { read: Effect.succeed(true), write: () => Effect.void },
        stopInteractive: () => Effect.void,
      },
    }),
  );

  const sessions = await app.runPromise(ProfileSessions);

  registerIpc(
    app.runPromiseExit,
    profileHandlers({ profiles: sessions, sessions }) as IpcHandlers,
    () => true,
    {
      admit: sessions.admitFor,
      handlers: (admitted) =>
        viewingHandlers({
          viewing: admitted.services.viewing,
          settings: admitted.services.settings,
        }),
    },
  );
  const frame = { processId: 1, routingId: 1 };
  const event = { sender: { mainFrame: frame }, senderFrame: frame } as IpcMainInvokeEvent;
  const replies: unknown[] = [];

  const call = async <M extends IpcMethod>(
    owner: ActiveProfile,
    method: M,
    input: IpcInput<M>,
  ): Promise<Result<unknown>> => {
    const reply = await boundary.get(method)!(event, { __profile: owner, input });
    replies.push(reply);

    return reply;
  };

  /** The reply's value; fails the test with the refusal otherwise. */
  const value = async <M extends IpcMethod>(
    owner: ActiveProfile,
    method: M,
    input: IpcInput<M>,
  ) => {
    const reply = await call(owner, method, input);

    if (!reply.ok) throw new Error(`${method} refused: ${JSON.stringify(reply.error)}`);

    return reply.value;
  };

  /** The refusal's sentence, or "accepted". */
  const refusal = async <M extends IpcMethod>(
    owner: ActiveProfile,
    method: M,
    input: IpcInput<M>,
  ) => {
    const reply = await call(owner, method, input);

    return reply.ok ? "accepted" : "detail" in reply.error ? reply.error.detail : reply.error.kind;
  };

  const session = () => app.runPromise(sessions.session);
  const active = () => app.runPromise(sessions.active);

  const list = async () =>
    (await value(await active(), "profiles.list", undefined)) as LocalProfile[];

  return { app, sessions, call, value, refusal, session, active, list, replies };
}

function onDisk<A>(dataDir: string, use: (db: DatabaseSync) => A): A {
  const db = new DatabaseSync(join(dataDir, "mrstreamer.db"));

  try {
    return use(db);
  } finally {
    db.close();
  }
}

const named = (rows: readonly LocalProfile[], name: string) =>
  rows.find((row) => row.name === name)!;

describe("profile access", { timeout: 60_000 }, () => {
  it("keeps profiles, the household PIN and approvals through the upgrade that adds pictures and PINs", async () => {
    const dataDir = await tempDir();
    const earlier = await started(dataDir);
    const main = await earlier.active();

    const kid = (await earlier.value(main, "profiles.create", {
      name: "Kid",
      current: main,
      kids: true,
      newPin: "1234",
    })) as LocalProfile;

    await earlier.value(main, "profiles.create", { name: "Sam", current: main, pin: "1234" });
    const approved = [{ kind: "download" as const, id: "kept-1" }];
    await earlier.value(main, "profiles.setPolicy", {
      current: main,
      pin: "1234",
      profiles: [{ id: kid.id, approved }],
    });
    await earlier.app.dispose();
    // As the previous release leaves the registry: without the new columns.
    onDisk(dataDir, (db) =>
      db.exec(
        "alter table profiles drop column picture; alter table profiles drop column pin; alter table profiles drop column pin_salt; alter table profiles drop column require_pin",
      ),
    );

    const upgraded = await started(dataDir);

    expect(await upgraded.session()).toEqual({ owner: main, locked: false });
    expect(await upgraded.list()).toEqual([
      {
        id: DEFAULT_PROFILE_ID,
        name: "Default",
        deleting: false,
        kids: false,
        pin: false,
        requirePin: false,
      },
      { id: kid.id, name: "Kid", deleting: false, kids: true, pin: false, requirePin: false },
      expect.objectContaining({ name: "Sam", kids: false, pin: false, requirePin: false }),
    ]);
    expect(await upgraded.refusal(main, "profiles.policy", { current: main, pin: "0000" })).toBe(
      HOUSEHOLD_PIN,
    );
    expect(await upgraded.value(main, "profiles.policy", { current: main, pin: "1234" })).toEqual({
      protected: true,
      profiles: [{ id: kid.id, approved }],
    });
  });

  it.each(["pin = null", "pin = null, pin_salt = null", "require_pin = 2"])(
    "refuses personal reads until damaged PIN settings are repaired (%s)",
    async (damage) => {
      const dataDir = await tempDir();
      const first = await started(dataDir);
      const main = await first.active();

      await first.value(main, "profiles.edit", {
        id: main.id,
        current: main,
        newPin: "5678",
        requirePin: true,
      });
      await first.app.dispose();
      onDisk(dataDir, (db) => {
        db.exec("create table backup as select * from profiles");
        db.prepare(`update profiles set ${damage} where id = ?`).run(main.id);
      });

      const reopened = await started(dataDir);

      expect(await reopened.call(main, "viewing.get", undefined)).toMatchObject({ ok: false });
      expect(await reopened.call(main, "profiles.session", undefined)).toMatchObject({ ok: false });
      onDisk(dataDir, (db) =>
        db.exec(
          "update profiles set (pin, pin_salt, require_pin) = (select pin, pin_salt, require_pin from backup)",
        ),
      );
      expect(await reopened.session()).toEqual({ owner: main, locked: true });
      expect(
        await reopened.value(main, "profiles.switch", { current: main, id: main.id, pin: "5678" }),
      ).toEqual(main);
    },
  );

  it("saves a picture without touching restrictions, across a restart, and shows an unknown one as the initial", async () => {
    const dataDir = await tempDir();
    const first = await started(dataDir);
    const main = await first.active();

    const kid = (await first.value(main, "profiles.create", {
      name: "Kid",
      current: main,
      kids: true,
      newPin: "1234",
      picture: "owl",
    })) as LocalProfile;

    expect(kid).toMatchObject({ kids: true, picture: "owl", pin: false });
    expect(
      await first.value(main, "profiles.edit", {
        id: DEFAULT_PROFILE_ID,
        current: main,
        picture: "fox",
      }),
    ).toMatchObject({ id: DEFAULT_PROFILE_ID, picture: "fox" });

    // A kids viewer picks their own picture, and nothing about their restrictions moves.
    const kidVisit = (await first.value(main, "profiles.switch", {
      id: kid.id,
      current: main,
    })) as ActiveProfile;

    expect(
      await first.value(kidVisit, "profiles.edit", {
        id: kid.id,
        current: kidVisit,
        picture: "whale",
      }),
    ).toMatchObject({ id: kid.id, kids: true, picture: "whale" });
    expect(
      await first.refusal(kidVisit, "profiles.edit", {
        id: kid.id,
        current: kidVisit,
        requirePin: false,
      }),
    ).toBe("Kids policy: this content or action is not approved.");

    const back = (await first.value(kidVisit, "profiles.switch", {
      id: DEFAULT_PROFILE_ID,
      current: kidVisit,
      pin: "1234",
    })) as ActiveProfile;

    expect(await first.value(back, "profiles.policy", { current: back, pin: "1234" })).toEqual({
      protected: true,
      profiles: [{ id: kid.id, approved: [] }],
    });
    await first.app.dispose();

    const restarted = await started(dataDir);
    const now = await restarted.active();

    expect((await restarted.list()).map((row) => [row.name, row.picture])).toEqual([
      ["Default", "fox"],
      ["Kid", "whale"],
    ]);
    expect(
      await restarted.value(now, "profiles.edit", {
        id: DEFAULT_PROFILE_ID,
        current: now,
        picture: null,
      }),
    ).not.toHaveProperty("picture");
    onDisk(dataDir, (db) =>
      db.prepare("update profiles set picture = 'unicorn' where id = ?").run(kid.id),
    );
    expect(named(await restarted.list(), "Kid")).not.toHaveProperty("picture");
  });

  it("creates a kids profile and its approvals in one write, so a failed save leaves no profile and a retry works", async () => {
    const dataDir = await tempDir();
    const app = await started(dataDir);
    const main = await app.active();

    // No household PIN yet: a kids profile needs its first one.
    expect(
      await app.refusal(main, "profiles.create", { name: "Kid", current: main, kids: true }),
    ).toBe(HOUSEHOLD_PIN);
    onDisk(dataDir, (db) =>
      db.exec(
        "CREATE TRIGGER refuse_kids_policy BEFORE UPDATE ON kids_policy BEGIN SELECT RAISE(FAIL, 'refused'); END",
      ),
    );
    expect(
      await app.refusal(main, "profiles.create", {
        name: "Kid",
        current: main,
        kids: true,
        newPin: "1234",
      }),
    ).not.toBe("accepted");
    expect((await app.list()).map((row) => row.name)).toEqual(["Default"]);
    expect(onDisk(dataDir, (db) => db.prepare("select count(*) as n from profiles").get())).toEqual(
      { n: 1 },
    );
    expect(await app.value(main, "profiles.policy", { current: main })).toEqual({
      protected: false,
      profiles: [],
    });

    onDisk(dataDir, (db) => db.exec("DROP TRIGGER refuse_kids_policy"));

    const kid = (await app.value(main, "profiles.create", {
      name: "Kid",
      current: main,
      kids: true,
      newPin: "1234",
    })) as LocalProfile;

    expect(await app.list()).toEqual([
      expect.objectContaining({ name: "Default", kids: false }),
      expect.objectContaining({ id: kid.id, name: "Kid", kids: true }),
    ]);
    expect(await app.value(main, "profiles.policy", { current: main, pin: "1234" })).toEqual({
      protected: true,
      profiles: [{ id: kid.id, approved: [] }],
    });
  });

  it("lets only the active, unlocked Main profile add, delete and restrict people, whatever PIN is known", async () => {
    const dataDir = await tempDir();
    const app = await started(dataDir);
    const main = await app.active();

    const kid = (await app.value(main, "profiles.create", {
      name: "Kid",
      current: main,
      kids: true,
      newPin: "1234",
    })) as LocalProfile;

    const sam = (await app.value(main, "profiles.create", {
      name: "Sam",
      current: main,
      pin: "1234",
    })) as LocalProfile;

    const samVisit = (await app.value(main, "profiles.switch", {
      id: sam.id,
      current: main,
    })) as ActiveProfile;

    expect(
      await app.refusal(samVisit, "profiles.create", {
        name: "Extra",
        current: samVisit,
        pin: "1234",
      }),
    ).toBe(MAIN_ONLY);
    expect(
      await app.refusal(samVisit, "profiles.remove", {
        id: kid.id,
        current: samVisit,
        pin: "1234",
      }),
    ).toBe(MAIN_ONLY);
    expect(await app.refusal(samVisit, "profiles.policy", { current: samVisit, pin: "1234" })).toBe(
      MAIN_ONLY,
    );
    expect(
      await app.refusal(samVisit, "profiles.setPolicy", {
        current: samVisit,
        pin: "1234",
        profiles: [],
      }),
    ).toBe(MAIN_ONLY);
    expect(
      await app.refusal(samVisit, "profiles.edit", {
        id: kid.id,
        current: samVisit,
        pin: "1234",
        newPin: "9999",
      }),
    ).toBe(MAIN_ONLY);
    expect((await app.list()).map((row) => row.name)).toEqual(["Default", "Kid", "Sam"]);

    const mainVisit = (await app.value(samVisit, "profiles.switch", {
      id: DEFAULT_PROFILE_ID,
      current: samVisit,
    })) as ActiveProfile;

    expect(
      await app.refusal(mainVisit, "profiles.remove", {
        id: DEFAULT_PROFILE_ID,
        current: mainVisit,
        pin: "1234",
      }),
    ).not.toBe("accepted");
    expect(
      await app.refusal(mainVisit, "profiles.remove", {
        id: sam.id,
        current: mainVisit,
        pin: "0000",
      }),
    ).toBe(HOUSEHOLD_PIN);
    expect(
      await app.value(mainVisit, "profiles.remove", {
        id: sam.id,
        current: mainVisit,
        pin: "1234",
      }),
    ).toBe(null);
    expect((await app.list()).map((row) => row.name)).toEqual(["Default", "Kid"]);
  });

  it("starts a viewer who asks for their PIN locked on every launch, until their own PIN unlocks the visit", async () => {
    const dataDir = await tempDir();
    const first = await started(dataDir);
    const main = await first.active();

    const sam = (await first.value(main, "profiles.create", {
      name: "Sam",
      current: main,
    })) as LocalProfile;

    await first.value(main, "profiles.edit", {
      id: DEFAULT_PROFILE_ID,
      current: main,
      newPin: "5678",
      requirePin: true,
    });
    // Setting it up doesn't lock the visit that did so.
    expect(await first.session()).toEqual({ owner: main, locked: false });
    await first.app.dispose();

    const locked = await started(dataDir);

    expect(await locked.session()).toEqual({ owner: main, locked: true });
    expect(await locked.refusal(main, "viewing.get", undefined)).toBe(PROFILE_PIN);
    expect((await locked.app.runPromiseExit(locked.sessions.visibility))._tag).toBe("Failure");
    expect(await locked.refusal(main, "profiles.create", { name: "Extra", current: main })).toBe(
      MAIN_ONLY,
    );
    expect(await locked.refusal(main, "profiles.policy", { current: main })).toBe(MAIN_ONLY);
    expect(
      await locked.refusal(main, "profiles.edit", {
        id: DEFAULT_PROFILE_ID,
        current: main,
        picture: "fox",
      }),
    ).toBe(PROFILE_PIN);

    // A cancelled prompt sends no PIN; a wrong one is refused. Both leave the run locked.
    expect(
      await locked.refusal(main, "profiles.switch", { id: DEFAULT_PROFILE_ID, current: main }),
    ).toBe(PROFILE_PIN);
    expect(
      await locked.refusal(main, "profiles.switch", {
        id: DEFAULT_PROFILE_ID,
        current: main,
        pin: "0000",
      }),
    ).toBe(PROFILE_PIN);
    expect(await locked.session()).toEqual({ owner: main, locked: true });
    expect(await locked.refusal(main, "viewing.get", undefined)).toBe(PROFILE_PIN);

    expect(
      await locked.value(main, "profiles.switch", {
        id: DEFAULT_PROFILE_ID,
        current: main,
        pin: "5678",
      }),
    ).toEqual(main);
    expect(await locked.session()).toEqual({ owner: main, locked: false });
    expect(await locked.call(main, "viewing.get", undefined)).toMatchObject({ ok: true });
    expect((await locked.app.runPromiseExit(locked.sessions.visibility))._tag).toBe("Success");

    // Unlocked holds for this visit only: coming back asks again.
    const samVisit = (await locked.value(main, "profiles.switch", {
      id: sam.id,
      current: main,
    })) as ActiveProfile;

    expect(
      await locked.refusal(samVisit, "profiles.switch", {
        id: DEFAULT_PROFILE_ID,
        current: samVisit,
      }),
    ).toBe(PROFILE_PIN);

    const again = (await locked.value(samVisit, "profiles.switch", {
      id: DEFAULT_PROFILE_ID,
      current: samVisit,
      pin: "5678",
    })) as ActiveProfile;

    expect(await locked.session()).toEqual({ owner: again, locked: false });
    await locked.app.dispose();

    const relaunched = await started(dataDir);
    expect(await relaunched.session()).toEqual({ owner: again, locked: true });

    // Leaving a locked viewer for an unprotected one goes straight in.
    const out = (await relaunched.value(again, "profiles.switch", {
      id: sam.id,
      current: again,
    })) as ActiveProfile;

    expect(await relaunched.session()).toEqual({ owner: out, locked: false });
  });

  it("asks one PIN to leave kids: the adult's own PIN when they have one, otherwise the household PIN", async () => {
    const dataDir = await tempDir();
    const app = await started(dataDir);
    let visit = await app.active();

    const kid = (await app.value(visit, "profiles.create", {
      name: "Kid",
      current: visit,
      kids: true,
      newPin: "1234",
    })) as LocalProfile;

    const sam = (await app.value(visit, "profiles.create", {
      name: "Sam",
      current: visit,
      pin: "1234",
    })) as LocalProfile;

    const alex = (await app.value(visit, "profiles.create", {
      name: "Alex",
      current: visit,
      pin: "1234",
    })) as LocalProfile;

    const go = async (id: string, pin?: string) => {
      visit = (await app.value(visit, "profiles.switch", {
        id,
        current: visit,
        ...defined({ pin }),
      })) as ActiveProfile;
    };

    // Sam has a personal PIN without asking for it on ordinary entry.
    await go(sam.id);
    await app.value(visit, "profiles.edit", { id: sam.id, current: visit, newPin: "2468" });
    await go(kid.id);

    expect(await app.refusal(visit, "profiles.switch", { id: sam.id, current: visit })).toBe(
      PROFILE_PIN,
    );
    expect(
      await app.refusal(visit, "profiles.switch", { id: sam.id, current: visit, pin: "1234" }),
    ).toBe(PROFILE_PIN);
    await go(sam.id, "2468");
    await go(kid.id);
    expect(
      await app.refusal(visit, "profiles.switch", { id: alex.id, current: visit, pin: "2468" }),
    ).toBe(HOUSEHOLD_PIN);
    await go(alex.id, "1234");
    await go(kid.id);
    expect(
      await app.refusal(visit, "profiles.switch", {
        id: DEFAULT_PROFILE_ID,
        current: visit,
        pin: "0000",
      }),
    ).toBe(HOUSEHOLD_PIN);
    await go(DEFAULT_PROFILE_ID, "1234");

    // An adult who asks for their PIN needs it from anyone, and only it.
    await go(sam.id);
    await app.value(visit, "profiles.edit", { id: sam.id, current: visit, requirePin: true });
    await go(DEFAULT_PROFILE_ID);
    expect(await app.refusal(visit, "profiles.switch", { id: sam.id, current: visit })).toBe(
      PROFILE_PIN,
    );
    expect(
      await app.refusal(visit, "profiles.switch", { id: sam.id, current: visit, pin: "1234" }),
    ).toBe(PROFILE_PIN);
    await go(sam.id, "2468");
    expect((await app.session()).owner).toEqual(visit);
  });

  it("lets viewers manage their own PIN with proof, Main a kids PIN with the household PIN, and nobody another adult", async () => {
    const dataDir = await tempDir();
    const app = await started(dataDir);
    let visit = await app.active();

    const kid = (await app.value(visit, "profiles.create", {
      name: "Kid",
      current: visit,
      kids: true,
      newPin: "1234",
    })) as LocalProfile;

    const sam = (await app.value(visit, "profiles.create", {
      name: "Sam",
      current: visit,
      pin: "1234",
    })) as LocalProfile;

    const edit = (input: Omit<IpcInput<"profiles.edit">, "current">) =>
      app.refusal(visit, "profiles.edit", { ...input, current: visit });

    expect(await edit({ id: sam.id, picture: "fox" })).toBe(NOT_YOURS);
    expect(await edit({ id: sam.id, newPin: "9999", pin: "1234" })).toBe(NOT_YOURS);
    expect(await edit({ id: kid.id, picture: "fox" })).toBe(NOT_YOURS);

    // Main sets a kids profile's PIN with the household PIN.
    expect(await edit({ id: kid.id, newPin: "1111", requirePin: true })).toBe(HOUSEHOLD_PIN);
    expect(await edit({ id: kid.id, newPin: "1111", requirePin: true, pin: "0000" })).toBe(
      HOUSEHOLD_PIN,
    );
    expect(await edit({ id: kid.id, newPin: "1111", requirePin: true, pin: "1234" })).toBe(
      "accepted",
    );
    expect(named(await app.list(), "Kid")).toMatchObject({
      kids: true,
      pin: true,
      requirePin: true,
    });
    expect(await app.refusal(visit, "profiles.switch", { id: kid.id, current: visit })).toBe(
      PROFILE_PIN,
    );

    // Own PIN: a first one needs no proof; asking for it needs one; changes need the current one.
    expect(await edit({ id: DEFAULT_PROFILE_ID, requirePin: true })).toBe(PROFILE_PIN);
    expect(await edit({ id: DEFAULT_PROFILE_ID, newPin: "12" })).toBe(PROFILE_PIN);
    expect(await edit({ id: DEFAULT_PROFILE_ID, newPin: "5678", requirePin: true })).toBe(
      "accepted",
    );
    expect(await edit({ id: DEFAULT_PROFILE_ID, newPin: "9999" })).toBe(PROFILE_PIN);
    expect(await edit({ id: DEFAULT_PROFILE_ID, newPin: "9999", pin: "1234" })).toBe(PROFILE_PIN);
    expect(await edit({ id: DEFAULT_PROFILE_ID, requirePin: false })).toBe(PROFILE_PIN);
    expect(await edit({ id: DEFAULT_PROFILE_ID, newPin: null })).toBe(PROFILE_PIN);
    expect(
      await edit({ id: DEFAULT_PROFILE_ID, newPin: null, requirePin: true, pin: "5678" }),
    ).toBe(PROFILE_PIN);
    expect(await edit({ id: DEFAULT_PROFILE_ID, newPin: "9999", pin: "5678" })).toBe("accepted");
    expect(named(await app.list(), "Default")).toMatchObject({ pin: true, requirePin: true });

    // A refused write keeps the row as it was.
    onDisk(dataDir, (db) =>
      db.exec(
        "CREATE TRIGGER refuse_profiles BEFORE UPDATE ON profiles BEGIN SELECT RAISE(FAIL, 'refused'); END",
      ),
    );
    expect(await edit({ id: DEFAULT_PROFILE_ID, newPin: null, pin: "9999" })).not.toBe("accepted");
    onDisk(dataDir, (db) => db.exec("DROP TRIGGER refuse_profiles"));
    expect(named(await app.list(), "Default")).toMatchObject({ pin: true, requirePin: true });

    expect(await edit({ id: DEFAULT_PROFILE_ID, newPin: null, pin: "9999" })).toBe("accepted");
    expect(named(await app.list(), "Default")).toMatchObject({ pin: false, requirePin: false });

    // The kids viewer may not relax how their profile opens.
    visit = (await app.value(visit, "profiles.switch", {
      id: kid.id,
      current: visit,
      pin: "1111",
    })) as ActiveProfile;
    expect(await edit({ id: kid.id, requirePin: false, pin: "1111" })).toBe(
      "Kids policy: this content or action is not approved.",
    );
    expect(await edit({ id: kid.id, newPin: null, pin: "1111" })).toBe(
      "Kids policy: this content or action is not approved.",
    );

    // Every PIN has its own salt, and no reply carries a PIN, hash or salt.
    const stored = onDisk(dataDir, (db) =>
      db.prepare("select pin, pin_salt from profiles where pin is not null").all(),
    );

    visit = (await app.value(visit, "profiles.switch", {
      id: sam.id,
      current: visit,
      pin: "1234",
    })) as ActiveProfile;
    await app.value(visit, "profiles.edit", { id: sam.id, current: visit, newPin: "1111" });

    const salts = onDisk(dataDir, (db) =>
      db.prepare("select pin, pin_salt from profiles where pin is not null").all(),
    );

    expect(new Set(salts.map((row) => row["pin_salt"])).size).toBe(salts.length);
    expect(new Set(salts.map((row) => row["pin"])).size).toBe(salts.length);
    const replies = JSON.stringify(app.replies);

    for (const row of [...stored, ...salts]) {
      expect(replies).not.toContain(String(row["pin"]));
      expect(replies).not.toContain(String(row["pin_salt"]));
    }

    // A profile's random id or a time in milliseconds can hold a PIN's digits by chance.
    const said = replies
      .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "id")
      .replace(/(?<!\d)1\d{12}(?!\d)/g, "time");

    for (const pin of ["1234", "1111", "5678", "9999"]) expect(said).not.toContain(pin);
  });

  it("refuses every lifecycle command from an earlier visit", async () => {
    const dataDir = await tempDir();
    const app = await started(dataDir);
    const earlier = await app.active();

    const sam = (await app.value(earlier, "profiles.create", {
      name: "Sam",
      current: earlier,
    })) as LocalProfile;

    const away = (await app.value(earlier, "profiles.switch", {
      id: sam.id,
      current: earlier,
    })) as ActiveProfile;

    const now = (await app.value(away, "profiles.switch", {
      id: DEFAULT_PROFILE_ID,
      current: away,
    })) as ActiveProfile;

    expect(now).toEqual({ id: DEFAULT_PROFILE_ID, revision: earlier.revision + 2 });
    expect(await app.refusal(earlier, "profiles.create", { name: "Late", current: earlier })).toBe(
      STALE,
    );
    expect(
      await app.refusal(earlier, "profiles.edit", {
        id: DEFAULT_PROFILE_ID,
        current: earlier,
        newPin: "1234",
      }),
    ).toBe(STALE);
    expect(await app.refusal(earlier, "profiles.switch", { id: sam.id, current: earlier })).toBe(
      STALE,
    );
    expect(await app.refusal(earlier, "profiles.remove", { id: sam.id, current: earlier })).toBe(
      STALE,
    );
    expect(await app.refusal(earlier, "profiles.policy", { current: earlier })).toBe(STALE);
    expect(
      await app.refusal(earlier, "profiles.setPolicy", {
        current: earlier,
        newPin: "1234",
        profiles: [],
      }),
    ).toBe(STALE);
    expect(named(await app.list(), "Default")).toMatchObject({ pin: false });
    expect((await app.list()).map((row) => row.name)).toEqual(["Default", "Sam"]);
    expect(await app.session()).toEqual({ owner: now, locked: false });
  });
});
