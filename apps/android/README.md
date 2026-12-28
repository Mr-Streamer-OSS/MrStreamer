# Mr. Streamer for Android

React Native on Hermes (Expo SDK 58), for Android phones and tablets. It shares
`@mrstreamer/contracts` and the parts of `@mrstreamer/core` that run without Node with the
desktop and iOS apps, and `@mrstreamer/mobile` (which login answers each source's lists) with the
iOS app, and brings its own Android adapters. Nothing of it is in the desktop's
install, build or packages, and it shares no install, lockfile, native module or config with
`apps/ios`.

The bootstrap connects Xtream subscriptions and M3U playlist links, one or several, and lists
every source's channels together, leaving out channels for adults (flagged, or in a category
named for them) until a setting can show them. Connect checks the login with the provider before
anything is saved; a refused or unreachable provider says why and saves nothing. An address typed without
`http://` or `https://` is tried over https first, and plain http is offered only when https
itself failed. Each source shows whether its channels are loading, failed (with Try again) or
listed, and Remove erases its login after a confirmation. At launch every saved source shows the
channels it listed last and signs in again from its protected login, checking it with the provider
before listing its channels anew, as Try again does; one whose login can't be read stays listed and asks for it again through Add provider.

## Its own install

`apps/android` is left out of the root workspace (`pnpm-workspace.yaml`), with its own
`pnpm-workspace.yaml` and lockfile. The shared packages are linked as source, and
`metro.config.cjs` resolves their imports (arktype, effect) from this app, one copy of each, so
keep those two at the versions the root lockfile holds. The workspace installs no peers on its
own, so only the native modules named in `package.json`, and those they depend on (Expo's
`expo-asset`, `expo-font` and `expo-keep-awake` among them), are linked into the build.

From the repository root, install both frozen lockfiles before checking the Android source:

```sh
pnpm install --frozen-lockfile
pnpm --dir apps/android install --frozen-lockfile
pnpm exec tsc --noEmit -p apps/android
```

Its tests run from the repository's root with the rest (`pnpm exec vitest run apps/android/test`),
resolving the shared packages, React and ArkType from the desktop's install as the iOS tests do
(`vitest.config.ts`).

`patches/` adds `URL.parse` and `URL.canParse` to React Native's type of the global `URL`, the
same change the iOS app carries: at runtime Expo installs a WHATWG `URL` that has both.

## Toolchain

Pinned to the versions the iOS app already resolves, so the shared source compiles under one
React Native: Expo 58.0.9, React Native 0.88.0-rc.4, React 19.3.0, and the native modules at the
versions `expo@58.0.9` bundles (`node_modules/expo/bundledNativeModules.json`). The build uses
the Android Gradle Plugin 9.2.1 and NDK 27.1.12297006 from React Native's Gradle catalogue
(`node_modules/react-native/gradle/libs.versions.toml`), Kotlin 2.2.10 as Gradle resolves it,
and Gradle 9.4.1 from the committed wrapper. Nothing pins the JDK in the project: `fleet-android` uses forge's
JDK 17. Every native library in the Release
APK is aligned for 16 KB pages.

| Setting         | Value                             | Where                      |
| --------------- | --------------------------------- | -------------------------- |
| Package         | `app.mrstreamer.player`           | `app.json`                 |
| Minimum         | Android 8, API 26                 | `expo-build-properties`    |
| Target, compile | API 36, API 37                    | `expo-build-properties`    |
| ABIs            | `arm64-v8a`, `x86_64` (emulators) | `reactNativeArchitectures` |
| Engine          | Hermes, New Architecture          | `gradle.properties`        |

Expo 58.0.22 with React Native 0.88.1 (stable) has since been released; moving to it is a
separate change for both mobile apps. Plain local `fleet-android gradle assembleRelease` defaults to
`debug-local` signing with React Native's public debug key in `android/app/debug.keystore` for local
emulator qualification only. Release packaging enforces explicit `unsigned` or `release` signing and
refuses `debug.keystore`; see [Android packaging, signing and distribution](docs/distribution.md)
for the single Play/direct APK signing lineage and owner gates.

## Release packaging recipe

Run from the repository root after both frozen installs above. These commands build and verify
source-bound `.aab`, direct `.apk` and bundle-generated split `.apks` candidates without touching
production signing keys, Google Play or public releases:

