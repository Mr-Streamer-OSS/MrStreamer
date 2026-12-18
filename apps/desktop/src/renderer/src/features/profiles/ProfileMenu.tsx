// The window bar's profile chip and the switcher it opens (Paper A): the active viewer's picture or
// initial, name and Kids mark in the bar; in the switcher every profile with the active one first
// and checked, a lock where opening one needs a PIN, and one row at the foot: Manage profiles for
// Main, Edit your profile for everyone else. Switching is the only change made here: adding and
// deleting people live in Manage profiles, away from it. A switch that needs a PIN asks for that
// one PIN below the list, names whose it is, and forgets it once done or closed. A failed switch
// says why with Retry. Switching, its saves and the window's reload belong to `profiles.ts`.
import { Popover } from "@base-ui/react/popover";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, House, Lock, Pencil, Users } from "lucide-react";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { isMainProfile, type LocalProfile } from "@mrstreamer/contracts/profiles";
import { t } from "@mrstreamer/core/i18n";
import { menuItem, menuSurface } from "../../components/ui/menu.ts";
import { cn } from "../../lib/utils.ts";
import { Avatar, Failure, nameOf, PinPrompt } from "./ProfileControls.tsx";
import { ProfileEditor } from "./ProfileEditor.tsx";
import { ProfileManager } from "./ProfileManager.tsx";
import {
  describeProfileError,
  pinRefused,
  profileListQuery,
  profileStatus,
  subscribeProfiles,
  switchProfile,
} from "./profiles.ts";

/** Which PIN opening `to` from `from` takes, as main decides it: none, theirs, or the household's. */
export function pinFor(
  from: LocalProfile | undefined,
  to: LocalProfile,
): "none" | "personal" | "household" {
  // Leaving Kids for an adult always takes one PIN: the adult's own if they have one.
  if (from?.kids && !to.kids) return to.pin ? "personal" : "household";

  return to.requirePin ? "personal" : "none";
}

/** What the PIN prompt says for opening `to`, and what it says when that PIN was wrong. */
export function pinWords(
  to: LocalProfile,
  needs: "personal" | "household",
  leavingKids: boolean,
): { heading: string; prompt: string; label: string; wrong: string } {
  const name = nameOf(to);

  if (needs === "household")
    return {
      heading: t("Household PIN"),
      prompt: t("{name} has no PIN. Enter the household PIN to leave Kids.", { name }),
      label: t("Household PIN"),
      wrong: t("That isn't the household PIN."),
    };

  return {
    heading: t("{name}'s PIN", { name }),
    prompt: leavingKids
      ? t("Enter {name}'s own PIN to leave Kids.", { name })
      : t("{name} needs their PIN to open.", { name }),
    label: t("{name}'s PIN", { name }),
    wrong: t("That isn't {name}'s PIN.", { name }),
  };
}

