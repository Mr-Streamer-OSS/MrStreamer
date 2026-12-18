// General Settings' Profiles row (Paper A10, A11): for Main, how many people there are with their
// pictures and Manage profiles; for everyone else, who they are and Edit your profile. Both open
// the same sheets as the switcher, over Settings.
import { useQuery } from "@tanstack/react-query";
import { useState, useSyncExternalStore } from "react";
import { isMainProfile } from "@mrstreamer/contracts/profiles";
import { t } from "@mrstreamer/core/i18n";
import { Button } from "../../components/ui/button.tsx";
import { Row } from "../settings/Rows.tsx";
import { Avatar, Failure, nameOf } from "./ProfileControls.tsx";
import { ProfileEditor } from "./ProfileEditor.tsx";
import { ProfileManager } from "./ProfileManager.tsx";
import {
  describeProfileError,
  profileListQuery,
  profileStatus,
  subscribeProfiles,
} from "./profiles.ts";

export function ProfilesRow() {
  const owner = useSyncExternalStore(subscribeProfiles, profileStatus).owner;
  const list = useQuery(profileListQuery());
  const [open, setOpen] = useState(false);
  const profiles = (list.data ?? []).filter((profile) => !profile.deleting);
  const active = profiles.find((profile) => profile.id === owner?.id);

  if (list.isError)
    return (
      <Row id="profiles" label={t("Profiles")}>
        <Failure text={describeProfileError(list.error)} onRetry={() => void list.refetch()} />
      </Row>
    );

  if (!active) return <Row id="profiles" label={t("Profiles")} />;
  const main = isMainProfile(active.id);

  return (
    <>
      <Row
        id="profiles"
        label={t("Profiles")}
        wrap
        note={
          main
            ? t("{count} people · Default is Main", { count: profiles.length })
            : t("You're {name} · Default is Main", { name: nameOf(active) })
        }
      >
        <span aria-hidden className="flex -space-x-1">
          {(main ? profiles : [active]).map((profile) => (
            <span key={profile.id} className="rounded-full ring-2 ring-black">
              <Avatar profile={profile} size={22} />
            </span>
          ))}
        </span>
        <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
          {main ? t("Manage profiles") : t("Edit your profile")}
        </Button>
      </Row>
      {open &&
        (main ? (
          <ProfileManager overSettings onClose={() => setOpen(false)} />
        ) : (
          <ProfileEditor onClose={() => setOpen(false)} />
        ))}
    </>
  );
}
