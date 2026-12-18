// Manage profiles (Paper A12, A13, A14, A2, A5), Main's one sheet for the household, opened from the
// switcher or Settings while Default is active. Default is always Main: only Main adds and deletes
// people, chooses which are kids profiles and exactly what each may open, and sets the household PIN
// and kids profiles' PINs. Once a household PIN is set, the sheet asks for it first and uses it for
// every change it makes; it lives only in this sheet's state and goes with it.
//
// The list on the left picks what the right shows: Main's own picture and PIN, an adult to make a
// kids profile or delete, a kids profile's approvals, PIN and deletion, a new person, or the
// household PIN. Approvals name one source each: a channel, movie or series in one subscription, or
// one download or recording on this device. Kids changes are a draft until Save, which replaces the
// whole policy; a refused save keeps the draft, and closing with unsaved changes asks first. A new
// kids profile is saved with its empty approvals at once, so a failure leaves no profile behind.
import { Dialog } from "@base-ui/react/dialog";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { CircleAlert, Crown, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  DEFAULT_PROFILE_ID,
  type KidsApproval,
  type KidsPolicy,
  type LocalProfile,
  type ProfilePicture,
} from "@mrstreamer/contracts/profiles";
import type { OwnedId } from "@mrstreamer/contracts/subscription";
import type { Title, TitleKind } from "@mrstreamer/contracts/ondemand";
import { formatDate, t } from "@mrstreamer/core/i18n";
import { Sheet } from "../../components/Sheet.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { NativeCheckbox } from "../../components/ui/checkbox.tsx";
import { SearchField } from "../../components/ui/search-field.tsx";
import { downloadsQuery } from "../../lib/downloads.ts";
import { call } from "../../lib/ipc.ts";
import { queries, subscriptionName } from "../../lib/queries.ts";
import { cn } from "../../lib/utils.ts";
import { defined } from "@mrstreamer/core/defined";
import {
  Avatar,
  Failure,
  nameOf,
  PIN_MIN,
  PicturePicker,
  PinInput,
  PinPrompt,
} from "./ProfileControls.tsx";
import { ProfileSettings } from "./ProfileEditor.tsx";
import {
  createProfile,
  describeProfileError,
  pinRefused,
  profileListQuery,
  readKidsPolicy,
  removeProfile,
  saveKidsPolicy,
} from "./profiles.ts";

/** Each kids profile's approvals, by profile id, in the order the policy listed them. */
type Draft = ReadonlyMap<string, readonly KidsApproval[]>;

/** What the right side shows: a profile by id, a new person, or the household PIN. */
type Pane =
  | { readonly kind: "profile"; readonly id: string }
  | { readonly kind: "new" }
  | { readonly kind: "household" };

const MAIN_PANE: Pane = { kind: "profile", id: DEFAULT_PROFILE_ID };

const sameApproval = (a: KidsApproval, b: KidsApproval) =>
  a.kind === b.kind &&
  a.id === b.id &&
  ("subscriptionId" in a ? a.subscriptionId : null) ===
    ("subscriptionId" in b ? b.subscriptionId : null);

/** Each online approval's kind, as its row names it. */
const KIND_LABELS = {
  channel: () => t("Channel"),
  movie: () => t("Movie"),
  series: () => t("Series"),
} as const;

/** How many results of each kind a search shows; a closer search finds the rest. */
const SHOWN = 20;

/** The longest name main accepts, after trimming. */
const NAME_MAX = 80;

/** Why a new PIN can't be saved yet, if it can't. */
const newPinProblem = (pin: string, again: string) =>
  pin.length < PIN_MIN
    ? t("A PIN has 4 to 12 digits.")
    : pin !== again
      ? t("The PINs don't match.")
      : null;

/** How many kids profiles the draft changes against the saved policy. */
function changedProfiles(policy: KidsPolicy, draft: Draft): number {
  const ids = new Set([...draft.keys(), ...policy.profiles.map((row) => row.id)]);
  const saved = new Map(policy.profiles.map((row) => [row.id, row.approved]));

  return [...ids].filter((id) => {
    const before = saved.get(id);
    const after = draft.get(id);

    return (
      !before ||
      !after ||
      before.length !== after.length ||
      before.some((each) => !after.some((other) => sameApproval(each, other)))
    );
  }).length;
}

