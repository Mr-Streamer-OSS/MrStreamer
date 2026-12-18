// Your profile (Paper A15, A16): what any viewer changes about themselves, opened from the
// switcher's Edit your profile or Settings. Everyone picks their picture. Adults also set their own
// PIN and whether opening them asks for it; changing or removing a PIN takes the current one.
// Kids see what they can open is set by Main, and change nothing else. `ProfileSettings` is the
// same form inside Manage profiles, where Main also sets a kids profile's PIN with the household PIN.
// Nothing is saved until Save, which sends the whole change at once; a refused save keeps the draft.
import { Dialog } from "@base-ui/react/dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock, X } from "lucide-react";
import { useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { DEFAULT_PROFILE_ID, type LocalProfile } from "@mrstreamer/contracts/profiles";
import { defined } from "@mrstreamer/core/defined";
import { t } from "@mrstreamer/core/i18n";
import { Button } from "../../components/ui/button.tsx";
import { NativeCheckbox } from "../../components/ui/checkbox.tsx";
import {
  Avatar,
  Failure,
  nameOf,
  PIN_MIN,
  PicturePicker,
  PinInput,
  roleOf,
} from "./ProfileControls.tsx";
import {
  describeProfileError,
  editProfile,
  pinRefused,
  profileListQuery,
  profileStatus,
  subscribeProfiles,
} from "./profiles.ts";

export function ProfileEditor({ onClose }: { onClose: () => void }) {
  const owner = useSyncExternalStore(subscribeProfiles, profileStatus).owner;
  const list = useQuery(profileListQuery());
  const profile = list.data?.find((each) => each.id === owner?.id);

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-[70] bg-black/65 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <Dialog.Popup className="fixed top-1/2 left-1/2 z-[70] flex max-h-[calc(100vh-2rem)] w-[40rem] max-w-[calc(100vw-2rem)] -translate-1/2 flex-col overflow-y-auto overscroll-contain rounded-3xl bg-black p-8 text-sm text-foreground shadow-2xl ring-1 ring-white/12 outline-none transition-[opacity,scale] duration-150 data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0">
          <div className="flex items-start justify-between gap-4">
            <Dialog.Title className="text-2xl font-semibold">{t("Your profile")}</Dialog.Title>
            <Dialog.Close
              aria-label={t("Close")}
              className="grid size-8 flex-none place-items-center rounded-full outline-none hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-4" />
            </Dialog.Close>
          </div>
          {list.isError ? (
            <div className="mt-6">
              <Failure
                text={describeProfileError(list.error)}
                onRetry={() => void list.refetch()}
              />
            </div>
          ) : profile ? (
            <ProfileSettings profile={profile} self onDone={onClose} onCancel={onClose} />
          ) : (
            <p aria-busy className="mt-6 text-muted-foreground">
              {t("Loading…")}
            </p>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * One profile's picture and PIN settings with Save. `self` edits the viewer's own profile: the
 * picture, and for an adult their PIN. Otherwise Main edits a kids profile's PIN settings, with the
 * household PIN that unlocked Manage profiles (`householdPin`, absent while none is set).
 */
export function ProfileSettings({
  profile,
  self,
  householdPin,
  onDone,
  onCancel,
  header = true,
  footer,
}: {
  profile: LocalProfile;
  self: boolean;
  householdPin?: string;
  onDone?: () => void;
  onCancel?: () => void;
  header?: boolean;
  footer?: ReactNode;
}) {
  const client = useQueryClient();
  const name = nameOf(profile);
  const saved = profile.picture ?? null;
  const [picture, setPicture] = useState(saved);
  const [requirePin, setRequirePin] = useState(!!profile.requirePin);
  // "keep" leaves the PIN alone; "set" sets a first or new one; "remove" takes it away.
  const [pinChange, setPinChange] = useState<"keep" | "set" | "remove">("keep");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [proof, setProof] = useState("");
  const [checked, setChecked] = useState(false);
  const [wrongProof, setWrongProof] = useState(false);
  const ids = useId();

  const kidsSelf = self && !!profile.kids;
  // Main sets a kids profile's PIN; nobody else's. An adult sets their own.
  const pinControls = self ? !profile.kids : !!profile.kids;
  const pinAfter = pinChange === "set" || (pinChange === "keep" && !!profile.pin);
  const pinTouched = pinChange !== "keep" || requirePin !== !!profile.requirePin;

  // Changing or removing an existing personal PIN, or no longer asking for it, takes the current
  // one, as main checks. Main's change to a kids profile's PIN goes with the household PIN Manage
  // profiles was opened with.
  const needsProof =
    self && !!profile.pin && (pinChange !== "keep" || (!!profile.requirePin && !requirePin));

  const pinProblem =
    pinChange === "set" && newPin.length < PIN_MIN
      ? t("A PIN has 4 to 12 digits.")
      : pinChange === "set" && newPin !== confirmPin
        ? t("The PINs don't match.")
        : requirePin && !pinAfter
          ? t("Set a PIN first.")
          : needsProof && !proof
            ? t("Enter your current PIN.")
            : null;

  const dirty = picture !== saved || pinTouched;

  const save = useMutation({
    // The PINs stay out of the mutation's variables, which the query client keeps after it ends.
    mutationFn: () =>
      editProfile(client, {
        id: profile.id,
        ...defined({
          picture: self && picture !== saved ? picture : undefined,
          requirePin: requirePin !== !!profile.requirePin ? requirePin : undefined,
          newPin: pinChange === "set" ? newPin : pinChange === "remove" ? null : undefined,
          pin: needsProof ? proof : self ? undefined : householdPin,
        }),
      }),
    onSuccess: () => {
      setPinChange("keep");
      setNewPin("");
      setConfirmPin("");
      setProof("");
      setChecked(false);
      setWrongProof(false);
      onDone?.();
    },
    onError: (cause) => {
      setWrongProof(pinRefused(cause));

      if (pinRefused(cause)) setProof("");
    },
  });

  const submit = () => {
    setChecked(true);

    if (!pinProblem && dirty && !save.isPending) save.mutate();
  };

  const alert = save.isError
    ? wrongProof
      ? self
        ? t("That isn't {name}'s PIN.", { name })
        : t("That isn't the household PIN.")
      : describeProfileError(save.error)
    : checked && pinProblem;

  return (
    <form
      className="flex flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {header && (
        <div className="mt-6 flex items-center gap-4">
          <Avatar profile={profile} size={56} picture={self ? picture : saved} />
          <div className="min-w-0">
            <p className="truncate text-xl font-semibold">{name}</p>
            <p className="text-muted-foreground">{roleOf(profile)}</p>
          </div>
        </div>
      )}
      {self && (
        <section aria-labelledby={`${ids}-picture`} className="mt-6">
          <h3 id={`${ids}-picture`} className="pb-3 font-semibold">
            {t("Picture")}
          </h3>
          <PicturePicker profile={profile} name={name} value={picture} onChange={setPicture} />
        </section>
      )}
      {pinControls && (
        <div className="mt-6 border-t border-white/8">
          <div className="flex min-h-12 flex-wrap items-center gap-x-4 gap-y-2 border-b border-white/8 py-2">
            <span className="font-medium">
              {self ? t("Your PIN") : t("{name}'s PIN", { name })}
            </span>
            <span className="text-muted-foreground">
              {pinChange === "remove"
                ? t("Removed when you save")
                : profile.pin
                  ? t("Set")
                  : t("Not set")}
            </span>
            <span className="ml-auto flex gap-2">
              {pinChange === "keep" ? (
                <>
                  <Button size="sm" variant="secondary" onClick={() => setPinChange("set")}>
                    {profile.pin ? t("Change PIN") : t("Set PIN")}
                  </Button>
                  {profile.pin && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setPinChange("remove");
                        setRequirePin(false);
                      }}
                    >
                      {t("Remove PIN")}
                    </Button>
                  )}
                </>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setPinChange("keep");
                    setNewPin("");
                    setConfirmPin("");
                    setProof("");
                    setRequirePin(!!profile.requirePin);
                    setChecked(false);
                    setWrongProof(false);
                    save.reset();
                  }}
                >
                  {t("Keep PIN")}
                </Button>
              )}
            </span>
          </div>
          {pinChange === "set" && (
            <div className="flex flex-wrap gap-2 border-b border-white/8 py-3">
              <div className="w-40">
                <PinInput
                  label={t("New PIN")}
                  value={newPin}
                  onChange={setNewPin}
                  invalid={checked && !!pinProblem}
                />
              </div>
              <div className="w-40">
                <PinInput
                  label={t("Confirm PIN")}
                  value={confirmPin}
                  onChange={setConfirmPin}
                  invalid={checked && !!pinProblem}
                />
              </div>
              <p className="w-full pt-1 text-muted-foreground">{t("A PIN has 4 to 12 digits.")}</p>
            </div>
          )}
          <label className="flex min-h-12 items-center gap-3 border-b border-white/8 py-2">
            <NativeCheckbox
              checked={requirePin}
              onChange={(event) => setRequirePin(event.target.checked)}
            />
            <span>{t("Ask for {name}'s PIN when opening {name}", { name })}</span>
          </label>
          {needsProof && (
            <div className="flex flex-wrap items-center gap-3 border-b border-white/8 py-3">
              <span>{t("Current PIN to save this")}</span>
              <div className="w-40">
                <PinInput
                  label={t("Current PIN")}
                  value={proof}
                  onChange={setProof}
                  invalid={wrongProof || (checked && !proof)}
                />
              </div>
            </div>
          )}
        </div>
      )}
      {kidsSelf && (
        <div className="mt-6 flex min-h-12 items-center gap-3 border-y border-white/8 py-2">
          <Lock aria-hidden className="size-4 text-muted-foreground" />
          <span className="flex-1">{t("What {name} can open", { name })}</span>
          <span className="text-muted-foreground">
            {t("Set by {name}", { name: t("Default") })}
          </span>
        </div>
      )}
      {self && !kidsSelf && profile.id !== DEFAULT_PROFILE_ID && (
        <p className="mt-4 text-muted-foreground">
          {t("Default manages who is here and what Kids can open.")}
        </p>
      )}
      {footer}
      <div className="mt-6 flex flex-wrap items-center justify-end gap-3">
        {alert && (
          <p role="alert" className="mr-auto min-w-0 flex-1 text-destructive">
            {alert}
          </p>
        )}
        {onCancel && (
          <Button size="sm" variant="ghost" onClick={onCancel}>
            {t("Cancel")}
          </Button>
        )}
        <Button
          type="submit"
          size="sm"
          variant="primary"
          aria-disabled={!dirty || undefined}
          aria-busy={save.isPending || undefined}
        >
          {save.isPending ? t("Saving…") : t("Save")}
        </Button>
      </div>
    </form>
  );
}
