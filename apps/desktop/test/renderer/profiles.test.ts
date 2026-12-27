// @vitest-environment happy-dom
import { ipc, SAVED } from "./support.ts";
import { browseResult } from "./browse-support.ts";
import { onlineManager, QueryClient } from "@tanstack/react-query";
import { desktopQueryClient } from "../../src/renderer/src/lib/query-client.ts";
import { act, createElement } from "react";
import { queryView } from "./mount.ts";
import { t, translate } from "@mrstreamer/core/i18n";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { defined } from "@mrstreamer/core/defined";
import type { ActiveProfile, LocalProfile } from "@mrstreamer/contracts/profiles";
import type { InterfaceLanguage } from "@mrstreamer/contracts/language";
import type { OutputStatus } from "@mrstreamer/contracts/output";
import type { DownloadList } from "@mrstreamer/contracts/downloads";
import { defaultPreferences } from "@mrstreamer/contracts/preferences";
import {
  call,
  callForProfile,
  selectProfileOwner,
  profileOwner,
} from "../../src/renderer/src/lib/ipc.ts";
import {
  acceptPreferences,
  currentPreferences,
  syncPreferences,
} from "../../src/renderer/src/lib/preferences.ts";
import { keepViewing, queries, rosterOf } from "../../src/renderer/src/lib/queries.ts";
import { downloadsQuery, syncDownloads } from "../../src/renderer/src/lib/downloads.ts";
import { outputs } from "../../src/renderer/src/player/output.ts";
import {
  applyLanguage,
  changeLanguage,
  loadLanguage,
} from "../../src/renderer/src/app/language.ts";
import {
  createProfile,
  editProfile,
  removeProfile,
  profileListQuery,
  profileStatus,
  switchProfile,
  syncProfiles,
} from "../../src/renderer/src/features/profiles/profiles.ts";
import { ProfileMenu } from "../../src/renderer/src/features/profiles/ProfileMenu.tsx";
import { App } from "../../src/renderer/src/app/App.tsx";
import { TooltipProvider } from "../../src/renderer/src/components/ui/tooltip.tsx";
import { titlePlayer } from "../../src/renderer/src/player/title-player.ts";
import { player } from "../../src/renderer/src/player/player.ts";
import { useUi } from "../../src/renderer/src/app/ui-store.ts";

const A: ActiveProfile = { id: "default", revision: 1 };
const B: ActiveProfile = { id: "b", revision: 2 };
const AGAIN: ActiveProfile = { id: "default", revision: 3 };

const english: InterfaceLanguage = {
  choice: "system",
  system: "en-US",
  locale: "en-US",
  formats: "en-US",
};

const dutch: InterfaceLanguage = {
  choice: "nl-NL",
  system: "en-US",
  locale: "nl-NL",
  formats: "nl-NL",
};

const german: InterfaceLanguage = {
  choice: "de-DE",
  system: "en-US",
  locale: "de-DE",
  formats: "de-DE",
};

const local = (owner: ActiveProfile): OutputStatus => ({
  owner,
  offers: [],
  airplayRoutes: null,
  scanning: false,
  receivers: [],
  output: { kind: "local" },
});

const viewing = (sequence: number) => ({
  sequence,
  favourites: [],
  recent: [],
  continueWatching: [],
  marked: [],
});

let client: QueryClient;
let stop = () => {};

beforeEach(() => {
  ipc.reset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  applyLanguage(english);
});

afterEach(() => {
  stop();
  stop = () => {};

  titlePlayer.close();
  player.reset();
  client.clear();
  vi.restoreAllMocks();
  applyLanguage(english);
});

it("refuses an old read and a deferred command after switching away and back to the same source IDs", async () => {
  selectProfileOwner(A);
  const held = ipc.hold("viewing.get");
  const pending = call("viewing.get");

  const refused = expect(pending).rejects.toMatchObject({
    error: { kind: "unexpected", detail: "Viewing profile changed. Try again." },
  });

  selectProfileOwner(B);
  selectProfileOwner(AGAIN);
  held.resolve(viewing(999));
  await refused;
  await expect(
    callForProfile(A, "viewing.setFavourite", {
      commandId: "same-command",
      channel: { subscriptionId: SAVED.id, id: "same" },
      favourite: true,
    }),
  ).rejects.toMatchObject({
    error: { kind: "unexpected", detail: "Viewing profile changed. Try again." },
  });
  expect(ipc.argsOf("viewing.setFavourite")).toEqual([]);
  ipc.always("viewing.get", viewing(3));
  expect(await call("viewing.get")).toEqual(viewing(3));
});

it("keeps settled old viewing and preferences replies out of the new viewer's cache", async () => {
  selectProfileOwner(A);
  ipc.always("viewing.get", viewing(999));
  const oldViewing = await call("viewing.get");
  const oldPreferences = await call("preferences.get");
  selectProfileOwner(B);
  selectProfileOwner(AGAIN);
  client.setQueryData(queries.subscriptions().queryKey, [SAVED]);
  const latest = viewing(3);
  client.setQueryData(queries.viewing().queryKey, latest);
  keepViewing(client, oldViewing, rosterOf(client));
  expect(client.getQueryData(queries.viewing().queryKey)).toEqual(latest);
  expect(() => acceptPreferences(client, oldPreferences)).toThrow("Viewing profile changed");
  stop = syncPreferences(client, () => {});
  ipc.emit("profiles.preferencesChanged", {
    owner: A,
    snapshot: { revision: 999, preferences: { ...defaultPreferences, volume: 0.1 } },
  });
  expect(currentPreferences(client)).toBeUndefined();
  ipc.emit("preferences.changed", { revision: 999, preferences: defaultPreferences });
  expect(currentPreferences(client)).toBeUndefined();
  ipc.emit("profiles.preferencesChanged", {
    owner: AGAIN,
    snapshot: { revision: 1, preferences: { ...defaultPreferences, volume: 0.7 } },
  });
  expect(currentPreferences(client)?.volume).toBe(0.7);
});

it("accepts download progress and output events only from the current revision, including away and back", () => {
  selectProfileOwner(A);
  selectProfileOwner(B);
  selectProfileOwner(AGAIN);
  stop = syncDownloads(client);

  const current: DownloadList = {
    profile: AGAIN,
    items: [],
    series: {},
    bytes: 30,
    free: 70,
    ended: 0,
  };

  ipc.emit("downloads.changed", current);
  ipc.emit("downloads.changed", { ...current, profile: A, bytes: 999 });
  ipc.emit("downloads.changed", { items: [], series: {}, bytes: 888, free: 70, ended: 0 });
  expect(client.getQueryData(downloadsQuery().queryKey)).toEqual(current);
  outputs.clearForProfile(AGAIN);
  ipc.emit("output.changed", { ...local(A), scanning: true });
  ipc.emit("output.changed", {
    offers: [],
    airplayRoutes: null,
    scanning: true,
    receivers: [],
    output: { kind: "local" },
  });
  expect(outputs.status().scanning).toBe(false);
  ipc.emit("output.changed", { ...local(AGAIN), scanning: true });
  expect(outputs.status().scanning).toBe(true);
});