```sh
node apps/android/scripts/release/package.ts preflight
node apps/android/scripts/release/package.ts build --mode unsigned --out .local/android-unsigned
node apps/android/scripts/release/package.ts build --mode ephemeral-test --out .local/android-ephemeral
node apps/android/scripts/release/package.ts verify --dir .local/android-ephemeral
node apps/android/scripts/release/package.ts check-compatibility \
  --previous .local/android-v1/receipt.json \
  --next .local/android-v2/receipt.json
```

Owner release signing passes `--mode release` with `MR_STREAMER_ANDROID_KEYSTORE_PATH`,
`MR_STREAMER_ANDROID_KEYSTORE_PASSWORD`, `MR_STREAMER_ANDROID_KEY_ALIAS` and
`MR_STREAMER_ANDROID_KEY_PASSWORD` (plus optional `MR_STREAMER_ANDROID_UPLOAD_*` variables for a
separate Play Upload Key) from private custody. Ephemeral-test and unsigned candidates are marked
`distributionReady: false` and `testOnly: true` in `receipt.json` and never substitute for owner
signing or installed device upgrade checks; see [docs/distribution.md](docs/distribution.md) for the
full signing-lineage plan, 4 KB/16 KB audit, Data safety checklist and device update runbook.

## Native project

`android/` is committed as `expo prebuild` generated it from `app.json`, so the Gradle wrapper,
template and settings are fixed in source. After changing `app.json`, a config plugin or a native
dependency, regenerate it and commit the result:

```sh
CI=1 pnpm exec expo prebuild --platform android --clean --no-install
```

Build on forge after the two frozen installs above. From the repository root:

```sh
cd apps/android/android
fleet-android gradle assembleRelease
```

For the native player's JVM tests, run `fleet-android gradle :player:testDebugUnitTest` in
that same directory. These tests do not qualify installed decoding.

For installed checks, forge hosts the shared `Pixel_9_API_37` emulator (Android 17,
x86_64) on device host `local`. Call `device_list`, then `device_open` with that host
and device id. If another agent owns it, wait until its session closes. Follow the returned
`quickStart` and use its exact AgentDevice command for app launch and every UI action.
With the managed device open, install from the same Gradle directory:

```sh
fleet-android install app/build/outputs/apk/release/app-release.apk
```

The install prints `Success`. The release APK bundles JavaScript and needs no Metro.
The emulator requires x86_64 native code; the configured ABIs remain `arm64-v8a,x86_64`.
Keep emulator results separate from physical-device, receiver and store qualification.
Use `device_screenshot` to confirm the expected app state. For loopback fixtures, use
[the format qualification recipe](docs/formats.md), with direct adb reverse on forge.
Stop owned servers, remove their reverses and any app installed only for the check, then
close the AgentDevice session and call `device_close` with `shutdown: true`, following
the android-emulator skill's cleanup procedure.

## Handoff for later Android cards