export function ProfileManager({
  onClose,
  overSettings = false,
}: {
  onClose: () => void;
  overSettings?: boolean;
}) {
  const client = useQueryClient();
  const list = useQuery(profileListQuery());
  const [pin, setPin] = useState("");
  const [wrongPin, setWrongPin] = useState(false);
  const [locked, setLocked] = useState(false);
  const [policy, setPolicy] = useState<KidsPolicy | null>(null);
  const [draft, setDraft] = useState<Draft>(new Map());
  const [pane, setPane] = useState<Pane>(MAIN_PANE);
  const [leaving, setLeaving] = useState(false);
  const [deleting, setDeleting] = useState<LocalProfile | null>(null);
  const pinField = useRef<HTMLInputElement>(null);

  // Without a PIN this answers only while none is set; otherwise main asks for it.
  const unlock = useMutation({
    mutationFn: () => readKidsPolicy(pin || undefined),
    onSuccess: (read) => {
      setPolicy(read);
      setDraft(new Map(read.profiles.map((row) => [row.id, row.approved])));
      setWrongPin(false);
    },
    onError: (cause) => {
      if (!pinRefused(cause)) return;
      setLocked(true);
      setWrongPin(pin !== "");
      setPin("");
      pinField.current?.focus();
    },
  });

  const { mutate: probe } = unlock;
  useEffect(() => probe(), [probe]);
  // The prompt appears only once main asked for the PIN; the keyboard goes to it then.
  useEffect(() => {
    if (locked) pinField.current?.focus();
  }, [locked]);

  const save = useMutation({
    mutationFn: () =>
      saveKidsPolicy(client, {
        pin: policy?.protected ? pin : undefined,
        newPin: undefined,
        profiles: [...draft].map(([id, approved]) => ({ id, approved: [...approved] })),
      }),
    onSuccess: (saved) => {
      setPolicy(saved);
      setDraft(new Map(saved.profiles.map((row) => [row.id, row.approved])));
    },
  });

  const profiles = list.data ?? [];
  const unsaved = policy ? changedProfiles(policy, draft) : 0;
  // A kids profile needs the household PIN; the first one is set before saving any.
  const needsHouseholdPin = !!policy && !policy.protected && draft.size > 0;

  const close = () => {
    if (unsaved > 0 && !leaving) setLeaving(true);
    else onClose();
  };

  // Any change to the draft answers the question to close and the last failed save.
  const changeDraft = (next: Draft) => {
    setDraft(next);
    setLeaving(false);
    save.reset();
  };

  const setKids = (profile: LocalProfile, kids: boolean) => {
    const next = new Map(draft);

    // A new kids profile starts with nothing approved: an allowlist, not a filter.
    if (kids) next.set(profile.id, draft.get(profile.id) ?? []);
    else next.delete(profile.id);
    changeDraft(next);
  };

  // Main saved a new kids profile with its empty approvals: both the policy and the draft have it.
  const created = (profile: LocalProfile, newPin: string | undefined) => {
    if (newPin) setPin(newPin);

    if (policy && profile.kids) {
      setPolicy({
        protected: true,
        profiles: [...policy.profiles, { id: profile.id, approved: [] }],
      });
      setDraft(new Map(draft).set(profile.id, []));
    }

    setPane({ kind: "profile", id: profile.id });
  };

  const removed = (id: string) => {
    if (policy) setPolicy({ ...policy, profiles: policy.profiles.filter((row) => row.id !== id) });
    const next = new Map(draft);
    next.delete(id);
    setDraft(next);
    setPane(MAIN_PANE);
  };

  // A person whose deletion stopped partway shows only in the list, with its Retry.
  const selected =
    pane.kind === "profile"
      ? profiles.find((each) => each.id === pane.id && !each.deleting)
      : undefined;

  return (
    <Sheet onClose={close} overSettings={overSettings} initialFocus={pinField}>
      <div className="flex min-h-full flex-col bg-black text-sm text-foreground">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-8 pt-7 pr-16 pb-2">
          <Dialog.Title className="mr-auto text-2xl font-semibold">
            {t("Manage profiles")}
          </Dialog.Title>
          {policy && (
            <>
              <span className="text-muted-foreground">
                {policy.protected ? t("Household PIN · set") : t("No household PIN yet")}
              </span>
              <Button size="sm" variant="secondary" onClick={() => setPane({ kind: "household" })}>
                {policy.protected ? t("Change") : t("Set")}
              </Button>
            </>
          )}
        </div>
        {policy ? (
          <>
            <div className="grid flex-1 gap-8 px-8 pt-4 pb-6 md:grid-cols-[15rem_1fr]">
              <section
                aria-labelledby="profiles-list"
                className="md:border-r md:border-white/8 md:pr-6"
              >
                <h3 id="profiles-list" className="pb-2 font-semibold">
                  {t("Profiles")}
                </h3>
                {list.isError ? (
                  <Failure
                    text={describeProfileError(list.error)}
                    onRetry={() => void list.refetch()}
                  />
                ) : (
                  <ul className="flex flex-col gap-0.5">
                    {profiles.map((profile) => (
                      <PersonRow
                        key={profile.id}
                        profile={profile}
                        kids={draft.has(profile.id)}
                        count={draft.get(profile.id)?.length ?? 0}
                        selected={pane.kind === "profile" && pane.id === profile.id}
                        pin={policy.protected ? pin : undefined}
                        onSelect={() => setPane({ kind: "profile", id: profile.id })}
                        onRemoved={() => removed(profile.id)}
                      />
                    ))}
                    <li>
                      <button
                        onClick={() => setPane({ kind: "new" })}
                        aria-pressed={pane.kind === "new"}
                        className={cn(
                          "flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2 text-left outline-none hover:bg-white/8 focus-visible:ring-2 focus-visible:ring-ring",
                          pane.kind === "new" && "bg-accent",
                        )}
                      >
                        <Plus aria-hidden className="size-4" />
                        {t("New profile")}
                      </button>
                    </li>
                  </ul>
                )}
              </section>
              <div className="min-w-0">
                {pane.kind !== "profile" ? (
                  pane.kind === "new" ? (
                    <NewPerson
                      householdPin={policy.protected ? pin : undefined}
                      onCreated={created}
                      onCancel={() => setPane(MAIN_PANE)}
                    />
                  ) : (
                    <HouseholdPin
                      policy={policy}
                      pin={pin}
                      onSaved={(saved, newPin) => {
                        setPin(newPin);
                        setPolicy(saved);
                        setPane(MAIN_PANE);
                      }}
                      onCancel={() => setPane(MAIN_PANE)}
                    />
                  )
                ) : !selected ? null : selected.id === DEFAULT_PROFILE_ID ? (
                  <ProfileSettings
                    key={selected.id}
                    profile={selected}
                    self
                    footer={
                      <div className="flex gap-3 border-b border-white/8 py-3">
                        <Crown aria-hidden className="mt-0.5 size-4 flex-none" />
                        <div>
                          <p className="font-medium">{t("Main profile")}</p>
                          <p className="text-muted-foreground">
                            {t(
                              "Only Main adds and deletes profiles and sets Kids approvals. Default stays Main.",
                            )}
                          </p>
                        </div>
                      </div>
                    }
                  />
                ) : (
                  <Person
                    key={selected.id}
                    profile={selected}
                    kids={draft.has(selected.id)}
                    savedKids={policy.profiles.some((row) => row.id === selected.id)}
                    householdPin={policy.protected ? pin : undefined}
                    approved={draft.get(selected.id) ?? []}
                    onKids={(kids) => setKids(selected, kids)}
                    onApproved={(approved) =>
                      changeDraft(new Map(draft).set(selected.id, approved))
                    }
                    onDelete={() => setDeleting(selected)}
                  />
                )}
              </div>
            </div>
            {(unsaved > 0 || save.isError) && (
              <div
                role="region"
                aria-label={t("Unsaved changes")}
                className="sticky bottom-0 flex flex-wrap items-center gap-3 border-t border-white/8 bg-black px-8 py-4"
              >
                <p
                  className="mr-auto min-w-0 flex-1"
                  role={save.isError || leaving ? "alert" : undefined}
                >
                  {leaving
                    ? t("Close without saving {count} changes?", { count: unsaved })
                    : save.isError
                      ? describeProfileError(save.error)
                      : needsHouseholdPin
                        ? t("Set a household PIN before saving a kids profile.")
                        : t("{count} unsaved changes", { count: unsaved })}
                </p>
                {leaving ? (
                  <>
                    <Button size="sm" variant="ghost" onClick={() => setLeaving(false)}>
                      {t("Keep editing")}
                    </Button>
                    <Button size="sm" variant="destructive" onClick={onClose}>
                      {t("Discard")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        changeDraft(new Map(policy.profiles.map((row) => [row.id, row.approved])))
                      }
                    >
                      {t("Discard")}
                    </Button>
                    {needsHouseholdPin ? (
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => setPane({ kind: "household" })}
                      >
                        {t("Set household PIN")}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="primary"
                        aria-busy={save.isPending || undefined}
                        onClick={() => !save.isPending && save.mutate()}
                      >
                        {save.isPending ? t("Saving…") : t("Save")}
                      </Button>
                    )}
                  </>
                )}
              </div>
            )}
          </>
        ) : locked ? (
          <div className="mt-6 max-w-[22rem] px-8 [&_form]:px-0">
            <PinPrompt
              field={pinField}
              prompt={t("Enter the PIN to manage profiles.")}
              label={t("Household PIN")}
              action={t("Unlock")}
              busy={unlock.isPending}
              wrong={wrongPin ? t("That isn't the household PIN.") : null}
              pin={pin}
              onPin={setPin}
              onSubmit={() => {
                if (pin && !unlock.isPending) unlock.mutate();
              }}
            />
            {unlock.isError && !pinRefused(unlock.error) && (
              <p role="alert" className="pt-2">
                {describeProfileError(unlock.error)}
              </p>
            )}
          </div>
        ) : unlock.isError ? (
          <div className="mt-6 px-8">
            <Failure text={describeProfileError(unlock.error)} onRetry={() => unlock.mutate()} />
          </div>
        ) : (
          <p aria-busy className="mt-6 px-8 text-muted-foreground">
            {t("Loading…")}
          </p>
        )}
      </div>
      {deleting && (
        <DeleteDialog
          profile={deleting}
          pin={policy?.protected ? pin : undefined}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            removed(deleting.id);
            setDeleting(null);
          }}
        />
      )}
    </Sheet>
  );
}