it.each(["read", "save"] as const)(
  "discards an old language %s in the promise-to-application window",
  async (operation) => {
    selectProfileOwner(A);
    const held = operation === "read" ? ipc.hold("language.get") : ipc.hold("language.set");
    const task = operation === "read" ? loadLanguage(client) : changeLanguage(client, "de-DE");
    const result = Promise.allSettled([task]);
    // IPC receives its valid answer first; ownership changes before its caller applies that answer.
    held.resolve(german);
    queueMicrotask(() => {
      selectProfileOwner(B);
      selectProfileOwner(AGAIN);
      client.setQueryData(queries.language().queryKey, dutch);
      applyLanguage(dutch);
    });
    await result;
    expect(document.documentElement.lang).toBe("nl-NL");
    expect(client.getQueryData(queries.language().queryKey)).toEqual(dutch);
    ipc.always("language.get", german);
    ipc.always("language.set", german);

    if (operation === "read") await loadLanguage(client);
    else await changeLanguage(client, "de-DE");
    expect(document.documentElement.lang).toBe("de-DE");
  },
);

it("leaves the background-Quit view intact and reports a refused switch reload until retry succeeds", async () => {
  useUi.setState({ ...useUi.getInitialState(), view: "downloads" }, true);
  ipc.always("output.status", local(A));
  stop = syncProfiles(client);
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({ owner: A, pending: false, error: null }),
  );
  expect(useUi.getState().view).toBe("downloads");
  ipc.always("profiles.switch", B);
  ipc.always("output.status", local(B));
  ipc.refuse("language.get", { kind: "unexpected", detail: "Profile language read refused." });
  await expect(switchProfile(client, B.id)).rejects.toMatchObject({
    error: { kind: "unexpected", detail: "Profile language read refused." },
  });
  expect(profileOwner()).toEqual(B);
  expect(profileStatus()).toMatchObject({ owner: B, pending: false });
  expect(profileStatus().error).not.toBeNull();
  ipc.always("language.get", dutch);
  ipc.emit("profiles.activeChanged", B);
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({ owner: B, pending: false, error: null }),
  );
  expect(document.documentElement.lang).toBe("nl-NL");
});

it("keeps profile lifecycle mutations at the public owner-bearing contract", async () => {
  selectProfileOwner(A);
  ipc.always("profiles.list", [{ ...A, name: "Default", deleting: false }]);
  expect(await client.fetchQuery(profileListQuery())).toHaveLength(1);
  ipc.always("profiles.create", { id: B.id, name: "B", deleting: false });
  await createProfile(client, { name: "B" });
  await createProfile(client, { name: "Mia", kids: true, picture: "owl", newPin: "2468" });
  expect(ipc.argsOf("profiles.create")).toEqual([
    { name: "B", current: A },
    { name: "Mia", current: A, kids: true, picture: "owl", newPin: "2468" },
  ]);
  ipc.always("profiles.edit", { id: A.id, name: "Default", deleting: false, picture: "fox" });
  await editProfile(client, { id: A.id, picture: "fox" });
  await editProfile(client, { id: A.id, requirePin: false, newPin: null, pin: "1357" });
  expect(ipc.argsOf("profiles.edit")).toEqual([
    { id: A.id, current: A, picture: "fox" },
    { id: A.id, current: A, requirePin: false, newPin: null, pin: "1357" },
  ]);
  ipc.always("profiles.remove", null);

  await removeProfile(client, B.id);
  expect(ipc.argsOf("profiles.remove")).toEqual([{ id: B.id, current: A }]);
});

it("refuses a profile switch when the current copy's progress cannot be saved", async () => {
  selectProfileOwner(A);
  outputs.clearForProfile(A);
  ipc.always("playback.openCopy", {
    owner: A,
    sessionId: "copy-session",
    copy: "same-copy",
    url: "http://127.0.0.1/title/copy.mp4",
    duration: 100,
    audio: [],
    subtitles: [],
    progress: { position: 35, duration: 100 },
  });
  void titlePlayer.open(
    {
      kind: "copy",
      copy: "same-copy",
      title: { kind: "movie", id: "same-movie" },
      name: "Copy",
      detail: null,
      artworkUrl: null,
      originalLanguage: null,
    },
    0,
  );
  await vi.waitFor(() =>
    expect(titlePlayer.state()).toMatchObject({ position: 30, duration: 100 }),
  );
  ipc.refuse("downloads.recordProgress", { kind: "unexpected", detail: "Save refused." });
  ipc.always("profiles.switch", B);
  ipc.always("output.status", local(B));
  await expect(switchProfile(client, B.id)).rejects.toMatchObject({
    error: { kind: "unexpected", detail: "Playback could not be saved. Try again." },
  });
  expect(ipc.argsOf("profiles.switch")).toEqual([]);
  expect(profileOwner()).toEqual(A);
  expect(titlePlayer.state().now).toMatchObject({ kind: "copy", copy: "same-copy" });
  expect(ipc.argsOf("downloads.recordProgress")).toEqual([
    { owner: A, id: "same-copy", position: 30, duration: 100 },
  ]);
  ipc.always("downloads.recordProgress", null);
  titlePlayer.close();
  await titlePlayer.saved();
});

/** The profile menu's controls, found as a person finds them: by name, in the open popup. */
function menu() {
  const named = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === name,
    );

  const press = (name: string) =>
    act(async () => {
      const button = named(name);

      if (!button) throw new Error(`Missing button: ${name}`);
      button.click();
    });

  return {
    named,
    press,
    rows: () =>
      [...document.querySelectorAll<HTMLLIElement>("[role=dialog] li")].map((row) => ({
        text: row.textContent,
        current: row.getAttribute("aria-current") === "true",
      })),
    alert: () => document.querySelector("[role=dialog] [role=alert]")?.textContent ?? null,
    type: (text: string) =>
      act(async () => {
        const field = document.querySelector<HTMLInputElement>("[role=dialog] input")!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          text,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }),
  };
}

async function openMenu() {
  ipc.always("output.status", local(A));
  stop = syncProfiles(client);
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({ owner: A, pending: false, error: null }),
  );
  const view = queryView(client);
  unmount = view.unmount;
  await view.render(createElement(ProfileMenu));
  await vi.waitFor(() =>
    expect(menu().named(t("Profile: {name}", { name: t("Default") }))).toBeDefined(),
  );
  await menu().press(t("Profile: {name}", { name: t("Default") }));
}

let unmount = () => {};

afterEach(() => {
  unmount();
  unmount = () => {};
});

/** Every password field in the open sheet or dialog, as a person sees them. */
const passwords = () => [
  ...document.querySelectorAll<HTMLInputElement>('[role="dialog"] input[type="password"]'),
];

const enterPins = (...pins: string[]) =>
  act(async () => {
    passwords().forEach((field, index) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        pins[index] ?? pins[0],
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  });

/** Mounts the switcher for `owner` with `rows`, once that viewer's profile has loaded. */
async function switcherFor(owner: ActiveProfile, rows: LocalProfile[]) {
  ipc.always("profiles.active", owner);
  ipc.always("output.status", local(owner));
  ipc.always("profiles.list", rows);
  stop = syncProfiles(client);
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({ owner, pending: false, error: null }),
  );
  const view = queryView(client);
  unmount = view.unmount;
  await view.render(createElement(ProfileMenu));
  const name = rows.find((row) => row.id === owner.id)!.name;
  const trigger = t("Profile: {name}", { name });
  await vi.waitFor(() => expect(menu().named(trigger)).toBeDefined());

  return { trigger, button: menu().named(trigger) };
}