export function ProfileMenu() {
  const client = useQueryClient();
  const owner = useSyncExternalStore(subscribeProfiles, profileStatus).owner;
  const list = useQuery(profileListQuery());
  const profiles = (list.data ?? []).filter((profile) => !profile.deleting);
  const active = profiles.find((profile) => profile.id === owner?.id);
  const [open, setOpen] = useState(false);
  // Manage opens once the menu has closed, so the menu's focus return can't take the keyboard
  // from the sheet.
  const [managing, setManaging] = useState<"next" | boolean>(false);
  // The switch waiting for a PIN, and the PIN typed for it. Neither outlives the menu.
  const [asking, setAsking] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [wrongPin, setWrongPin] = useState(false);

  const profileButton = useRef<HTMLButtonElement>(null);
  const pinField = useRef<HTMLInputElement>(null);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const previous = useRef({ asking, managing });
  useLayoutEffect(() => {
    const before = previous.current;

    // The manage row has unmounted; return to the surviving profile chip.
    if (before.managing === true && managing === false) profileButton.current?.focus();
    else if (asking && !before.asking) pinField.current?.focus();
    else if (!asking && before.asking) rows.current.get(before.asking)?.focus();
    previous.current = { asking, managing };
  }, [asking, managing]);

  const forgetPin = () => {
    setAsking(null);
    setPin("");
    setWrongPin(false);
  };

  const change = useMutation({
    // The PIN stays out of the mutation's variables, which the query client keeps after it ends.
    mutationFn: (id: string) => switchProfile(client, id, pin || undefined),
    onSuccess: forgetPin,
    onError: (cause, id) => {
      if (!pinRefused(cause)) return setAsking(null);
      // Ask again: a PIN that was typed was wrong; none typed means main wanted one.
      setWrongPin(pin !== "");
      setPin("");
      setAsking(id);
      pinField.current?.focus();
    },
  });

  // One switch at a time; main would refuse a second while the first holds the profiles. Choosing
  // a profile starts over: digits typed for another never go with it.
  const send = (id: string) => {
    if (change.isPending) return;
    const to = profiles.find((profile) => profile.id === id);
    forgetPin();
    change.reset();

    if (to && pinFor(active, to) !== "none") setAsking(id);
    else change.mutate(id);
  };

  const failed = change.isError && !asking ? change.variables : null;
  const main = active ? isMainProfile(active.id) : false;
  const label = active ? t("Profile: {name}", { name: nameOf(active) }) : t("Profiles");
  const asked = profiles.find((profile) => profile.id === asking);
  const needs = asked ? pinFor(active, asked) : "none";
  const words = asked && needs !== "none" ? pinWords(asked, needs, !!active?.kids) : null;
  const ordered = active ? [active, ...profiles.filter((profile) => profile !== active)] : profiles;

  return (
    <Popover.Root
      open={open}
      onOpenChangeComplete={(opened) => {
        if (!opened && managing === "next") setManaging(true);
      }}
      onOpenChange={(next) => {
        setOpen(next);

        if (next) return;
        forgetPin();

        if (change.isError) change.reset();
      }}
    >
      <Popover.Trigger
        ref={profileButton}
        render={
          <button
            aria-label={label}
            title={label}
            onMouseDown={(event) => event.preventDefault()}
            className="ml-1 flex h-8 max-w-48 flex-none items-center gap-1.5 rounded-full bg-white/8 py-1 pr-2 pl-1 text-[0.8125rem] font-semibold outline-none hover:bg-white/12 focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        <Avatar profile={active} size={24} />
        {active && <span className="min-w-0 truncate">{nameOf(active)}</span>}
        {active?.kids && (
          <span className="flex-none rounded-full px-1.5 text-[0.6875rem] leading-4 font-semibold ring-1 ring-white/45">
            {t("Kids")}
          </span>
        )}
        <ChevronDown aria-hidden className="size-3.5 flex-none text-muted-foreground" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={8} className="z-[60]">
          <Popover.Popup
            aria-label={t("Profiles")}
            className={cn(
              menuSurface,
              "w-[17.5rem] max-h-[var(--available-height)] max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain text-[0.8125rem] leading-4 text-foreground",
            )}
          >
            {list.isError ? (
              <Failure
                text={describeProfileError(list.error)}
                onRetry={() => void list.refetch()}
              />
            ) : (
              <ul aria-label={t("Profiles")} aria-busy={list.isPending || undefined}>
                {ordered.map((profile) => {
                  const current = profile.id === owner?.id;
                  const locked = !current && pinFor(active, profile) !== "none";
                  const busy = change.isPending && change.variables === profile.id;

                  const note = [
                    isMainProfile(profile.id) ? t("Main") : profile.kids ? t("Kids") : null,
                    current ? t("Watching now") : null,
                  ]
                    .filter(Boolean)
                    .join(" · ");

                  return (
                    <li key={profile.id} aria-current={current || undefined}>
                      <button
                        ref={(element) => {
                          if (element) rows.current.set(profile.id, element);
                          else rows.current.delete(profile.id);
                        }}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => !current && send(profile.id)}
                        aria-busy={busy || undefined}
                        className={cn(
                          menuItem,
                          "flex min-h-10 w-full items-center gap-2.5 px-2 py-1.5 text-left focus-visible:ring-2 focus-visible:ring-white",
                          current ? "bg-accent" : "hover:bg-white/10",
                          asking === profile.id && "ring-2 ring-white",
                        )}
                      >
                        <Avatar profile={profile} size={26} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-semibold">{nameOf(profile)}</span>
                          {note && (
                            <span className="block text-xs leading-[14px] text-muted-foreground">
                              {note}
                            </span>
                          )}
                        </span>
                        {current ? (
                          <Check aria-hidden className="size-4 flex-none" strokeWidth={2.5} />
                        ) : busy ? (
                          <span className="text-xs text-muted-foreground">{t("Switching…")}</span>
                        ) : (
                          locked && (
                            <>
                              <Lock
                                aria-hidden
                                className="size-3.5 flex-none text-muted-foreground"
                              />
                              <span className="sr-only">{t("Needs a PIN")}</span>
                            </>
                          )
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="mx-0 my-1.5 h-px bg-white/8" />
            {asked && words && (
              <div className="border-b border-white/8 pb-1.5">
                <PinPrompt
                  field={pinField}
                  heading={
                    <p className="flex items-center gap-2 pb-2 font-semibold">
                      {needs === "household" ? (
                        <House aria-hidden className="size-4 text-muted-foreground" />
                      ) : (
                        <Avatar profile={asked} size={18} />
                      )}
                      {words.heading}
                    </p>
                  }
                  prompt={words.prompt}
                  label={words.label}
                  action={change.isPending ? t("Switching…") : t("Switch")}
                  busy={change.isPending}
                  wrong={wrongPin ? words.wrong : null}
                  pin={pin}
                  onPin={setPin}
                  onSubmit={() => {
                    if (pin && !change.isPending) change.mutate(asked.id);
                  }}
                  onCancel={forgetPin}
                />
              </div>
            )}
            {failed && (
              <Failure text={describeProfileError(change.error)} onRetry={() => send(failed)} />
            )}
            {active && list.isSuccess && (
              <button
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setOpen(false);
                  forgetPin();
                  setManaging("next");
                }}
                className={cn(
                  menuItem,
                  "flex h-9 w-full items-center gap-2.5 px-2 text-left hover:bg-white/10 focus-visible:bg-white/10",
                )}
              >
                {main ? (
                  <Users aria-hidden className="size-[15px] text-muted-foreground" />
                ) : (
                  <Pencil aria-hidden className="size-[15px] text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1 truncate">
                  {main ? t("Manage profiles") : t("Edit your profile")}
                </span>
              </button>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
      {managing === true &&
        (main ? (
          <ProfileManager overSettings onClose={() => setManaging(false)} />
        ) : (
          <ProfileEditor onClose={() => setManaging(false)} />
        ))}
    </Popover.Root>
  );
}