/** One person in the list: who, what they are, and for a deletion that stopped, its Retry. */
function PersonRow({
  profile,
  kids,
  count,
  selected,
  pin,
  onSelect,
  onRemoved,
}: {
  profile: LocalProfile;
  kids: boolean;
  count: number;
  selected: boolean;
  pin: string | undefined;
  onSelect: () => void;
  onRemoved: () => void;
}) {
  const client = useQueryClient();
  const name = nameOf(profile);

  const retry = useMutation({
    mutationFn: () => removeProfile(client, profile.id, pin),
    onSuccess: onRemoved,
  });

  if (profile.deleting)
    return (
      <li className="flex min-h-11 items-center gap-2.5 px-2">
        <Avatar profile={profile} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{name}</span>
          <span className="block text-xs leading-[14px] text-muted-foreground">
            {retry.isError ? describeProfileError(retry.error) : t("Deleting didn't finish")}
          </span>
        </span>
        <Button
          size="sm"
          variant="secondary"
          aria-label={t("Retry deleting {name}", { name })}
          aria-busy={retry.isPending || undefined}
          onClick={() => !retry.isPending && retry.mutate()}
        >
          {retry.isPending ? t("Deleting…") : t("Retry")}
        </Button>
      </li>
    );

  const note =
    profile.id === DEFAULT_PROFILE_ID
      ? t("Main · You")
      : kids
        ? count > 0
          ? `${t("Kids")} · ${t("{count} allowed", { count })}`
          : t("Kids · Nothing allowed yet")
        : profile.pin
          ? t("Adult · own PIN")
          : t("Adult");

  return (
    <li>
      <button
        onClick={onSelect}
        aria-pressed={selected}
        className={cn(
          "flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-white/8 focus-visible:ring-2 focus-visible:ring-ring",
          selected && "bg-accent",
        )}
      >
        <Avatar profile={profile} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{name}</span>
          <span className="block text-xs leading-[14px] text-muted-foreground">{note}</span>
        </span>
      </button>
    </li>
  );
}