it.each(["Close", "Escape"] as const)(
  "returns focus to the profile control after closing Manage profiles with %s",
  async (closing) => {
    ipc.always("profiles.list", [{ id: A.id, name: "Default", deleting: false }]);
    ipc.always("profiles.policy", { protected: false, profiles: [] });
    await openMenu();
    const ui = menu();
    const trigger = ui.named(t("Profile: {name}", { name: t("Default") }));

    expect(trigger).toBeDefined();
    // Main's switcher manages; adding and deleting people are not in the switcher.
    expect(ui.named(t("New profile"))).toBeUndefined();
    await ui.press(t("Manage profiles"));
    await vi.waitFor(() => expect(ui.named(t("Close"))).toBeDefined());

    if (closing === "Escape") {
      await act(async () => {
        document.activeElement?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });
    } else await ui.press(t("Close"));

    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  },
);

it.each(["Cancel", "Save"] as const)(
  "edits an adult's own picture and PIN and returns focus after %s",
  async (closing) => {
    ipc.always("profiles.edit", { id: B.id, name: "Sam", deleting: false, picture: "fox" });

    const { trigger, button } = await switcherFor(B, [
      { id: A.id, name: "Default", deleting: false },
      { id: B.id, name: "Sam", deleting: false },
    ]);

    const ui = menu();
    await ui.press(trigger);
    // Only Main manages people; everyone else edits themselves.
    expect(ui.named(t("Manage profiles"))).toBeUndefined();
    await ui.press(t("Edit your profile"));
    await vi.waitFor(() => expect(ui.named(t("Fox"))).toBeDefined());

    // The picture is a radio group: the arrow keys move and pick, the choice is ticked.
    const initial = ui.named(t("Initial"))!;
    expect(initial.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      initial.focus();
      initial.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(ui.named(t("Fox"))?.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(ui.named(t("Fox")));

    await ui.press(t("Set PIN"));
    await enterPins("1357");
    await act(async () => {
      document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')!.click();
    });

    await ui.press(t(closing));
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(button));
    expect(ipc.argsOf("profiles.edit")).toEqual(
      closing === "Save"
        ? [{ id: B.id, current: B, picture: "fox", requirePin: true, newPin: "1357" }]
        : [],
    );
  },
);

it("asks for the current PIN before removing a personal PIN, and asks again when it is wrong", async () => {
  const { trigger } = await switcherFor(B, [
    { id: A.id, name: "Default", deleting: false },
    { id: B.id, name: "Sam", deleting: false, pin: true, requirePin: true },
  ]);

  const ui = menu();
  await ui.press(trigger);
  await ui.press(t("Edit your profile"));
  await vi.waitFor(() => expect(ui.named(t("Remove PIN"))).toBeDefined());
  await ui.press(t("Remove PIN"));
  await ui.press(t("Save"));
  expect(ui.alert()).toBe(t("Enter your current PIN."));
  expect(ipc.argsOf("profiles.edit")).toEqual([]);

  ipc.refuse("profiles.edit", {
    kind: "invalid-input",
    detail: t("Profile PIN: enter the correct PIN."),
  });
  await enterPins("0000");
  await ui.press(t("Save"));
  await vi.waitFor(() => expect(ui.alert()).toBe(t("That isn't {name}'s PIN.", { name: "Sam" })));
  expect(passwords().map((field) => field.value)).toEqual([""]);
  expect(ipc.argsOf("profiles.edit")).toEqual([
    { id: B.id, current: B, requirePin: false, newPin: null, pin: "0000" },
  ]);
});

it("lets a kids viewer change only their picture", async () => {
  const { trigger, button } = await switcherFor(B, [
    { id: A.id, name: "Default", deleting: false },
    { id: B.id, name: "Mia", deleting: false, kids: true },
  ]);

  const ui = menu();
  // The chip says Kids as well as who.
  expect(button?.textContent).toContain(t("Kids"));
  await ui.press(trigger);
  await ui.press(t("Edit your profile"));
  await vi.waitFor(() => expect(ui.named(t("Owl"))).toBeDefined());
  expect(ui.named(t("Set PIN"))).toBeUndefined();
  expect(passwords()).toEqual([]);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    t("What {name} can open", { name: "Mia" }),
  );
});

it("asks a kids viewer once for the adult's own PIN, or the household PIN for an adult without one", async () => {
  vi.spyOn(titlePlayer, "prepareProfileSwitch").mockResolvedValue(true);

  const { trigger } = await switcherFor(B, [
    { id: A.id, name: "Default", deleting: false },
    { id: B.id, name: "Mia", deleting: false, kids: true },
    { id: "noah", name: "Noah", deleting: false, kids: true },
    { id: "sam", name: "Sam", deleting: false, pin: true },
  ]);

  const ui = menu();
  await ui.press(trigger);
  // Locked rows say so to a screen reader too; another kids profile opens without one.
  await vi.waitFor(() => expect(ui.rows()).toHaveLength(4));
  expect(ui.rows().map((row) => row.text)).toEqual([
    "M" + "Mia" + t("Kids") + " · " + t("Watching now"),
    "D" + "Default" + t("Main") + t("Needs a PIN"),
    "N" + "Noah" + t("Kids"),
    "S" + "Sam" + t("Needs a PIN"),
  ]);

  // Sam has a PIN: only Sam's own PIN, never the household PIN.
  ipc.refuse("profiles.switch", {
    kind: "invalid-input",
    detail: t("Profile PIN: enter the correct PIN."),
  });
  await ui.press("SSam" + t("Needs a PIN"));
  expect(document.querySelector("[role=dialog]")?.textContent).toContain(
    t("Enter {name}'s own PIN to leave Kids.", { name: "Sam" }),
  );
  expect(document.activeElement).toBe(passwords()[0]);
  await enterPins("1111");
  await ui.press(t("Switch"));
  await vi.waitFor(() => expect(ui.alert()).toBe(t("That isn't {name}'s PIN.", { name: "Sam" })));
  expect(passwords()[0]?.value).toBe("");

  // Digits typed for Sam never go with another choice. Default has no PIN of its own: the household
  // PIN, one prompt, starting empty.
  await enterPins("12");
  await ui.press("DDefault" + t("Main") + t("Needs a PIN"));
  expect(document.querySelector("[role=dialog]")?.textContent).toContain(
    t("{name} has no PIN. Enter the household PIN to leave Kids.", { name: t("Default") }),
  );
  expect(passwords()[0]?.value).toBe("");
  expect(ipc.argsOf("profiles.switch")).toHaveLength(1);
  ipc.always("profiles.switch", AGAIN);
  ipc.always("output.status", local(AGAIN));
  await enterPins("2468");
  await ui.press(t("Switch"));
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({ owner: AGAIN, pending: false, error: null }),
  );
  expect(ipc.argsOf("profiles.switch")).toEqual([
    { id: "sam", current: B, pin: "1111" },
    { id: A.id, current: B, pin: "2468" },
  ]);
});

