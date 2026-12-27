import * as Effect from "effect/Effect";
import { defined } from "@mrstreamer/core/defined";
import type { ProfileSessions } from "../services/profiles.ts";
import type { HandlersFor } from "../ipc.ts";
import type { Profiles } from "../platform/profile-store.ts";

export function profileHandlers({
  profiles,
  sessions,
}: {
  readonly profiles: Profiles["Service"];
  readonly sessions: ProfileSessions["Service"];
}): HandlersFor<"profiles"> {
  return {
    "profiles.policy": ({ current, pin }) => sessions.policy(current, pin),
    "profiles.setPolicy": (input) => sessions.setPolicy(input),
    "profiles.active": () => profiles.active,
    "profiles.session": () => sessions.session,
    "profiles.list": () => sessions.list,
    "profiles.create": ({ name, current, pin, newPin, kids, picture }) =>
      sessions.create(name, current, pin, defined({ newPin, kids, picture })),
    "profiles.edit": (input) => sessions.edit(input),
    "profiles.switch": ({ id, current, pin }) => sessions.switch(id, current, pin),
    "profiles.remove": ({ id, current, pin }) => Effect.as(sessions.remove(id, current, pin), null),
  };
}
