# Snap maintainer runbook

Project contact: Wout Stiens (`hello@mrstreamer.app`). `snapcraft.yaml` makes a strict Snap,
`mr-streamer`, from the Linux release deb without changing the app inside it. The
[strict runtime investigation](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=288196796)
chose this route, and the
[packaging card](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=288196902)
holds its verification. The [Store delivery card](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=347021879)
records the revised confinement and storage checks.

## What the Snap is

- **The release deb's app, unchanged.** The dump part unpacks `opt/Mr. Streamer` into `app/`,
  keeping Electron, `app.asar`, ffmpeg and ffprobe byte for byte. It leaves out `chrome-sandbox`,
  the deb's AppArmor profile and its updater files (`app-update.yml`, `package-type`). The
  version is the deb's, with a nightly's `~` written back as `-`.
- **Strict Snap confinement.** The Snap launcher uses ordinary `browser-support` and passes
  `--no-sandbox`. Snapd confines all the processes together. Chromium's extra isolation between
  the renderer and other processes is off. A compromised renderer could use the Snap's network
  access, read and change non-hidden files in the home folder and retrieve the app's portal
  secret to decrypt saved logins. It could also use removable media if connected. Other
  packages keep their existing launch settings.
- **Secrets scoped to this app.** The launcher enables Chromium's Secret Portal provider.
  Electron's async safeStorage can encrypt with a fixed key even when it reports success.
  Accept only the Secret Portal provider's `v12` ciphertext on read and write. Verify that
  tag again on Electron upgrades. A portal outage leaves saved credentials intact and blocks
  new saves. Older sideloaded builds used a different key and need their logins entered again.
  GNOME Keyring provides the tested backend. Other desktops need a compatible Secret Portal.
  Avoid overriding Chromium's feature switches. This can disable portal storage or restore
  the media key handler.
- **Updates belong to snapd.** The app reports the `snap` distribution: no update checks,
  downloads, installer, channel or update notice. Settings > Updates names
  `sudo snap refresh mr-streamer`.
- **One profile per revision.** The profile stays in `$SNAP_USER_DATA`
  (`~/snap/mr-streamer/<revision>/.config/Mr. Streamer`), copies included. Snapd copies it on
  each refresh, so a revert returns the data as it was. Copies are deliberately not in
  `$SNAP_USER_COMMON`: on start the app deletes download folders its database doesn't name,
  so a reverted database sharing one folder with a newer revision would delete the newer copies.
  The cost: each kept revision holds its own copies (snapd keeps 2 on classic systems by
  default), and `snap remove` keeps a 31-day snapshot of the current revision's data, copies
  and recordings included. `snap/local/snapshots.yaml` excludes the listed Chromium cache folders.
- **Chosen recording folders are shared, safely.** A recording folder the viewer chooses
  outside the profile is the same for every revision. Each recording in it is marked with the
  profile that made it, which includes the revision, and startup only removes stray recordings
  marked with its own, so a revert never deletes a newer revision's recordings there.
- **No import.** The Snap cannot read a deb or AppImage profile, and doesn't try. A viewer adds
  their subscription again. Both installs can run side by side.
- **Media keys.** The launcher disables hardware media keys to avoid claiming Chromium’s MPRIS name.
  Use the player controls.

## Sleep and shutdown

- **Keeping awake.** `screen-inhibit-control` allows the `org.gnome.SessionManager`,
  `org.freedesktop.PowerManagement` and `org.freedesktop.ScreenSaver` Inhibit calls Chromium makes
  for its wake locks. In the VM runs, playback made no logind call; only Electron's two delay locks
  at start were denied. Electron has no desktop-portal Inhibit to try instead. A playing receiver
  keeping a real GNOME or KDE session awake is untested.
- **Sleep notices are lost.** Electron hears sleep and wake from logind's `PrepareForSleep` and
  takes logind delay locks. The Snap's AppArmor profile lets it do neither, and `shutdown` would
  allow only the locks. So under the Snap a recording isn't paused before the computer sleeps,
  and waking runs no checks at once: the reminder and recording loops check at most a minute
  apart anyway, which catches up a reminder or schedule that fell due meanwhile.
- **Shutdown still arrives.** SIGTERM stops capture and records the interruption. On the next
  launch, an interrupted recording resumes if its stop time has not passed.

## Build

On Ubuntu 24.04 amd64 with snapd, in a disposable machine (the release workflow's `snap` job
does exactly this on a GitHub runner):

```sh
sudo snap install snapcraft --classic --channel=9.x/stable
build=$(mktemp -d)
cp -r packaging/snap/. "$build"
cp Mr-Streamer-<version>-linux-amd64.deb "$build/mrstreamer.deb"
cd "$build" && sudo snapcraft pack --destructive-mode
sha256sum mr-streamer_*_amd64.snap
```

Snapcraft's output differs from build to build, even from the same deb. Test, record and upload
one artifact by its SHA-256: the release workflow's `snap-<version>` artifact for a release.