it("shows only the lock screen for a locked viewer, and opens them with their PIN", async () => {
  useUi.setState(useUi.getInitialState(), true);
  const LOCKED: ActiveProfile = { id: "sam", revision: 4 };
  ipc.always("profiles.session", { owner: LOCKED, locked: true });
  ipc.always("profiles.list", [
    { id: A.id, name: "Default", deleting: false },
    { id: "sam", name: "Sam", deleting: false, pin: true, requirePin: true, picture: "fox" },
    { id: "mia", name: "Mia", deleting: false, kids: true },
  ]);
  ipc.always("subscription.list", [SAVED]);
  const view = queryView(client);
  unmount = view.unmount;
  await view.render(createElement(TooltipProvider, null, createElement(App)));
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain(
      t("{name} needs their PIN to open.", { name: "Sam" }),
    ),
  );

  // Nothing personal is asked for while locked: no language, viewing, subscriptions or the lists
  // Quit's question reads.
  for (const method of [
    "language.get",
    "viewing.get",
    "subscription.list",
    "preferences.get",
    "recordings.list",
    "downloads.list",
  ] as const)
    expect(ipc.argsOf(method)).toEqual([]);
  expect(document.querySelector("header")?.textContent).toBe("mr. streamer");
  const field = document.querySelector<HTMLInputElement>('main input[type="password"]')!;
  await vi.waitFor(() => expect(document.activeElement).toBe(field));

  // Main refuses in the locked viewer's language, which the window can't read yet.
  ipc.refuse("profiles.switch", {
    kind: "invalid-input",
    detail: translate("nl-NL", "Profile PIN: enter the correct PIN."),
  });

  const type = (pin: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, pin);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });

  await type("9999");
  await menu().press(t("Open"));
  await vi.waitFor(() =>
    expect(document.querySelector("[role=alert]")?.textContent).toBe(
      t("That isn't {name}'s PIN.", { name: "Sam" }),
    ),
  );
  expect(ipc.argsOf("language.get")).toEqual([]);

  ipc.always("profiles.switch", LOCKED);
  ipc.always("output.status", local(LOCKED));
  ipc.always("language.get", english);
  await type("1357");
  await menu().press(t("Open"));
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({
      owner: LOCKED,
      pending: false,
      error: null,
      locked: false,
    }),
  );
  expect(ipc.argsOf("profiles.switch")).toEqual([
    { id: "sam", current: LOCKED, pin: "9999" },
    { id: "sam", current: LOCKED, pin: "1357" },
  ]);
  await vi.waitFor(() =>
    expect(document.body.textContent).not.toContain(
      t("{name} needs their PIN to open.", { name: "Sam" }),
    ),
  );
});

it("opens another unprotected profile from the lock screen without a PIN", async () => {
  useUi.setState(useUi.getInitialState(), true);
  const LOCKED: ActiveProfile = { id: "sam", revision: 4 };
  const NEXT: ActiveProfile = { id: A.id, revision: 5 };
  ipc.always("profiles.session", { owner: LOCKED, locked: true });
  ipc.always("profiles.list", [
    { id: A.id, name: "Default", deleting: false },
    { id: "sam", name: "Sam", deleting: false, pin: true, requirePin: true },
  ]);
  ipc.always("subscription.list", [SAVED]);
  const view = queryView(client);
  unmount = view.unmount;
  await view.render(createElement(TooltipProvider, null, createElement(App)));
  await vi.waitFor(() => expect(menu().named("DDefault")).toBeDefined());
  // Default asks for no PIN, so choosing it opens it.
  ipc.always("profiles.switch", NEXT);
  ipc.always("output.status", local(NEXT));
  ipc.always("language.get", english);
  await menu().press("DDefault");
  await vi.waitFor(() => expect(profileStatus()).toMatchObject({ owner: NEXT, locked: false }));
  expect(ipc.argsOf("profiles.switch")).toEqual([{ id: A.id, current: LOCKED }]);
});

it("shows the committed profile's recovery when opening another from the lock screen fails after selection", async () => {
  useUi.setState(useUi.getInitialState(), true);
  const LOCKED: ActiveProfile = { id: "sam", revision: 4 };
  const NEXT: ActiveProfile = { id: A.id, revision: 5 };
  ipc.always("profiles.session", { owner: LOCKED, locked: true });
  ipc.always("profiles.list", [
    { id: A.id, name: "Default", deleting: false },
    { id: "sam", name: "Sam", deleting: false, pin: true, requirePin: true },
  ]);
  const view = queryView(client);
  unmount = view.unmount;
  await view.render(createElement(TooltipProvider, null, createElement(App)));
  await vi.waitFor(() => expect(menu().named("DDefault")).toBeDefined());
  // Main selected Default, then its configuration failed: the lock is gone, Default isn't ready.
  const held = ipc.hold("profiles.switch");
  await menu().press("DDefault");
  ipc.always("profiles.session", { owner: NEXT, locked: false });
  ipc.refuse("language.get", { kind: "unexpected", detail: "Configuration unfinished." });
  held.reject({ kind: "unexpected", detail: "Configuration unfinished." });
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({ owner: NEXT, pending: false, locked: false }),
  );
  expect(profileStatus().error).not.toBeNull();
  await vi.waitFor(() => expect(menu().named(t("Retry"))?.closest("[role=alert]")).toBeTruthy());
});

it("keeps a reopened Manage profiles open when a closed visit's household PIN save succeeds", async () => {
  ipc.always("profiles.list", [{ id: A.id, name: "Default", deleting: false }]);
  ipc.always("profiles.policy", { protected: false, profiles: [] });
  await openMenu();
  const ui = menu();
  const triggerName = t("Profile: {name}", { name: t("Default") });
  const trigger = ui.named(triggerName);

  await ui.press(t("Manage profiles"));
  await vi.waitFor(() => expect(ui.named(t("householdPin.set"))).toBeDefined());
  await ui.press(t("householdPin.set"));
  await vi.waitFor(() => expect(passwords()).toHaveLength(2));
  await enterPins("1234");
  const earlierSave = ipc.hold("profiles.setPolicy");
  await ui.press(t("Save"));
  await vi.waitFor(() => expect(ui.named(t("Saving…"))?.getAttribute("aria-busy")).toBe("true"));
  await ui.press(t("Close"));
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));

  try {
    await ui.press(triggerName);
    await ui.press(t("Manage profiles"));
    await vi.waitFor(() => expect(ui.named(t("householdPin.set"))).toBeDefined());
    const dialog = document.querySelector('[role="dialog"]');
    await act(async () => {
      earlierSave.resolve({ protected: true, profiles: [] });
      await vi.waitFor(() => expect(client.isMutating()).toBe(0));
    });
    expect(document.querySelector('[role="dialog"]')).toBe(dialog);
    expect(document.activeElement).not.toBe(trigger);
    expect(ipc.argsOf("profiles.setPolicy")).toEqual([
      { current: A, newPin: "1234", profiles: [] },
    ]);
  } finally {
    earlierSave.resolve({ protected: true, profiles: [] });
  }
});