/**
 * Another person, as Main sees them: an adult to make a kids profile or delete, or a kids profile
 * with what it may open, its own PIN, a way back to adult, and deletion.
 */
function Person({
  profile,
  kids,
  savedKids,
  householdPin,
  approved,
  onKids,
  onApproved,
  onDelete,
}: {
  profile: LocalProfile;
  kids: boolean;
  savedKids: boolean;
  householdPin: string | undefined;
  approved: readonly KidsApproval[];
  onKids: (kids: boolean) => void;
  onApproved: (approved: readonly KidsApproval[]) => void;
  onDelete: () => void;
}) {
  const name = nameOf(profile);

  const toggle = (approval: KidsApproval, on: boolean) => {
    const rest = approved.filter((each) => !sameApproval(each, approval));
    onApproved(on ? [...rest, approval] : rest);
  };

  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-4">
        <Avatar profile={profile} size={56} />
        <div className="min-w-0">
          <p className="truncate text-xl font-semibold">{name}</p>
          <p className="text-muted-foreground">
            {kids
              ? t("Kids profile · opens only what you allow here")
              : t("Adult profile · opens everything")}
          </p>
        </div>
      </div>
      {kids && (
        <div className="mt-6">
          <Approvals
            name={name}
            approved={approved}
            isApproved={(approval) => approved.some((each) => sameApproval(each, approval))}
            onToggle={toggle}
          />
          <p className="pt-4 text-muted-foreground">
            {t(
              "Each approval is one source. Approving a channel's HD stream doesn't approve its SD stream, another provider or a downloaded copy.",
            )}
          </p>
        </div>
      )}
      {kids && savedKids && (
        <section aria-label={t("{name}'s PIN", { name })} className="mt-4">
          <ProfileSettings
            profile={profile}
            self={false}
            header={false}
            {...(householdPin ? { householdPin } : {})}
          />
        </section>
      )}
      <div className="mt-8 border-t border-white/8 pt-4">
        <p className="pb-3 font-semibold">{name}</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => onKids(!kids)}>
            {kids
              ? t("Make {name} an adult profile", { name })
              : t("Make {name} a kids profile", { name })}
          </Button>
          <Button size="sm" variant="destructive" onClick={onDelete}>
            <Trash2 aria-hidden />
            {t("Delete {name}…", { name })}
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * A new person (A13, A3, A14): name, adult or kids, picture. The first kids profile sets the
 * household PIN with it. Main saves a kids profile together with its empty approvals, so a failed
 * save leaves no profile behind, unrestricted or not; the form stays filled for Retry.
 */
