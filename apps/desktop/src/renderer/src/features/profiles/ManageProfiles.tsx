import { ProfileEditor } from "./ProfileEditor.tsx";
import { ProfileManager } from "./ProfileManager.tsx";

/** Opens Manage profiles for Main, or Your profile for everyone else. */
export function ManageProfiles({ main, onClose }: { main: boolean; onClose: () => void }) {
  return main ? (
    <ProfileManager overSettings onClose={onClose} />
  ) : (
    <ProfileEditor onClose={onClose} />
  );
}