it("adds people in Manage profiles and keeps a refused deletion listed with Retry until it succeeds", async () => {
  let rows: LocalProfile[] = [
    { id: A.id, name: "Default", deleting: false },
    { id: "sam", name: "Sam", deleting: false },
  ];

  ipc.answer("profiles.list", () => rows);
  ipc.always("profiles.policy", { protected: false, profiles: [] });
  await openMenu();
  const ui = menu();
  await vi.waitFor(() =>
    expect(ui.rows()).toEqual([
      { text: "D" + "Default" + t("Main") + " · " + t("Watching now"), current: true },
      { text: "S" + "Sam", current: false },
    ]),
  );
  // Deleting is not part of switching.
  expect(ui.named("Delete Sam")).toBeUndefined();
  await ui.press(t("Manage profiles"));
  await vi.waitFor(() => expect(ui.named(t("New profile"))).toBeDefined());

  ipc.answer("profiles.create", ({ name, picture }) => {
    const made: LocalProfile = { id: "mila", name, deleting: false, ...defined({ picture }) };

    rows = [...rows, made];

    return made;
  });
  await ui.press(t("New profile"));
  await ui.type("  Mila ");
  await ui.press(t("Whale"));
  await ui.press(t("Create {name}", { name: "Mila" }));
  await vi.waitFor(() => expect(ui.named(t("Delete {name}…", { name: "Mila" }))).toBeDefined());
  expect(ipc.argsOf("profiles.create")).toEqual([{ name: "Mila", current: A, picture: "whale" }]);

  await ui.press("S" + "Sam" + t("Adult"));
  const held = ipc.hold("profiles.remove");
  await ui.press(t("Delete {name}…", { name: "Sam" }));
  await vi.waitFor(() => expect(ui.named(t("Cancel"))).toBeDefined());
  expect(document.body.textContent).toContain(
    t("Downloads, recordings, subscriptions, guides and every other profile"),
  );
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe(t("Cancel")));
  await ui.press(t("Delete {name}", { name: "Sam" }));
  await vi.waitFor(() => expect(ui.named(t("Deleting…"))).toBeDefined());
  // Main keeps the tombstone when it can't finish removing the profile's files.
  rows = rows.map((row) => (row.id === "sam" ? { ...row, deleting: true } : row));
  held.reject({ kind: "unexpected", detail: "Disk busy." });
  await vi.waitFor(() => expect(document.body.textContent).toContain("Disk busy."));
  await ui.press(t("Cancel"));
  await vi.waitFor(() =>
    expect(ui.named(t("Retry deleting {name}", { name: "Sam" }))).toBeDefined(),
  );

  ipc.always("profiles.remove", null);
  rows = rows.filter((row) => row.id !== "sam");
  await ui.press(t("Retry deleting {name}", { name: "Sam" }));
  await vi.waitFor(() =>
    expect(ui.named(t("Retry deleting {name}", { name: "Sam" }))).toBeUndefined(),
  );
  expect(ipc.argsOf("profiles.remove")).toEqual([
    { id: "sam", current: A },
    { id: "sam", current: A },
  ]);
});

it("sets the first household PIN with a new kids profile, and leaves nothing behind when that fails", async () => {
  let rows: LocalProfile[] = [{ id: A.id, name: "Default", deleting: false }];
  ipc.answer("profiles.list", () => rows);
  ipc.always("profiles.policy", { protected: false, profiles: [] });
  await openMenu();
  const ui = menu();
  await ui.press(t("Manage profiles"));
  await vi.waitFor(() => expect(ui.named(t("New profile"))).toBeDefined());
  await ui.press(t("New profile"));
  await ui.type("Ezra");
  await ui.press(t("Kids"));
  await vi.waitFor(() => expect(passwords()).toHaveLength(2));
  await enterPins("2468");
  const failed = ipc.hold("profiles.create");
  await ui.press(t("Create {name}", { name: "Ezra" }));
  failed.reject({ kind: "unexpected", detail: "Couldn't write." });
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain(
      t("Nothing was saved, so there is no {name} profile without Kids limits.", { name: "Ezra" }),
    ),
  );
  expect(document.body.textContent).toContain("Couldn't write.");

  ipc.answer("profiles.create", ({ name }) => {
    const made: LocalProfile = { id: "ezra", name, deleting: false, kids: true };
    rows = [...rows, made];

    return made;
  });
  await ui.press(t("Retry"));
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain(t("Kids · Nothing allowed yet")),
  );
  expect(ipc.argsOf("profiles.create")).toEqual([
    { name: "Ezra", current: A, kids: true, newPin: "2468" },
    { name: "Ezra", current: A, kids: true, newPin: "2468" },
  ]);
  expect(ipc.argsOf("profiles.setPolicy")).toEqual([]);
});

it("shows a refused switch in the viewer's language with Retry, which switches once main accepts", async () => {
  ipc.always("language.get", dutch);
  ipc.always("profiles.list", [
    { id: A.id, name: "Default", deleting: false },
    { id: B.id, name: "Sam", deleting: false },
  ]);
  await openMenu();
  const ui = menu();
  expect(ui.named("Profiel: Standaard")).toBeDefined();
  await vi.waitFor(() =>
    expect(document.querySelector("[role=dialog]")?.textContent).toContain("Profielen beheren"),
  );

  const held = ipc.hold("profiles.switch");
  await ui.press("SSam");
  await vi.waitFor(() => expect(ui.named("SSamWisselen…")).toBeDefined());
  held.reject({ kind: "unexpected", detail: "TMDB configuration refused." });
  await vi.waitFor(() => expect(ui.alert()).toContain("TMDB configuration refused."));
  expect(profileOwner()).toEqual(A);

  ipc.always("profiles.switch", B);
  ipc.always("output.status", local(B));
  await ui.press(t("Retry"));
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({ owner: B, pending: false, error: null }),
  );
  expect(ipc.argsOf("profiles.switch")).toEqual([
    { id: B.id, current: A },
    { id: B.id, current: A },
  ]);
});

it("retries a durably selected owner without saving obsolete playback again", async () => {
  selectProfileOwner(A);
  ipc.always("profiles.active", A);
  ipc.always("output.status", local(A));
  stop = syncProfiles(client);
  await vi.waitFor(() => expect(profileStatus().pending).toBe(false));
  const save = vi.spyOn(titlePlayer, "prepareProfileSwitch").mockResolvedValue(true);
  ipc.always("profiles.active", B);
  ipc.refuse("profiles.switch", { kind: "unexpected", detail: "Configuration refused." });
  await expect(switchProfile(client, B.id)).rejects.toBeDefined();
  expect(profileOwner()).toEqual(B);
  save.mockResolvedValue(false);
  ipc.always("profiles.switch", B);
  ipc.always("output.status", local(B));
  await switchProfile(client, B.id);
  expect(save).toHaveBeenCalledTimes(1);
  expect(ipc.argsOf("profiles.switch").at(-1)).toEqual({ id: B.id, current: B });
  expect(profileStatus()).toMatchObject({ owner: B, pending: false, error: null });
});