## Verify an artifact

```sh
sudo snap install --dangerous ./mr-streamer_<version>_amd64.snap
snap connections mr-streamer
```

1. Check that ordinary `browser-support` connected automatically. There should be no
   `password-manager-service` plug, `allow-sandbox` grant or Chromium MPRIS slot.
   Run the packaged-app smoke on the user's session bus with a working Secret Portal and
   an unlocked keyring. The Snap has its own temporary directory and cannot see hidden
   folders under home. On a disposable Ubuntu runner, use the release job's
   `systemd-run --user` command with `packaging/snap/smoke.sh`. The script replaces the test
   user's keyring daemon. In an existing desktop session with the portal ready, run

   ```sh
   mkdir -p ~/snap-e2e
   TMPDIR=~/snap-e2e MR_STREAMER_FFMPEG=/snap/mr-streamer/current/app/resources/ffmpeg/ffmpeg \
     node apps/desktop/test/e2e/packaged-app.ts /snap/bin/mr-streamer
   ```

   It must report `Updates: snap, for a snap build` and pass every check.

2. Save a fake subscription and restart. Check that the ciphertext starts with `v12` after
   base64 decoding. In a disposable session without the Secret Portal, a fresh login must
   fail with a portal error and leave no saved login. Check that the existing profile keeps
   its sealed password and opens it after restoring the portal and restarting the app.
3. Install a second artifact over the first, then `sudo snap revert mr-streamer` and
   `sudo snap revert mr-streamer --revision=<newer x revision>`: local installs have no Store
   revision to refresh to. Settings, the login, copies and recordings stay with each revision.
4. `sudo snap remove mr-streamer` keeps a snapshot of the current revision (`snap saved`),
   without the excluded caches; reinstall, then `sudo snap restore <set>` brings it back and
   `sudo snap forget <set>` deletes it. `snap remove --purge` makes none, and deletes no older
   snapshot. Restoring a login also requires the same portal secret.

## Store delivery

An approved Stable release on `main` also publishes the Snap. The **Package Snap** job builds
once, runs Canonical review and tests the installation under strict confinement. Once the
GitHub release is public, **Resolve Snap Store Edge** checks the latest tag and source, verifies
the artifact checksum and uploads those bytes to `latest/edge`. A separate Ubuntu runner with
no Store credentials installs from Edge, checks the revision, SHA-256 and auto-connections,
and runs the login and playback checks. Only then does **Promote the verified Snap to Stable**
recheck the tag and Edge revision, release that revision to `latest/stable` and confirm it.

Keep `SNAP_STORE_LOGIN_MAIN` in the `snap-store` GitHub environment. Its only deployment
branch must be `main`, with no permitted tags. Use an exported Snapcraft login
scoped to `mr-streamer` with package access, push and release permissions for Edge and Stable.
After rotating it, run **Release** on `main` with operation `snap-check`, the current Stable
`version` and the SHA-256 from the successful package job in `snap-sha256`. This checks the
credential and both channels and tests a fresh Edge install without writing to the Store.

A failed Snap job is visible on the run. Other platforms publish independently. Check
`snapcraft revisions mr-streamer --arch amd64` and the job summary before retrying. Rerun
failed jobs to reuse the original artifact. An existing Edge revision must pass the same
installation checks. An interrupted or held upload that has no Edge release needs inspection
in the [publisher dashboard](https://snapcraft.io/mr-streamer/releases). Never rebuild or
upload again to resolve an uncertain write. A newer GitHub or Store release stops a stale retry.

For a separately reviewed Snap-only correction, run **Release** on `main` with operation
`snap`, the current Stable version and the reviewed full `main` SHA in `candidate-sha`.
This builds and tests the Linux packages without publishing. For that manual path, run
`review-tools.snap-review` on the tested artifact, obtain maintainer approval, upload once
with `snapcraft upload --release=edge <file>` and verify the installed revision as above.
Promote with `snapcraft release mr-streamer <revision> stable` and read back both channels
with `snapcraft status mr-streamer`.

## Store listing

- **Listing** [Mr. Streamer](https://snapcraft.io/mr-streamer) uses the title, summary and
  description in `snapcraft.yaml`. The [Updates guide](../../docs/user/updates.md#installed-as-a-snap)
  explains how to save logins and recover access.
- **Icon** `snap/gui/icon.png`, 512 × 512, from `apps/desktop/build/icon.png`.
- **Category** Entertainment (primary), Photo and video.
- **Links** website, contact, source code and issues, from `snapcraft.yaml`; licence
  GPL-3.0-only.
- **Screenshots** show Home, the programme guide and series details. Use `home.png`,
  `tv-guide.png` and `library.png` from `docs/assets/linux-listing/` in that order. Keep the
  NASA and U.S. National Park Service credits in the description. These are unedited
  [Linux demo captures](../../docs/contributing/linux-listing-capture.md) from a source build.
