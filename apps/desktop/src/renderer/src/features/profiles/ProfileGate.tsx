// The lock screen (Paper A7): the window after a launch whose viewer asks for their PIN. Main
// answers nothing personal until it unlocks, so the window shows only the brand, that viewer's
// picture, name and PIN field, and the other profiles. Choosing another opens it straight away, or
// asks for the PIN it needs here first. Its PIN lives only in this screen's state.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { ActiveProfile } from "@mrstreamer/contracts/profiles";
import { t } from "@mrstreamer/core/i18n";
import { BarFrame, Brand } from "../../components/WindowBar.tsx";
import { cn } from "../../lib/utils.ts";
import { Avatar, Failure, nameOf, PinPrompt, roleOf } from "./ProfileControls.tsx";
import { pinFor, pinWords } from "./ProfileMenu.tsx";
import { describeProfileError, pinRefused, profileListQuery, unlockProfile } from "./profiles.ts";

export function ProfileGate({ owner }: { owner: ActiveProfile }) {
  const client = useQueryClient();
  const list = useQuery(profileListQuery());
  const profiles = (list.data ?? []).filter((profile) => !profile.deleting);
  const locked = profiles.find((profile) => profile.id === owner.id);
  // The profile being opened: the locked viewer, unless another was chosen below.
  const [chosen, setChosen] = useState(owner.id);
  const [pin, setPin] = useState("");
  const [wrongPin, setWrongPin] = useState(false);
  const pinField = useRef<HTMLInputElement>(null);
  const target = profiles.find((profile) => profile.id === chosen) ?? locked;
  // Opening the locked viewer takes their PIN; another takes what a switch from them would.
  const needs = !target ? "none" : target === locked ? "personal" : pinFor(locked, target);

  const open = useMutation({
    // The PIN stays out of the mutation's variables, which the query client keeps after it ends.
    mutationFn: (id: string) => unlockProfile(client, id, pin || undefined),
    onError: (cause) => {
      if (!pinRefused(cause)) return;
      setWrongPin(pin !== "");
      setPin("");
      pinField.current?.focus();
    },
  });

  useEffect(() => {
    if (needs !== "none") pinField.current?.focus();
  }, [chosen, needs]);

  const choose = (id: string) => {
    if (open.isPending) return;
    setChosen(id);
    setPin("");
    setWrongPin(false);
    open.reset();
    const next = profiles.find((profile) => profile.id === id);

    if (next && next !== locked && pinFor(locked, next) === "none") open.mutate(id);
  };

  const words =
    target && needs !== "none"
      ? target === locked
        ? {
            prompt: t("{name} needs their PIN to open.", { name: nameOf(target) }),
            label: t("{name}'s PIN", { name: nameOf(target) }),
            wrong: t("That isn't {name}'s PIN.", { name: nameOf(target) }),
          }
        : pinWords(target, needs, !!locked?.kids)
      : null;

  return (
    <>
      <BarFrame>
        <Brand />
      </BarFrame>
      <main className="grid min-h-[calc(100vh-3.25rem)] place-items-center overflow-y-auto px-4 py-10 text-sm">
        {list.isError ? (
          <Failure text={describeProfileError(list.error)} onRetry={() => void list.refetch()} />
        ) : !target ? (
          <p aria-busy className="text-muted-foreground">
            {t("Loading…")}
          </p>
        ) : (
          <div className="flex w-full max-w-[22.5rem] flex-col items-center">
            <Avatar profile={target} size={72} />
            <h1 className="pt-4 text-xl font-semibold">{nameOf(target)}</h1>
            <p className="text-muted-foreground">{roleOf(target)}</p>
            {words ? (
              <div className="w-full pt-6 [&_form]:px-0 [&_p]:text-center">
                <PinPrompt
                  field={pinField}
                  prompt={words.prompt}
                  label={words.label}
                  action={open.isPending ? t("Opening…") : t("Open")}
                  busy={open.isPending}
                  wrong={wrongPin ? words.wrong : null}
                  pin={pin}
                  onPin={setPin}
                  onSubmit={() => {
                    if (pin && !open.isPending) open.mutate(target.id);
                  }}
                />
              </div>
            ) : (
              open.isPending && <p className="pt-6 text-muted-foreground">{t("Opening…")}</p>
            )}
            {open.isError && !pinRefused(open.error) && (
              <div className="w-full pt-3">
                <Failure
                  text={describeProfileError(open.error)}
                  onRetry={() => open.mutate(target.id)}
                />
              </div>
            )}
            {profiles.length > 1 && (
              <ul
                aria-label={t("Other profiles")}
                className="mt-10 flex w-full flex-wrap justify-center gap-2 border-t border-white/8 pt-8"
              >
                {profiles
                  .filter((profile) => profile !== target)
                  .map((profile) => (
                    <li key={profile.id}>
                      <button
                        onClick={() => choose(profile.id)}
                        className={cn(
                          "flex w-20 flex-col items-center gap-1.5 rounded-xl px-1 py-2 outline-none hover:bg-white/8 focus-visible:ring-2 focus-visible:ring-ring",
                        )}
                      >
                        <Avatar profile={profile} size={44} />
                        <span className="max-w-full truncate font-semibold">{nameOf(profile)}</span>
                        {profile.kids && (
                          <span className="text-xs leading-[14px] text-muted-foreground">
                            {t("Kids")}
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
              </ul>
            )}
          </div>
        )}
      </main>
    </>
  );
}