it("still requires playback to save after an uncommitted switch and refused recovery read", async () => {
  ipc.always("profiles.active", A);
  ipc.always("output.status", local(A));
  stop = syncProfiles(client);
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({ owner: A, pending: false, error: null }),
  );
  const save = vi.spyOn(titlePlayer, "prepareProfileSwitch").mockResolvedValue(true);
  ipc.refuse("profiles.switch", { kind: "unexpected", detail: "Selection refused." });
  ipc.refuse("profiles.active", { kind: "unexpected", detail: "Owner read refused." });
  await expect(switchProfile(client, B.id)).rejects.toBeDefined();
  expect(profileOwner()).toEqual(A);
  expect(profileStatus().error).not.toBeNull();
  save.mockResolvedValue(false);
  ipc.always("profiles.switch", B);
  await expect(switchProfile(client, B.id)).rejects.toMatchObject({
    error: { kind: "unexpected", detail: "Playback could not be saved. Try again." },
  });
  expect(ipc.argsOf("profiles.switch")).toHaveLength(1);
});

it("startup Retry configures the exact restored owner before loading private state", async () => {
  ipc.always("profiles.active", B);
  ipc.always("output.status", local(B));
  ipc.refuse("language.get", { kind: "unexpected", detail: "Configuration unfinished." });
  stop = syncProfiles(client);
  await vi.waitFor(() => expect(profileStatus()).toMatchObject({ owner: B, pending: false }));
  expect(profileStatus().error).not.toBeNull();
  stop();
  ipc.always("language.get", dutch);
  ipc.always("profiles.switch", B);
  stop = syncProfiles(client);
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({ owner: B, pending: false, error: null }),
  );
  expect(ipc.argsOf("profiles.switch")).toEqual([{ id: B.id, current: B }]);
});

it.each([AGAIN, B])(
  "keeps a superseding successful selection %j when recovery finishes late",
  async (next) => {
    ipc.always("profiles.active", A);
    ipc.always("output.status", local(A));
    stop = syncProfiles(client);
    await vi.waitFor(() =>
      expect(profileStatus()).toMatchObject({ owner: A, pending: false, error: null }),
    );
    vi.spyOn(titlePlayer, "prepareProfileSwitch").mockResolvedValue(true);
    ipc.always("profiles.active", B);
    ipc.always("output.status", local(B));
    ipc.refuse("profiles.switch", { kind: "unexpected", detail: "Configuration refused." });
    const language = ipc.hold("language.get");
    const pending = switchProfile(client, B.id);
    const refused = expect(pending).rejects.toBeDefined();
    await vi.waitFor(() => expect(profileOwner()).toEqual(B));
    await vi.waitFor(() => expect(ipc.argsOf("language.get")).toHaveLength(2));
    ipc.always("language.get", english);
    ipc.always("output.status", local(next));
    ipc.emit("profiles.activeChanged", next);

    if (next !== B)
      await vi.waitFor(() =>
        expect(profileStatus()).toMatchObject({ owner: next, pending: false, error: null }),
      );

    language.resolve(dutch);
    await refused;
    expect(profileStatus()).toMatchObject({ owner: next, pending: false, error: null });
  },
);

it.each([
  { recovery: "Retry", empty: false },
  { recovery: "another profile", empty: false },
  { recovery: "Retry", empty: true },
  { recovery: "another profile", empty: true },
])(
  "keeps recovery controls available and restores navigation through %j",
  async ({ recovery, empty }) => {
    useUi.setState(useUi.getInitialState(), true);
    ipc.always("profiles.active", B);
    ipc.always("profiles.list", [
      { id: A.id, name: "Default", deleting: false },
      { id: B.id, name: "Sam", deleting: false },
    ]);
    ipc.always("output.status", local(B));
    ipc.always("subscription.list", empty ? [] : [SAVED]);
    ipc.always("liveBrowse.get", { kind: "all" });
    ipc.always("library.categories", []);
    ipc.always("library.browse", browseResult([]));
    ipc.always("viewing.get", viewing(0));
    ipc.always("ondemand.status", { lists: [], metadata: null });
    ipc.refuse("language.get", { kind: "unexpected", detail: "Configuration unfinished." });

    const named = () =>
      [...document.querySelectorAll("button")].map(
        (button) => button.getAttribute("aria-label") ?? button.textContent?.trim(),
      );

    const view = queryView(client);
    unmount = view.unmount;
    await view.render(createElement(TooltipProvider, null, createElement(App)));
    await vi.waitFor(() => expect(document.querySelector("[role=alert]")).not.toBeNull());

    // The bar stays the window's drag area, with nothing that opens a page no one can show.
    const bar = document.querySelector("header");
    expect(bar?.classList.contains("drag")).toBe(true);
    await vi.waitFor(() =>
      expect(named()).toEqual([t("Profile: {name}", { name: "Sam" }), t("Retry")]),
    );
    expect(bar?.textContent).toBe("mr. streamerSSam");
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      t("If Retry fails, quit and reopen Mr. Streamer."),
    );

    ipc.always("language.get", english);

    if (recovery === "Retry") {
      ipc.always("profiles.switch", B);
      await menu().press(t("Retry"));
    } else {
      ipc.always("profiles.switch", AGAIN);
      ipc.always("profiles.active", AGAIN);
      ipc.always("output.status", local(AGAIN));
      await menu().press(t("Profile: {name}", { name: "Sam" }));
      await menu().press("DDefault" + t("Main"));
      expect(ipc.argsOf("profiles.switch").at(-1)).toEqual({ id: A.id, current: B });
    }

    if (empty) {
      await vi.waitFor(() => expect(profileStatus().error).toBeNull());
      expect(named()).not.toContain(t("Search"));
      expect(named()).not.toContain(t("Settings"));
      expect(profileOwner()).toEqual(recovery === "Retry" ? B : AGAIN);
    } else {
      await vi.waitFor(() =>
        expect(named()).toEqual(expect.arrayContaining([t("Home"), t("Search"), t("Settings")])),
      );
    }

    expect(document.querySelector("[role=alert]")).toBeNull();
  },
);