- **Configuration.** `package.json`, the lockfile, `app.json`, `metro.config.cjs`, `index.ts`,
  `tsconfig.json` and `android/` are handed on: a later card adds its native dependency or plugin
  and regenerates `android/` in its own change. Expo Router (58.0.18, with React Native Screens
  4.29.0, the iOS app's pins) is the router; Android's predictive Back is on.
- **Routes.** `index.ts` starts Expo Router on `src/app/`. The root layout shows `connect` while
  no source is saved and the destinations (`(tabs)`) after: Home, Live, Movies and Series
  (`src/navigation/destinations.ts`), each with its own stack, along the bottom on phones and
  down a rail from 600dp, which scrolls when the window is shorter than it. Live (`(live)`, at
  `/`) is where the app opens, and Back at another destination's root returns to it before
  leaving the app. A feature card owns its destination's `index.tsx` and adds its own pushed
  routes beside it (`movies/title/[id].tsx`); Search, Downloads and Settings are
  `(live)/search.tsx`, `downloads.tsx` and `settings.tsx`, which the other destinations
  re-export so each opens on the stack it was opened from (`hrefOn`), at most once. Each stack
  starts on its `index`, and a link that opens the app straight to a pushed screen gets that
  root under it; navigating into another destination's stack while the app runs passes
  `withAnchor: true` for the same. A link to no screen is dropped while the app runs, and one that
  opens the app opens Live, or Connect while no source is saved (`+not-found.tsx`). Live combines providers in All, Categories and country-filtered For you with saved favourites and up to four category previews of six channels. Its scrolling shortcuts open Find, Favourites, custom lists and Providers; Providers keeps Add, Remove, failure advice and retry reachable until Settings supports provider management. Failed list reads offer Try again; unavailable favourites keep their reason, and provider gaps remain visible while loaded channels can play.
- **Screens.** Each screen frames itself with `Screen` (`src/navigation/screen.tsx`): its top
  app bar, and the insets `useSafeAreaInsets` still gives its content (the bottom only beside
  the rail). A screen with a list and a selected item passes `detail` (`title`, `content` and
  `onClose`): from 840dp it shows beside the list, below that it takes the list's place under
  its own title, with TalkBack moved there. The bar's Back closes it at either width. The list
  stays mounted with its state but not its scroll offset, which a list restores itself if it
  needs to, and `onClose` returns focus to the selected row. Keep the selection in the route's
  params so it survives rotation into either form.
- **Back order.** A `Sheet` (`src/ui/sheet.tsx`), a dialog or an alert closes before anything
  under it, then the showing screen's detail pane (its `BackHandler` listener, registered only
  while its screen is focused, is newer than the stacks'), then a pushed screen, then the
  destination, back to Live and out. A player or other layer that takes Back registers its
  listener the same way while it shows. This order is checked against the installed router and
  React Native's listeners; on a device it is not yet observed, nor is predictive Back's preview.
- **Sources.** `src/bootstrap/sources.ts` holds the app's one `sources` owner
  (`src/connect/sources.ts`): `restore`, `connect`, `retry`, `remove` and its `state` store. The
  root layout restores it at launch. `sources.json` in the app's files folder lists each
  source's id, kind and host, and nothing of its login. Each source's `channels` is `ready`
  with `rows`, `loading` with optional `channels`, or `failed` with `error` and optional
  `channels`. The optional `channels` retains the last successful list during reloads and
  repeated retries, while the loading status or failure remains visible. Screens show it as they
  show a `ready` list (`shownRows`), and a channel it lacks counts as loading or failed, never as
  missing. An accepted replacement login or an erased login drops it, including when the
  registry refuses removal; a refused credential erase keeps the login and its list. Late answers
  from replaced, removed or superseded reads cannot restore a list.
  Settings opens Licences on the current destination's stack through its `licences` route.
- **Saved channels.** `src/connect/saved-channels.ts` keeps each source's last channels and
  categories in the app's cache folder, `channels/`. A launch shows them while the provider is
  asked, with its failure when it doesn't answer, and gives the guide its channels from them when it
  opens. An answer that would be saved the same changes nothing and writes nothing; another takes
  the rows' place, and is saved after the guide's channels are worked out, a hundred channels per
  slice of an idle task. The file holds each channel's id, name, number, category and guide ids and
  what `src/guide/part.ts` worked out of them, so a launch doesn't again: its title, quality,
  region, language, topics and whether it is for adults. Those stay out of what shows, as do
  channels in a category this build counts as one for adults. A channel an Xtream provider marked
  for adults since then shows, and plays, until its list is in; a playlist's is looked up in the
  playlist when tapped, up to its entry as after a failed address, and refused there.
  Each list is named by the mark of the login it was listed with (Credentials, below), so none of an
  earlier login can show under a later one, also when the app is killed as it is replaced or the
  file can't be deleted. Logos, stream addresses and headers are never in it, and a list whose text
  may hold any part of the login isn't saved: a username, a password, or any part of a playlist
  link's path, query or fragment but the few public words and settings in
  `packages/mobile/accounts/login-in-text.ts` (`@mrstreamer/mobile/accounts/login-in-text`). It finds them in capitals, percent-encoded and in Base64. One
  length limit is left: a secret of fewer than six bytes isn't found inside Base64. Nor is one found
  percent-encoded within Base64, in hex, as HTML entities, in full-width letters, backwards or split
  over several texts, and a name or link part of fewer than four bytes counts only as a word of its
  own. In doubt a list isn't saved: an account whose username is a common word such as `News`, or part
  of one as `mark` is of `Denmark`, has none, nor does a playlist at `/categories/news.m3u` with a
  channel of that name.
  Every save writes a new file and deletes the others once it is whole. Android may empty the cache
  folder, and a file that is missing, damaged or of another version means a launch without saved
  channels. A file, a folder or a login's mark that can't be read now deletes and replaces nothing.
  The log (`ReactNativeJS`) says when a list couldn't be read, saved or deleted.
  The player asks `sources` for a channel's address in one place, `src/player/listed.ts`, which
  refuses one that list, saved or new, has for adults, however it was chosen: tapped, tried again,
  on Home or recorded. Play on TV asks it too. One that plays as its list comes in plays on.
- **Credentials.** `modules/credentials` seals each source's authority with an AES-GCM key the
  Android Keystore holds, one file per source id under `noBackupFilesDir/credentials`. Native
  code reads it without JS through `app.mrstreamer.credentials.Credentials.read(context, id)`,
  which returns this JSON or null, and throws when the key or the file can't be used:

  ```json
  { "kind": "xtream", "server": "http://tv.example:8080", "username": "…", "password": "…" }
  { "kind": "m3u", "link": "https://lists.example/tv.m3u?token=…" }
  ```

  `Credentials.write` answers the login's mark, which `mark` reads again: the random bytes its
  sealing began with, another set each time a login is saved, the same one again included. They
  say nothing of the login or the key, so names outside this folder may carry them.

  The app never logs either. The player is the first native worker that holds a source: it stops
  playing a source the moment the source leaves the saved list. A Remove that should wait until
  the player has let go first calls `player.release` (below) before `remove`.

  Custom guide links use the same sealed format through the module's `guideLinks`, with their own
  key and the folder `noBackupFilesDir/guide-links`. `Credentials.retain` never touches them.

- **Guide.** `src/guide/guide.ts` is the one JS owner of `modules/guide`, built with
  `src/guide/guide-sources.ts` from what both phones share in `packages/mobile/guide/`, where
  `GuidePlatform` names what each does its own way. A read tries each guide in order and fails only
  when none answers, except a reminder's programme at a start (`programmeAt`), which stops at the
  first guide that fails. A read the background overtakes answers with nothing, so
  screens read only while `awake` (`useAwake`) and keep what they showed. A saved guide that can't be
  opened reads as unavailable and is tried again on foreground and every 15 minutes. A failed
  download waits 15 minutes; a provider that says it has no guide is asked again after six hours, and
  its old guide is withdrawn at once: `GuideOwner` writes a `.revoked` file beside its folder before
  anything else, so it stays refused, also past a restart, until its folder is erased.

- **Player.** `modules/player` is the app's one Media3 ExoPlayer and MediaSession (`PlayerHost`),
  and `src/player/instance.ts` its one JS owner, `player`. Screens play a `PlayIntent`
  (`src/player/intent.ts`: live, catch-up, title or file), never an address:
  `src/player/resolve.ts` works the address out from the source's protected login each time, and
  it goes only to the native player. Each `play` is a new attempt that replaces the one before;
  commands and observations name their attempt, so nothing late from a replaced one acts on its
  successor. `player.state` holds what the native player observed (phase, position, duration,
  buffer, live and seekable, speed, failure) and the tracks the media declares, with renderer
  support for each. Renderer support does not prove decoded picture or sound. Live
  plays at its live edge and doesn't seek or change speed: going back is catch-up's. `media.quality`
  chooses a video track wherever there are several. `retry()` plays a failed attempt again with
  its address worked out afresh, from the position it reached, and `onSettled(listener)` reports
  where each attempt paused, stopped or ended, once per place, for history to save. A source reads
  only http and https, never http once its address is https; a file reads only files. Media
  buttons and system controls play and pause through the owner. `release(matches)` stops what
  holds a source or file and resolves once the native player says how it let go: `file-closed`;
  `connections-closed`, after which whether the provider counts the connection as ended can't be
  observed; or `unconfirmed` when a reader was still open ten seconds later. No reader of an
  attempt opens once it is let go. Watch is `src/app/watch.tsx`, opened with `watchHref(intent)`
  after `player.play(intent)`; the mini player shows while something plays and Watch doesn't.
  `PlayerSurface` shows the picture: the newest one mounted has it. A playlist's channel, live or
  recorded, plays the address its loaded list has (`src/player/listed.ts`), kept in memory with the
  source's sign-in and changed only together with its rows. That is a first try: when it fails before
  it played, and nobody stopped or paused it, the channel is resolved like any other, by reading the
  playlist link again until its entry (`src/player/resolve.ts`), under the same attempt and from where
  the viewer moved a recording meanwhile. What failed last is resolved straight away, as are Home's
  preview and a recording whose loaded list has no archive address. When that finds another address or
  other headers, or the link is refused, every channel of the source is resolved until its list is
  loaded anew. The live address and the archive's template are compared, whichever was asked for:
  a recording's own address can hold the moment it is asked.

- **Long work.** `src/platform/tasks.ts` runs core's paced steps a few slices per idle task, so
  catalogue mapping and naming leave taps and Back responsive. The iOS app waits for a screen frame
  between its tasks instead, since idle tasks that follow each other hold back its timers.
- **Storage.** `src/platform/storage.ts` reads and replaces whole JSON files in the app's files
  folder. Downloads and other durable native data choose their own private folders.
- **Backup and network.** Nothing of the app is backed up or moved to another phone:
  `allowBackup: false` up to Android 11, and from Android 12, whose device-to-device transfer
  ignores it, `plugins/no-backup.cjs` excludes every domain from cloud backup and device
  transfer. A reinstall or a new phone starts with no sources. Cleartext http is allowed for
  every host, since viewers type their own providers' addresses; https keeps Android's default
  certificate checks, system authorities only. Provider requests keep no HTTP cache and send or
  store no cookies.
- **Movies and series.** The app opens on Live, so `src/library/runtime.ts` asks a subscription for
  its movies and series once its channels are listed or have failed. Opening a screen that shows
  titles (Home, Movies, Series, Search, Watchlist or a title's details) asks every one at once.
- **Launch.** Restore erases orphaned sealed authorities only after an authoritative read of the
  committed `sources.json` (or when it is genuinely absent on first launch), so a connect cut short
  leaves no login behind while an unreadable, malformed, newer or uncommitted temporary registry
  keeps saved logins and bytes intact for Retry.
- **Playlist links.** `src/connect/playlist.ts` and `src/player/resolve.ts` read M3U links under
  the limits they share with the iOS app, 64 MB and 100,000 entries
  (`@mrstreamer/mobile/accounts/playlist`). A launch and Retry ask for a saved link once, as some
  providers refuse a second request right after another: the first line of that one answer checks
  the link, within 15 seconds and 64 KiB and before the size limit counts, and the whole of it has
  90 seconds. A new sign-in checks the first line with a request of its own before it saves the link.
- **Temporary copies.** `src/platform/storage.ts` and `store.ts` follow the iOS app's. The card "Share mobile account
  and catalogue behavior without changing iOS outcomes" owns their one shared replacement.

## Where it stands

Android 0.1.0 is source on `main` only: no build has been distributed, and nothing is on Google
Play. The [Android programme card](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=291935563)
lists the delivery cards that follow this one.

## Browse without a provider

Connect > Explore app opens the real Live, Home, Movies, Series, Search and detail screens with
fictional local examples. Preview mode is an in-memory browsing session. It installs no source,
account, credential or playable media and needs no provider or TMDB requests. Example content
actions, Cast, reminders, favourites and Watchlist offer Add provider before their owners run.
A Preview mode strip on every destination offers Add provider and Exit preview.
Personal list edits and download queue changes also require a provider while previewing.
Real downloaded files still play through OfflinePlay without a provider. Preview never mounts the
first-run statistics prompt or records its feature visits, and muted autoplay refuses examples silently.
Cancelling the provider form leaves the browse tree mounted; connecting normally removes the
examples. Exit preview and a fresh process restore the normal source gate without deleting data.

Source checks: `pnpm exec vitest run apps/android/test/preview*.test.ts` and
`pnpm exec tsc --noEmit -p apps/android`. These exercise rendered library browsing, action refusal,
Live/Guide display reads and the absence of writes and requests. Installed phone/tablet Back,
TalkBack, large text and real provider connection still require managed Android verification;
source tests and a JavaScript bundle do not qualify those native paths.
