// The pieces the switcher, the lock screen, Manage profiles and Your profile share: a profile's
// picture or initial and name, the picture picker, the PIN field and its prompt, and a failure
// with Retry.
import { Check } from "lucide-react";
import { useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import {
  DEFAULT_PROFILE_ID,
  PROFILE_PICTURES,
  isMainProfile,
  type LocalProfile,
  type ProfilePicture,
} from "@mrstreamer/contracts/profiles";
import { t } from "@mrstreamer/core/i18n";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { cn } from "../../lib/utils.ts";
import bear from "../../assets/profiles/bear.svg";
import cactus from "../../assets/profiles/cactus.svg";
import fox from "../../assets/profiles/fox.svg";
import frog from "../../assets/profiles/frog.svg";
import octopus from "../../assets/profiles/octopus.svg";
import owl from "../../assets/profiles/owl.svg";
import robot from "../../assets/profiles/robot.svg";
import whale from "../../assets/profiles/whale.svg";

/** A PIN is 4 to 12 digits, as main checks. */
const PIN_MIN = 4;
const PIN_MAX = 12;

/** Why a new PIN can't be saved yet, if it can't. */
export const newPinProblem = (pin: string, again: string) =>
  pin.length < PIN_MIN
    ? t("A PIN has 4 to 12 digits.")
    : pin !== again
      ? t("The PINs don't match.")
      : null;

/** Default is the app's own profile, named in the window's language rather than stored words. */
export const nameOf = (profile: LocalProfile) =>
  profile.id === DEFAULT_PROFILE_ID ? t("Default") : profile.name;

/** What a profile is, as the switcher and manager say it under its name. */
export const roleOf = (profile: LocalProfile) =>
  isMainProfile(profile.id) ? t("Main") : profile.kids ? t("Kids") : t("Adult");

/** The bundled artwork, shipped with the app: nothing is fetched or uploaded. */
const ARTWORK: Record<ProfilePicture, string> = {
  fox,
  owl,
  whale,
  frog,
  bear,
  octopus,
  robot,
  cactus,
};

/** Each picture's name, for its label and the picker. */
function pictureName(picture: ProfilePicture | null): string {
  switch (picture) {
    case "fox":
      return t("Fox");
    case "owl":
      return t("Owl");
    case "whale":
      return t("Whale");
    case "frog":
      return t("Frog");
    case "bear":
      return t("Bear");
    case "octopus":
      return t("Octopus");
    case "robot":
      return t("Robot");
    case "cactus":
      return t("Cactus");
    case null:
      return t("Initial");
  }
}

/** Initial fills, one per profile id, so a profile keeps its colour across lists. */
const FILLS = ["#2E5E4E", "#5E3A2E", "#3A3A6E"] as const;

const fillOf = (id: string) =>
  FILLS[[...id].reduce((sum, char) => sum + (char.codePointAt(0) ?? 0), 0) % FILLS.length];

const initialOf = (name: string) => [...name.trim()][0]?.toLocaleUpperCase() ?? "";

/**
 * A profile's picture, or its initial on its own fill. Decorative: the name beside it says who it
 * is. `picture` shows a choice not saved yet, `null` the initial.
 */
export function Avatar({
  profile,
  size = 28,
  picture = profile?.picture ?? null,
  name = profile ? nameOf(profile) : "",
}: {
  profile: LocalProfile | undefined;
  size?: number;
  picture?: ProfilePicture | null;
  name?: string;
}) {
  const style = { width: size, height: size, fontSize: Math.round(size * 0.43) };

  return picture ? (
    <img
      aria-hidden
      alt=""
      src={ARTWORK[picture]}
      draggable={false}
      className="flex-none rounded-full"
      style={style}
    />
  ) : (
    <span
      aria-hidden
      className="grid flex-none place-items-center rounded-full leading-none font-bold text-foreground"
      style={{ ...style, backgroundColor: profile ? fillOf(profile.id) : "var(--accent)" }}
    >
      {initialOf(name)}
    </span>
  );
}

/**
 * The bundled pictures and the initial, as one radio group: arrow keys move, Space or Enter picks,
 * the chosen one is ticked and named in bold, not only coloured.
 */
export function PicturePicker({
  profile,
  name,
  value,
  onChange,
}: {
  profile: LocalProfile | undefined;
  name: string;
  value: ProfilePicture | null;
  onChange: (picture: ProfilePicture | null) => void;
}) {
  const choices: readonly (ProfilePicture | null)[] = [null, ...PROFILE_PICTURES];
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const selected = Math.max(0, choices.indexOf(value));

  const move = (event: KeyboardEvent, index: number) => {
    const step =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : event.key === "Home"
            ? -index
            : event.key === "End"
              ? choices.length - 1 - index
              : 0;

    if (!step) return;
    event.preventDefault();
    const next = (index + step + choices.length) % choices.length;
    buttons.current[next]?.focus();
    onChange(choices[next] ?? null);
  };

  return (
    <div role="radiogroup" aria-label={t("Picture")} className="flex flex-wrap gap-x-2 gap-y-3">
      {choices.map((picture, index) => {
        const checked = index === selected;
        const label = pictureName(picture);

        return (
          <button
            key={picture ?? "initial"}
            ref={(element) => {
              buttons.current[index] = element;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={label}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(picture)}
            onKeyDown={(event) => move(event, index)}
            className="flex w-14 flex-col items-center gap-1.5 rounded-xl px-0.5 pt-1 pb-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span
              className={cn(
                "relative rounded-full p-0.5 ring-2",
                checked ? "ring-white" : "ring-transparent",
              )}
            >
              <Avatar profile={profile} size={40} picture={picture} name={name} />
              {checked && (
                <span className="absolute -right-0.5 -bottom-0.5 grid size-4 place-items-center rounded-full bg-white text-black ring-2 ring-black">
                  <Check aria-hidden className="size-2.5" strokeWidth={3.5} />
                </span>
              )}
            </span>
            <span
              className={cn(
                "max-w-full truncate text-xs leading-tight",
                checked ? "font-semibold text-foreground" : "text-muted-foreground",
              )}
            >
              {label}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * A PIN field for one change: digits only, never filled in or remembered by the browser. Escape
 * cancels the change, not the menu. `wrong` says what was refused.
 */
export function PinPrompt({
  field,
  heading,
  prompt,
  label = t("PIN"),
  action,
  busy,
  wrong,
  pin,
  onPin,
  onSubmit,
  onCancel,
}: {
  field: RefObject<HTMLInputElement | null>;
  heading?: ReactNode;
  prompt: string;
  label?: string;
  action: string;
  busy: boolean;
  wrong: string | null;
  pin: string;
  onPin: (pin: string) => void;
  onSubmit: () => void;
  onCancel?: () => void;
}) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
      className="px-2 py-1.5"
    >
      {heading}
      <p className="pb-2">{prompt}</p>
      <div className="flex items-center gap-2">
        <PinInput
          ref={field}
          label={label}
          value={pin}
          onChange={onPin}
          invalid={wrong !== null}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !onCancel) return;
            event.stopPropagation();
            onCancel();
          }}
        />
        <Button
          type="submit"
          size="sm"
          variant="primary"
          aria-disabled={!pin || undefined}
          aria-busy={busy || undefined}
        >
          {action}
        </Button>
      </div>
      {wrong !== null && (
        <p role="alert" className="pt-2 text-destructive">
          {wrong}
        </p>
      )}
    </form>
  );
}

/** A masked field that keeps only the digits a PIN can have, up to 12. */
export function PinInput({
  ref,
  label,
  value,
  onChange,
  invalid = false,
  onKeyDown,
}: {
  ref?: RefObject<HTMLInputElement | null>;
  label: string;
  value: string;
  onChange: (pin: string) => void;
  invalid?: boolean;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  return (
    <Input
      ref={ref}
      compact
      type="password"
      inputMode="numeric"
      autoComplete="off"
      aria-label={label}
      placeholder={label}
      aria-invalid={invalid || undefined}
      maxLength={PIN_MAX}
      value={value}
      onChange={(event) => onChange(event.target.value.replace(/\D/g, "").slice(0, PIN_MAX))}
      onKeyDown={onKeyDown}
    />
  );
}

/** A new PIN, typed twice. */
export function NewPinFields({
  pin,
  onPin,
  again,
  onAgain,
  invalid,
}: {
  pin: string;
  onPin: (pin: string) => void;
  again: string;
  onAgain: (pin: string) => void;
  invalid: boolean;
}) {
  return (
    <>
      <div className="w-40">
        <PinInput label={t("New PIN")} value={pin} onChange={onPin} invalid={invalid} />
      </div>
      <div className="w-40">
        <PinInput label={t("Confirm PIN")} value={again} onChange={onAgain} invalid={invalid} />
      </div>
    </>
  );
}

/** What a failed read or change came to, with Retry. */
export function Failure({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex items-center gap-3 px-2 py-1.5">
      <span className="min-w-0 flex-1">{text}</span>
      <Button size="sm" variant="secondary" onClick={onRetry}>
        {t("Retry")}
      </Button>
    </div>
  );
}