it("switches profiles from Connect and from standalone Downloads, and offers them on standalone Recordings", async () => {
  useUi.setState(useUi.getInitialState(), true);
  ipc.always("profiles.active", A);
  ipc.always("profiles.list", [
    { id: A.id, name: "Default", deleting: false },
    { id: B.id, name: "Sam", deleting: false },
  ]);
  ipc.always("output.status", local(A));
  ipc.always("language.get", english);
  ipc.always("subscription.list", []);
  ipc.always("downloads.list", {
    items: [
      {
        id: "kept",
        title: { kind: "movie", id: "m1" },
        subscription: null,
        name: "Past Lives",
        episodeName: null,
        year: 2023,
        duration: 6360,
        originalLanguage: "ko",
        posterUrl: null,
        wideUrl: null,
        size: 2_300_000_000,
        status: { kind: "complete" },
        progress: null,
        series: null,
      },
    ],
    series: {},
    bytes: 2_300_000_000,
    free: 212_000_000_000,
    ended: 0,
  });
  ipc.always("recordings.list", [
    {
      id: "r1",
      channel: { subscriptionId: "gone", id: "11" },
      channelName: "Estuary Max",
      title: "Weather Watch",
      start: Date.now() - 2 * 60 * 60_000,
      stop: Date.now() - 60 * 60_000,
      ended: Date.now() - 60 * 60_000,
      bytes: 900_000_000,
      status: { kind: "complete" },
    },
  ]);
  ipc.always("recordings.schedules", []);
  ipc.always("recordings.storage", {
    folder: "/home/viewer/Videos",
    used: 900_000_000,
    free: 312_000_000_000,
    keepFree: 5 * 1024 ** 3,
    space: null,
  });

  const view = queryView(client);
  unmount = view.unmount;
  await view.render(createElement(TooltipProvider, null, createElement(App)));
  await vi.waitFor(() => expect(document.querySelector("form")).not.toBeNull());

  // Connect, before any subscription: the avatar switches the owner.
  const ui = menu();
  await vi.waitFor(() => expect(ui.named(t("Downloads"))).toBeDefined());
  await vi.waitFor(() =>
    expect(ui.named(t("Profile: {name}", { name: t("Default") }))).toBeDefined(),
  );
  ipc.always("profiles.switch", B);
  ipc.always("profiles.active", B);
  ipc.always("output.status", local(B));
  await ui.press(t("Profile: {name}", { name: t("Default") }));
  await ui.press("SSam");
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({ owner: B, pending: false, error: null }),
  );
  expect(ipc.argsOf("profiles.switch")).toEqual([{ id: B.id, current: A }]);
  await vi.waitFor(() => expect(ui.named(t("Profile: {name}", { name: "Sam" }))).toBeDefined());

  // Downloads opened from Connect stands alone, its bar ending in the same avatar.
  await ui.press(t("Downloads"));
  await vi.waitFor(() => expect(document.querySelector("form")).toBeNull());
  await vi.waitFor(() =>
    expect(document.querySelector("header")?.textContent).toContain(t("Add subscription")),
  );
  expect(ui.named(t("Profile: {name}", { name: "Sam" }))?.closest("header")).toBeTruthy();
  ipc.always("profiles.switch", AGAIN);
  ipc.always("profiles.active", AGAIN);
  ipc.always("output.status", local(AGAIN));
  await ui.press(t("Profile: {name}", { name: "Sam" }));
  await ui.press("DDefault" + t("Main"));
  await vi.waitFor(() =>
    expect(profileStatus()).toMatchObject({ owner: AGAIN, pending: false, error: null }),
  );
  expect(ipc.argsOf("profiles.switch").at(-1)).toEqual({ id: A.id, current: B });

  // The switch went back to Connect; Recordings from there stands alone with the avatar too.
  await vi.waitFor(() => expect(document.querySelector("form")).not.toBeNull());
  await vi.waitFor(() => expect(ui.named(t("Recordings"))).toBeDefined());
  await ui.press(t("Recordings"));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Weather Watch"));
  expect(ui.named(t("Profile: {name}", { name: t("Default") }))?.closest("header")).toBeTruthy();
});

it("defers Quit background reads until the restored profile admission is ready", async () => {
  useUi.setState(useUi.getInitialState(), true);
  const active = ipc.hold("profiles.active");
  ipc.always("profiles.active", B);
  ipc.always("output.status", local(B));
  ipc.always("language.get", english);
  ipc.always("subscription.list", []);
  const view = queryView(client);
  unmount = view.unmount;
  await view.render(createElement(TooltipProvider, null, createElement(App)));
  expect(ipc.argsOf("recordings.list")).toEqual([]);
  expect(ipc.argsOf("downloads.list")).toEqual([]);
  await act(async () => active.resolve(B));
  await vi.waitFor(() => {
    expect(profileStatus()).toMatchObject({ owner: B, pending: false, error: null });
    expect(ipc.argsOf("recordings.list")).toHaveLength(1);
    expect(ipc.argsOf("downloads.list")).toHaveLength(1);
  });
});

it.each(["downloads.pause", "recordings.stop", "window.quit"] as const)(
  "keeps a successful %s reply when the viewer switches during the household action",
  async (method) => {
    selectProfileOwner(A);
    const held = ipc.hold(method);
    const reply = method === "window.quit" ? call(method) : call(method, { id: "kept" });
    selectProfileOwner(B);
    held.resolve(null);
    await expect(reply).resolves.toBeNull();
  },
);

it("recovers a refused subscription read after a viewer switch without showing stale personal items", async () => {
  const previous = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(previous));
  useUi.setState(useUi.getInitialState(), true);

  const privateChannel = {
    subscriptionId: SAVED.id,
    id: "ch-default",
    name: "Default Private Channel",
    title: "Default Private Channel",
    tags: [],
    number: 1,
    logoUrl: null,
    categoryIds: [],
    catchupDays: null,
    variants: [{ id: "ch-default", name: "Default Private Channel", tags: [], quality: null }],
  };

  ipc.always("profiles.active", A);
  ipc.always("profiles.list", [
    { id: A.id, name: "Default", deleting: false },
    { id: B.id, name: "Sam", deleting: false },
  ]);
  ipc.always("output.status", local(A));
  ipc.always("language.get", english);
  ipc.always("subscription.list", [SAVED]);
  ipc.always("liveBrowse.get", { kind: "all" });
  ipc.always("library.categories", []);
  ipc.always("library.browse", browseResult([privateChannel]));
  ipc.always("viewing.get", {
    ...viewing(1),
    favourites: [{ subscriptionId: SAVED.id, id: "ch-default" }],
  });
  ipc.always("ondemand.status", { lists: [], metadata: null });

  const view = queryView(desktopQueryClient());
  unmount = view.unmount;
  await view.render(createElement(TooltipProvider, null, createElement(App)));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Default Private Channel"));

  // Switch to Sam offline while Sam's subscription read is refused.
  onlineManager.setOnline(false);
  const preferencesReadsBeforeSwitch = ipc.argsOf("preferences.get").length;
  const liveBrowseReadsBeforeSwitch = ipc.argsOf("liveBrowse.get").length;
  ipc.always("profiles.switch", B);
  ipc.always("profiles.active", B);
  ipc.always("output.status", local(B));
  ipc.refuse("subscription.list", { kind: "unexpected", detail: "Subscriptions unreadable." });

  const ui = menu();
  await vi.waitFor(() =>
    expect(ui.named(t("Profile: {name}", { name: t("Default") }))).toBeDefined(),
  );
  await ui.press(t("Profile: {name}", { name: t("Default") }));
  await ui.press("SSam");

  await vi.waitFor(() =>
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "Subscriptions unreadable.",
    ),
  );
  // Stale personal data from Default is gone and no personal reads fire while subscriptions fail.
  expect(document.body.textContent).not.toContain("Default Private Channel");
  expect(ipc.argsOf("preferences.get")).toHaveLength(preferencesReadsBeforeSwitch);
  expect(ipc.argsOf("liveBrowse.get")).toHaveLength(liveBrowseReadsBeforeSwitch);
  expect(document.querySelector("[role=alert]")?.textContent).toContain(
    t("If Retry fails, quit and reopen Mr. Streamer."),
  );
  expect(document.querySelector("header")?.classList.contains("drag")).toBe(true);
  await vi.waitFor(() => expect(ui.named(t("Profile: {name}", { name: "Sam" }))).toBeDefined());
  expect(ui.named(t("Home"))).toBeUndefined();
  expect(ui.named(t("Search"))).toBeUndefined();
  expect(ui.named(t("Settings"))).toBeUndefined();

  const subscriptionReadsBeforeRetry = ipc.argsOf("subscription.list").length;
  await ui.press(t("Retry"));
  await vi.waitFor(() =>
    expect(ipc.argsOf("subscription.list").length).toBeGreaterThan(subscriptionReadsBeforeRetry),
  );
  expect(onlineManager.isOnline()).toBe(false);

  // The switcher on the recovery bar can still leave the failing viewer for a working one.
  ipc.always("profiles.switch", AGAIN);
  ipc.always("profiles.active", AGAIN);
  ipc.always("output.status", local(AGAIN));
  ipc.always("subscription.list", [SAVED]);
  await ui.press(t("Profile: {name}", { name: "Sam" }));
  await ui.press("DDefault" + t("Main"));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Default Private Channel"));
  expect(document.querySelector("[role=alert]")).toBeNull();

  // Switching back to Sam while refused again shows recovery, and reconnect refreshes without reissuing profiles.switch.
  const B_AGAIN: ActiveProfile = { id: B.id, revision: 4 };
  ipc.always("profiles.switch", B_AGAIN);
  ipc.always("profiles.active", B_AGAIN);
  ipc.always("output.status", local(B_AGAIN));
  ipc.refuse("subscription.list", { kind: "unexpected", detail: "Subscriptions unreadable." });
  await vi.waitFor(() =>
    expect(ui.named(t("Profile: {name}", { name: t("Default") }))).toBeDefined(),
  );
  await ui.press(t("Profile: {name}", { name: t("Default") }));
  await ui.press("SSam");
  await vi.waitFor(() =>
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "Subscriptions unreadable.",
    ),
  );
  expect(document.body.textContent).not.toContain("Default Private Channel");

  const switchesBeforeReconnect = ipc.argsOf("profiles.switch").length;
  ipc.always("subscription.list", []);
  await act(async () => {
    onlineManager.setOnline(true);
  });
  await vi.waitFor(() => expect(document.querySelector("form")).not.toBeNull());
  expect(document.querySelector("[role=alert]")).toBeNull();
  expect(ipc.argsOf("profiles.switch")).toHaveLength(switchesBeforeReconnect);
  expect(document.body.textContent).not.toContain("Default Private Channel");
});