function NewPerson({
  householdPin,
  onCreated,
  onCancel,
}: {
  householdPin: string | undefined;
  onCreated: (profile: LocalProfile, newPin: string | undefined) => void;
  onCancel: () => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [kids, setKids] = useState(false);
  const [picture, setPicture] = useState<ProfilePicture | null>(null);
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [checked, setChecked] = useState(false);
  const ids = useId();
  const trimmed = name.trim();
  const shown = trimmed || t("This profile");
  const firstPin = kids && !householdPin;

  const problem = !trimmed
    ? t("Enter a name.")
    : firstPin
      ? newPinProblem(newPin, confirmPin)
      : null;

  const create = useMutation({
    // The PINs stay out of the mutation's variables, which the query client keeps after it ends.
    mutationFn: () =>
      createProfile(client, {
        name: trimmed,
        kids,
        picture,
        ...defined({ pin: householdPin, newPin: firstPin ? newPin : undefined }),
      }),
    onSuccess: (profile) => onCreated(profile, firstPin ? newPin : undefined),
  });

  const submit = () => {
    setChecked(true);

    if (!problem && !create.isPending) create.mutate();
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className="flex max-w-[40rem] flex-col"
    >
      <h3 className="text-xl font-semibold">{kids ? t("New kids profile") : t("New profile")}</h3>
      {create.isError && (
        <div role="alert" className="mt-4 flex gap-3 rounded-xl p-4 ring-1 ring-destructive/60">
          <CircleAlert aria-hidden className="mt-0.5 size-4 flex-none text-destructive" />
          <div className="min-w-0">
            <p className="font-semibold">{t("{name} wasn't created", { name: shown })}</p>
            {kids && (
              <p>
                {t("Nothing was saved, so there is no {name} profile without Kids limits.", {
                  name: trimmed,
                })}
              </p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                size="sm"
                variant="primary"
                aria-busy={create.isPending || undefined}
              >
                {t("Retry")}
              </Button>
              <span className="text-muted-foreground">{describeProfileError(create.error)}</span>
            </div>
          </div>
        </div>
      )}
      <label htmlFor={`${ids}-name`} className="mt-5 pb-2 font-semibold">
        {t("Name")}
      </label>
      <Input
        id={`${ids}-name`}
        compact
        autoFocus
        maxLength={NAME_MAX}
        value={name}
        aria-invalid={(checked && !trimmed) || undefined}
        onChange={(event) => setName(event.target.value)}
        className="max-w-80"
      />
      <p id={`${ids}-kind`} className="mt-5 pb-2 font-semibold">
        {t("Profile")}
      </p>
      <div role="radiogroup" aria-labelledby={`${ids}-kind`} className="flex gap-1">
        {[false, true].map((each) => (
          <button
            key={String(each)}
            type="button"
            role="radio"
            aria-checked={kids === each}
            tabIndex={kids === each ? 0 : -1}
            onClick={() => setKids(each)}
            onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
              event.preventDefault();
              setKids(!each);
              (
                event.currentTarget.parentElement?.children[each ? 0 : 1] as HTMLElement | undefined
              )?.focus();
            }}
            className={cn(
              "h-8 rounded-full px-3.5 text-[0.8125rem] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
              kids === each
                ? "bg-white/14 font-semibold text-foreground"
                : "text-muted-foreground hover:bg-white/8",
            )}
          >
            {each ? t("Kids") : t("Adult")}
          </button>
        ))}
      </div>
      <p className="mt-5 pb-3 font-semibold">{t("Picture")}</p>
      <PicturePicker
        profile={undefined}
        name={trimmed || "?"}
        value={picture}
        onChange={setPicture}
      />
      <p className="pt-2 text-muted-foreground">
        {t("Arrow keys move, Space picks. {name} can change it later.", { name: shown })}
      </p>
      {firstPin && (
        <section aria-labelledby={`${ids}-pin`} className="mt-5">
          <h4 id={`${ids}-pin`} className="font-semibold">
            {t("Set a household PIN")}
          </h4>
          <p className="pb-2 text-muted-foreground">
            {t(
              "Needed to manage profiles, add or delete one, and leave Kids for an adult without their own PIN.",
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <div className="w-40">
              <PinInput
                label={t("New PIN")}
                value={newPin}
                onChange={setNewPin}
                invalid={checked && !!problem && !!trimmed}
              />
            </div>
            <div className="w-40">
              <PinInput
                label={t("Confirm PIN")}
                value={confirmPin}
                onChange={setConfirmPin}
                invalid={checked && !!problem && !!trimmed}
              />
            </div>
          </div>
        </section>
      )}
      <p className="mt-5 text-muted-foreground">
        {kids
          ? t("{name} starts with nothing allowed. Choose what {name} can open after creating.", {
              name: shown,
            })
          : t("{name} opens with one click until {name} sets a PIN.", { name: shown })}
      </p>
      {checked && problem && (
        <p role="alert" className="pt-2 text-destructive">
          {problem}
        </p>
      )}
      {!create.isError && (
        <div className="mt-5 flex gap-3">
          <Button
            type="submit"
            size="sm"
            variant="primary"
            aria-busy={create.isPending || undefined}
          >
            {create.isPending
              ? t("Adding…")
              : trimmed
                ? t("Create {name}", { name: trimmed })
                : t("Create")}
          </Button>
          <Button size="sm" variant="ghost" onClick={onCancel}>
            {t("Cancel")}
          </Button>
        </div>
      )}
      {create.isError && (
        <div className="mt-5">
          <Button size="sm" variant="ghost" onClick={onCancel}>
            {t("Cancel")}
          </Button>
        </div>
      )}
    </form>
  );
}

/** Sets or changes the household PIN, keeping the saved approvals as they are. */
function HouseholdPin({
  policy,
  pin,
  onSaved,
  onCancel,
}: {
  policy: KidsPolicy;
  pin: string;
  onSaved: (policy: KidsPolicy, newPin: string) => void;
  onCancel: () => void;
}) {
  const client = useQueryClient();
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [checked, setChecked] = useState(false);
  const problem = newPinProblem(newPin, confirmPin);

  const save = useMutation({
    mutationFn: () =>
      saveKidsPolicy(client, {
        pin: policy.protected ? pin : undefined,
        newPin,
        profiles: [...policy.profiles],
      }),
    onSuccess: (saved) => onSaved(saved, newPin),
  });

  return (
    <form
      className="flex max-w-[34rem] flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        setChecked(true);

        if (!problem && !save.isPending) save.mutate();
      }}
    >
      <h3 className="text-xl font-semibold">
        {policy.protected ? t("Change household PIN") : t("Set a household PIN")}
      </h3>
      <p className="pt-1 pb-4 text-muted-foreground">
        {t(
          "Needed to manage profiles, add or delete one, and leave Kids for an adult without their own PIN.",
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        <div className="w-40">
          <PinInput
            label={t("New PIN")}
            value={newPin}
            onChange={setNewPin}
            invalid={checked && !!problem}
          />
        </div>
        <div className="w-40">
          <PinInput
            label={t("Confirm PIN")}
            value={confirmPin}
            onChange={setConfirmPin}
            invalid={checked && !!problem}
          />
        </div>
      </div>
      <p className="pt-2 text-muted-foreground">{t("A PIN has 4 to 12 digits.")}</p>
      {(save.isError || (checked && problem)) && (
        <p role="alert" className="pt-2 text-destructive">
          {save.isError ? describeProfileError(save.error) : problem}
        </p>
      )}
      <div className="mt-5 flex gap-3">
        <Button type="submit" size="sm" variant="primary" aria-busy={save.isPending || undefined}>
          {save.isPending ? t("Saving…") : t("Save")}
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t("Cancel")}
        </Button>
      </div>
    </form>
  );
}

/**
 * Deleting a person, deliberately (A5): what goes with them and what stays, then Delete. A refused
 * deletion closes and the list shows the person as deleting with Retry, since main keeps the
 * tombstone.
 */
function DeleteDialog({
  profile,
  pin,
  onClose,
  onDeleted,
}: {
  profile: LocalProfile;
  pin: string | undefined;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const client = useQueryClient();
  const name = nameOf(profile);
  const cancel = useRef<HTMLButtonElement>(null);

  const remove = useMutation({
    mutationFn: () => removeProfile(client, profile.id, pin),
    onSuccess: onDeleted,
  });

  return (
    <Dialog.Root open onOpenChange={(open) => !open && !remove.isPending && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-[70] bg-black/65" />
        <Dialog.Popup
          initialFocus={cancel}
          className="fixed top-1/2 left-1/2 z-[70] flex w-[25rem] max-w-[calc(100vw-2rem)] -translate-1/2 flex-col rounded-2xl bg-popover p-6 text-sm text-foreground shadow-2xl ring-1 ring-white/12 outline-none"
        >
          <Dialog.Title className="text-lg font-semibold">
            {t("Delete {name}?", { name })}
          </Dialog.Title>
          <p className="text-muted-foreground">{t("This can't be undone.")}</p>
          <p className="pt-4 font-semibold">{t("Goes with {name}", { name })}</p>
          <p>{t("Watchlist, favourites, recent channels, progress, watched marks and settings")}</p>
          <p className="pt-3 font-semibold">{t("Stays")}</p>
          <p>{t("Downloads, recordings, subscriptions, guides and every other profile")}</p>
          {remove.isError && (
            <p role="alert" className="pt-3 text-destructive">
              {describeProfileError(remove.error)}
            </p>
          )}
          <div className="mt-6 flex justify-end gap-2">
            <Button ref={cancel} size="sm" variant="secondary" onClick={onClose}>
              {t("Cancel")}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              aria-busy={remove.isPending || undefined}
              onClick={() => !remove.isPending && remove.mutate()}
            >
              {remove.isPending ? t("Deleting…") : t("Delete {name}", { name })}
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * What one kids profile may open: a search over the adult viewer's channels, movies and series,
 * what is already approved online, and every download and recording on this device.
 */
function Approvals({
  name,
  approved,
  isApproved,
  onToggle,
}: {
  name: string;
  approved: readonly KidsApproval[];
  isApproved: (approval: KidsApproval) => boolean;
  onToggle: (approval: KidsApproval, on: boolean) => void;
}) {
  const [text, setText] = useState("");
  const query = text.trim();
  const subscriptions = useQuery(queries.subscriptions());
  const channels = useQuery(queries.search(query));
  const titles = useQuery(queries.titleSearch(query));
  const downloads = useQuery(downloadsQuery());

  const recordings = useQuery({
    queryKey: ["profiles", "manage", "recordings"],
    queryFn: () => call("recordings.list"),
    gcTime: 0,
  });

  const source = (subscriptionId: string) => {
    const subscription = subscriptions.data?.find((each) => each.id === subscriptionId);

    return subscription ? subscriptionName(subscription) : t("Not available");
  };

  const online = approved.flatMap((each) => ("subscriptionId" in each ? [each] : []));
  const approvedChannels = online.filter((each) => each.kind === "channel");
  const known = useQuery(queries.channelsOf(approvedChannels));

  const movies = useQuery(
    queries.titles(
      "movie",
      online.filter((each) => each.kind === "movie"),
    ),
  );

  const series = useQuery(
    queries.titles(
      "series",
      online.filter((each) => each.kind === "series"),
    ),
  );

  const choice = (approval: KidsApproval, label: string, detail: string) => (
    <Choice
      key={`${approval.kind}:${"subscriptionId" in approval ? approval.subscriptionId : ""}:${approval.id}`}
      label={label}
      detail={detail}
      checked={isApproved(approval)}
      onChange={(on) => onToggle(approval, on)}
    />
  );

  // A title gathers versions, from one subscription or several; each is approved on its own and
  // named by the provider so two versions never read alike.
  const versions = (kind: TitleKind, items: readonly Title[]) =>
    items.flatMap((title) =>
      title.versions.map((version) =>
        choice(
          { kind, subscriptionId: version.subscriptionId, id: version.id },
          title.title,
          `${version.name ?? title.name} · ${source(version.subscriptionId)}`,
        ),
      ),
    );

  const titleOf = (kind: TitleKind, approval: OwnedId) =>
    (kind === "movie" ? movies : series).data?.find((title) =>
      title.versions.some(
        (version) =>
          version.subscriptionId === approval.subscriptionId && version.id === approval.id,
      ),
    );

  // Names for what is approved online come from three reads; the first in trouble speaks for them.
  const naming =
    [known, movies, series].find((read) => read.isError) ??
    [known, movies, series].find((read) => read.isPending && read.fetchStatus !== "idle") ??
    known;

  return (
    <section aria-labelledby="kids-approvals" className="min-w-0">
      <h3 id="kids-approvals" className="pb-2 font-semibold">
        {t("What {name} can open", { name })}
      </h3>
      <SearchField
        aria-label={t("Search channels, movies and series")}
        placeholder={t("Search channels, movies and series")}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      {query && (
        <>
          <Group
            title={t("Channels")}
            state={channels}
            items={(channels.data ?? [])
              .slice(0, SHOWN)
              .flatMap((channel) =>
                channel.variants.map((variant) =>
                  choice(
                    { kind: "channel", subscriptionId: channel.subscriptionId, id: variant.id },
                    channel.title,
                    `${variant.name} · ${source(channel.subscriptionId)}`,
                  ),
                ),
              )}
          />
          <Group
            title={t("Movies")}
            state={titles}
            items={versions("movie", titles.data?.movies.slice(0, SHOWN) ?? [])}
          />
          <Group
            title={t("Series")}
            state={titles}
            items={versions("series", titles.data?.series.slice(0, SHOWN) ?? [])}
          />
        </>
      )}
      <Group
        title={t("Approved online")}
        state={naming}
        items={online.map((approval) =>
          choice(
            approval,
            (approval.kind === "channel"
              ? known.data?.find(
                  (channel) =>
                    channel.subscriptionId === approval.subscriptionId &&
                    channel.variants.some((variant) => variant.id === approval.id),
                )?.title
              : titleOf(approval.kind, approval)?.title) ?? t("Not available"),
            [
              KIND_LABELS[approval.kind](),
              approval.kind === "channel"
                ? known.data
                    ?.filter((channel) => channel.subscriptionId === approval.subscriptionId)
                    .flatMap((channel) => channel.variants)
                    .find((variant) => variant.id === approval.id)?.name
                : titleOf(approval.kind, approval)?.versions.find(
                    (version) =>
                      version.subscriptionId === approval.subscriptionId &&
                      version.id === approval.id,
                  )?.name,
              source(approval.subscriptionId),
              approval.id,
            ]
              .filter(Boolean)
              .join(" · "),
          ),
        )}
      />
      <Group
        title={t("Downloads")}
        state={downloads}
        items={(downloads.data?.items ?? []).map((download) =>
          choice(
            { kind: "download", id: download.id },
            download.episodeName ? `${download.name} · ${download.episodeName}` : download.name,
            [download.year, download.subscription?.name].filter(Boolean).join(" · "),
          ),
        )}
      />
      <Group
        title={t("Recordings")}
        state={recordings}
        items={(recordings.data ?? []).map((recording) =>
          choice(
            { kind: "recording", id: recording.id },
            recording.title,
            `${recording.channelName} · ${formatDate(recording.start, "date")}`,
          ),
        )}
      />
    </section>
  );
}

/** A titled list of choices, saying when it is being read, failed, or has nothing. */
function Group({
  title,
  state,
  items,
}: {
  title: string;
  state: Pick<UseQueryResult, "isPending" | "isError" | "error" | "fetchStatus" | "refetch">;
  items: readonly ReactNode[];
}) {
  return (
    <div className="mt-5">
      <h4 className="pb-1 font-medium">{title}</h4>
      {state.isError ? (
        <Failure text={describeProfileError(state.error)} onRetry={() => void state.refetch()} />
      ) : state.isPending && state.fetchStatus !== "idle" ? (
        <p aria-busy className="py-2 text-muted-foreground">
          {t("Loading…")}
        </p>
      ) : items.length === 0 ? (
        <p className="py-2 text-muted-foreground">{t("None")}</p>
      ) : (
        <ul>{items}</ul>
      )}
    </div>
  );
}

/** One source to approve or not. */
function Choice({
  label,
  detail,
  checked,
  onChange,
}: {
  label: string;
  detail: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <li>
      <label className="flex min-h-9 items-center gap-2.5 rounded-lg px-2 py-1 hover:bg-white/5">
        <NativeCheckbox checked={checked} onChange={(event) => onChange(event.target.checked)} />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{label}</span>
        <span className="max-w-[45%] flex-none truncate text-xs leading-[14px] text-muted-foreground">
          {detail}
        </span>
      </label>
    </li>
  );
}
