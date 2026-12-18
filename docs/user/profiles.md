# Viewing profiles

Use local viewing profiles to keep each viewer's lists, progress and preferences separate. Default keeps the personal state saved before profiles were introduced, in its original files.

Each profile keeps its own favourites, recent channels, channel lists, Watchlist, followed series with their new episodes, movie and episode progress, watched marks, downloaded-copy and recording progress, and viewing preferences. Subtitle selection, Off and visibility are personal too.

Subscriptions, guides, downloaded files, recordings, subtitle timing and usage-statistics consent are shared by the installation. Switching stops interactive playback after saving its progress; household downloads and recordings continue.

## Switching

The window bar shows the current viewer's picture or initial and name, with **Kids** beside a kids profile. Choose it to see every profile, the current one first and ticked. Choose another to switch. A lock beside a profile means opening it asks for a PIN, below the list; Escape or closing the list cancels without switching.

## Default is Main

Default is always the Main profile, including after an upgrade, and no other profile can become Main. Only Default, while it is the current viewer, adds and deletes profiles, chooses which are kids profiles and what they can open, and sets the household PIN and kids profiles' PINs. It does this in **Manage profiles**, from the profile list or **Settings › General › Profiles**. Knowing the household PIN does not let another profile do any of this.

In **Manage profiles**, choose **New profile**, enter a name, choose **Adult** or **Kids** and a picture, then **Create**. To delete someone, choose them in the list, then **Delete** and confirm. Default and the current viewer cannot be deleted. Deleting removes that profile’s lists, progress and settings while keeping downloads, recordings, subscriptions, guides and every other profile. A failed deletion stays in the list with Retry.

## Pictures

Every profile can show one of eight pictures that come with the app, or its initial. Choose it when creating a profile, or later in **Edit your profile** (or **Manage profiles** for Default): the arrow keys move between pictures and Space picks one. Pictures are never uploaded or fetched, and changing one changes nothing else about the profile.

## PINs

Adults can set their own PIN of 4 to 12 digits in **Edit your profile** or, for Default, in **Manage profiles**. **Ask for their PIN when opening** is off by default. Turn it on to ask for that PIN before showing the viewer’s content when switching to the profile or starting the app with it selected. The profile stays unlocked until you switch away or quit. Changing or removing a PIN, or turning that question off, asks for the current PIN first. A kids viewer cannot change PIN settings; Default sets them in **Manage profiles**.

The household PIN protects Manage profiles and leaving Kids. The first kids profile sets it, and Default can change it from the top of **Manage profiles**.

## Kids profiles

To add a kids profile, choose **Kids** in **New profile**. The first one also sets the household PIN. The profile and its restrictions are saved together: if saving fails, no profile is created, and Retry tries again. A new kids profile can open nothing until you choose what it can open: search for channels, movies and series, and tick each one, and tick downloads and recordings in their lists. Each channel quality is a separate choice labelled with its provider name and subscription; approving it does not approve other or future streams. Nothing changes until you choose **Save**; closing with unsaved changes asks first. **Make an adult profile** or **Make a kids profile** changes an existing profile the same way.

Leaving a kids profile for an adult one always asks for one PIN: that adult's own PIN if they have one, otherwise the household PIN. The household PIN is not accepted for an adult who has their own. Entering a kids profile or switching between kids profiles asks only for a kids profile's own PIN, when it has one that is asked for.

Kids-profile restrictions are enforced by the desktop backend using explicit approvals. Online channels, movies and series are approved by subscription and provider ID; downloaded and recorded copies require separate approvals. A series approval includes its episodes. Default remains an adult profile.

The policy is kept in the installation database. An unreadable policy refuses content access and policy changes instead of guessing unrestricted access. A refused save keeps the previous policy for retry. Hidden household downloads, recordings and reminders continue; restricted content is withheld from public reads, playback opens and notifications. A wrong PIN is refused with the field cleared for another try.

## Recovery

If configuration, a named profile's preferences, or the saved subscription list cannot be read, the error stays visible with **Retry** and advice to quit and reopen Mr. Streamer if Retry fails. Retry attempts the durably selected profile or the failed read again, and the profile list lets you select another viewer without showing the previous viewer's personal items. After the current viewer's lists have already loaded, a failed refresh keeps that viewer's previously confirmed data and working navigation available while remaining retryable, without copying data between profiles. Unreadable named-profile files are kept without exposing their contents or replacing them with defaults. Default retains its older-file compatibility behavior. Compared with Stable 0.0.24, the changes after 0.0.24 are restricting **Manage profiles** to Default (also in **Settings › General › Profiles**, with **New profile** and **Delete** moved inside it), **Edit your profile**, bundled profile pictures, personal PINs with the launch lock screen, and the Retry-with-restart-advice recovery for refused profile, subscription, and Downloads reads.

Before returning to a release that supports only Default, switch to Default. A single-profile build that recognizes the registry refuses personal-copy progress when a named profile is active. Older builds read Default’s original files and cannot read another profile’s personal state. Installed downgrade compatibility after switching has not been verified.

There is no in-app recovery for a forgotten PIN or an unreadable policy. Retry only helps when the underlying read problem has been repaired. Keep PINs somewhere safe. A viewer who forgot their own PIN can still open another profile from the lock screen. If access is lost, contact a maintainer for help with the installation data; do not delete the database or expect a restart to remove the restriction.