it("retains confirmed navigation and data for the current viewer when a subscription refresh fails on reconnect", async () => {
  const previous = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(previous));
  useUi.setState(useUi.getInitialState(), true);

  const channel = {
    subscriptionId: SAVED.id,
    id: "ch-kept",
    name: "Kept Channel",
    title: "Kept Channel",
    tags: [],
    number: 1,
    logoUrl: null,
    categoryIds: [],
    catchupDays: null,
    variants: [{ id: "ch-kept", name: "Kept Channel", tags: [], quality: null }],
  };

  ipc.always("profiles.active", A);
  ipc.always("profiles.list", [{ id: A.id, name: "Default", deleting: false }]);
  ipc.always("output.status", local(A));
  ipc.always("language.get", english);
  ipc.always("subscription.list", [SAVED]);
  ipc.always("liveBrowse.get", { kind: "all" });
  ipc.always("library.categories", []);
  ipc.always("library.browse", browseResult([channel]));
  ipc.always("viewing.get", viewing(1));
  ipc.always("ondemand.status", { lists: [], metadata: null });

  const queryClient = desktopQueryClient();
  const view = queryView(queryClient);
  unmount = view.unmount;
  await view.render(createElement(TooltipProvider, null, createElement(App)));
  await vi.waitFor(() => expect(document.body.textContent).toContain("Kept Channel"));

  // A reconnect refetch fails: confirmed data and working navigation stay mounted alongside Retry.
  onlineManager.setOnline(false);
  ipc.refuse("subscription.list", { kind: "unexpected", detail: "Subscriptions refresh failed." });
  await act(async () => {
    onlineManager.setOnline(true);
  });
  await vi.waitFor(() =>
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "Subscriptions refresh failed.",
    ),
  );
  expect(document.querySelector("[role=alert]")?.textContent).toContain(
    t("If Retry fails, quit and reopen Mr. Streamer."),
  );
  expect(document.body.textContent).toContain("Kept Channel");
  expect(menu().named(t("Home"))).toBeDefined();
  expect(menu().named(t("Live TV"))).toBeDefined();

  // Retrying offline recovers and clears the alert without losing the current viewer's screen.
  onlineManager.setOnline(false);
  const alertFooter = document.querySelector("[role=alert]")?.parentElement;
  expect(alertFooter?.style.marginBottom).toBe("var(--receiver-bar, 0px)");
  const retryButton = menu().named(t("Retry"))!;
  await act(async () => retryButton.focus());
  const heldRetry = ipc.hold("subscription.list");
  await menu().press(t("Retry"));
  await vi.waitFor(() => expect(retryButton.getAttribute("aria-busy")).toBe("true"));
  expect(document.activeElement).toBe(retryButton);
  await act(async () => heldRetry.resolve([SAVED]));
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")).toBeNull());
  expect(document.body.textContent).toContain("Kept Channel");
  expect(menu().named(t("Home"))).toBeDefined();

  // A failed preferences read also surfaces Retry without hiding the current viewer's navigation.
  ipc.refuse("preferences.get", { kind: "unexpected", detail: "Preferences unreadable." });
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: queries.preferences().queryKey });
  });
  await vi.waitFor(() =>
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "Preferences unreadable.",
    ),
  );
  expect(menu().named(t("Home"))).toBeDefined();
  ipc.always("preferences.get", ipc.snapshot(defaultPreferences));
  await menu().press(t("Retry"));
  await vi.waitFor(() => expect(document.querySelector("[role=alert]")).toBeNull());
});

it.each([
  {
    locale: "de-DE",
    noPin: "Noch keine Haushalts-PIN",
    action: "Festlegen",
    status: "Festgelegt",
  },
  {
    locale: "nl-NL",
    noPin: "Nog geen gezinspincode",
    action: "Instellen",
    status: "Ingesteld",
  },
  {
    locale: "fr-FR",
    noPin: "Pas encore de code PIN du foyer",
    action: "Définir",
    status: "Défini",
  },
  {
    locale: "es-ES",
    noPin: "Aún no hay PIN del hogar",
    action: "Definir",
    status: "Definido",
  },
] as const)(
  "uses an action verb to set a missing household PIN in $locale while keeping the status label for existing profile PINs",
  async ({ locale, noPin, action, status }) => {
    const language: InterfaceLanguage = {
      choice: locale,
      system: "en-US",
      locale,
      formats: locale,
    };

    ipc.always("language.get", language);
    applyLanguage(language);
    ipc.always("profiles.list", [
      { id: A.id, name: "Default", deleting: false, pin: true, requirePin: true },
    ]);
    ipc.always("profiles.policy", { protected: false, profiles: [] });
    await openMenu();
    const ui = menu();

    await ui.press(t("Manage profiles"));
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    const dialog = document.querySelector('[role="dialog"]')!;
    await vi.waitFor(() => expect(dialog.textContent).toContain(noPin));

    expect(ui.named(action)).toBeDefined();
    expect(ui.named(status)).toBeUndefined();
    // The selected profile already has its own PIN, so its status badge still uses the status word.
    expect(
      [...dialog.querySelectorAll("*")].some(
        (el) => el.children.length === 0 && el.textContent?.trim() === status,
      ),
    ).toBe(true);
  },
);
