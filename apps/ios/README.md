# Mr. Streamer for iOS

React Native on Hermes (Expo SDK 58), building toward the desktop app's features. It shares
`@mrstreamer/contracts`, the parts of `@mrstreamer/core` that run without Node, and with the
Android app `@mrstreamer/mobile` (which login answers each subscription's lists), and brings its
own native adapters: the Keychain, app storage, one managed native player and the modules in
`modules/` (background downloads, the downloads folder, the guide, title formats, media controls,
key commands, programme reminders and forgetting cached logins). Nothing of it is in the desktop's
install, build or packages.

The empty-roster Connect screen shows the selected welcome, then Add provider opens the ordinary
provider form directly, with no statistics prompt. Back cancels an unfinished login;
Privacy policy and existing offline copies remain accessible. New onboarding has no demo entry.
Existing labelled Demo providers remain usable and need no login or Keychain item. Its original generated movie
and two episodes use the ordinary catalogue,
player and download owners, with measured durations and no invented metadata. Files and artwork
come from the commit pinned in `src/demo.ts`; network failures are shown normally. The asset commit
must remain an ancestor of main at delivery. Live stays off pending broadcaster permission, and
the Guide demonstration remains unmet.

Settings' Demo row offers Reset demo data and Exit demo. Both remove only demo downloads, saved
lists, favourites, watchlist, history and progress. Reset starts a fresh Demo only after that erase
is established. A durable erasing marker retries unfinished work at launch; unreadable download
records or refused cache deletion keep removal incomplete. Files still read by a player or native
task stay until positive closure, even after reset. Personal providers, copies and history, media
preferences and analytics choices remain separate. Native playback, background/offline downloads,
the exact reviewer journey and public-review approval retain their own acceptance gates.

It connects Xtream subscriptions and M3U playlist links, one or several, and shows everything from all of them
together, as the desktop does: there is no subscription to switch to. Live opens on All, every
provider's channels of every country once, with their providers' logos; For you leads with the
channel watched last behind Play, then recent channels and category shelves, and Categories has
every category as a tile that opens its channels; a country is an optional filter before those
tabs (`src/live-screen.tsx`). Above them, Favourites opens every favourite channel of every
provider in one order (`src/favourites-screen.tsx`): a row plays in Watch, its star takes it out,
and Edit moves rows with Move up and Move down until Save or Cancel. Save sends the order only
while the favourites still show the rows it was made of; a list or a password that changed them
meanwhile moves nothing and says so. A Live row's star, and Watch's for the channel playing, star
or unstar the channel its provider lists now for the streams pressed, without playing anything, and
change nothing when that is no single channel any more. Both rows lead Live whatever its channels'
state: loading, failed or none. The viewer's own lists follow Favourites, a row each in the order
they were made (`src/custom-lists-screen.tsx`): holding a channel's row, or VoiceOver's Lists
action, opens a sheet that adds it to a list, takes it out or makes a New list… holding it, and a
list's Edit, Rename and Delete list work as Favourites' editor does. Under them, Find
countries or categories (`src/live-discover.tsx`) finds them by name in every provider's
channels, whatever country Live shows: a country goes back to Live showing it, on the same tab; a
category opens all its channels, and Back finds the text and results again. Cancel leaves Live as
it was, and nothing found or opened plays. While a provider's channels are still to come, or
didn't load with none of them showing, finding nothing says whose are missing rather than that no
provider has the name. Movies and Series browse the
desktop's collections (For you, New, Genres, Services, 4K and All) and open details pushed on
their tab, with seasons and episodes, the version menu, the watchlist and episodes marked by hand.
All, 4K and pushed collections have one Sort & filter sheet with title counts, the shared
collection sorts, declared quality and file-language hints, and Reset. Combined filters must
match one listed version; opening a filtered tile asks for that version over a remembered pick.
A later manual version choice in details still wins. Choices stay per kind and collection for
the app session, including Back, and Reset restores that collection's default sort. Refreshes
update counts and options without clearing the choices. An empty filtered result keeps Reset;
an initial collection load failure keeps the controls and Try again. Known audio/subtitle choices
appear when current exact-file facts are available. Counts require one eligible file to match the
other filters too. Any known track clears only its own choice; Reset clears the collection choices.
Unknown track language stays Unknown, and an unnamed canonical language code stays distinct from it.
Unread files establish no absence. Filtering reads local facts without asking the provider or probing
media. Direct original AVPlayer reads of provider titles forward changed settled track facts;
format-session renditions, copies and channels establish none. Native acceptance remains pending.
A version chosen from the menu plays again whenever the title opens, until Automatic is chosen; a
4K tile or Continue watching asks for its own version over it. While a provider needs its
password, the version remembered from it and how far its versions got are left out of the
version details pick on their own, under Automatic too, and count again once the password is
back; a version asked for, or chosen in the menu while the details show, keeps its precedence.
A movie or an episode plays in Watch from where it stopped. Home leads with the preview, then
channels to preview (On now: recent ones, else the country last chosen in Live), Favourites (its
heading always there, opening the list on Home's stack: `favourites`), Continue watching, the watchlist
(its heading always there, opening all of it on Home's stack: `watchlist`)
and Movies for you, which falls back to the provider's own list without TMDB. Home's On now and
Stage and Live's channel rows use the same guide owner for actual now/next, local times and static
programme progress, retaining category fallback in gaps. Live adds Guide alongside For you,
Categories and All, with the country filter preserved: a grid of the country's channels down the
side and an hour of a day across (45 minutes at accessibility text sizes, or where an hour would
leave a quarter-hour programme too narrow for its title), moved with Previous day, Next day,
Earlier and Later, half an hour at a time, and Now. It reads the first two day pages of at most 24 channels
in view from the same guide owner. A complete row scrolled out of view is kept while it is among the
last 1,536 programmes seen out of view, so scrolling back shows it without a read. A row whose
provider's login or guide changed is read again, and one in view whose detail tokens were evicted
straight away. An empty row, a failed one, or one with a refused later page, is read again on the
owner's next minute, or once back in view. The line at now, the programme on now, gaps, "Nothing in this window", "More in
Schedule" past the pages read and "No programme information" or "Guide unavailable" rows show
what the owner holds. A channel's name opens its Schedule and a programme cell its
programme; neither plays. Channel taps elsewhere still play in Watch. Home tiles still preview.
Schedule and programme routes stay on their originating Home or Live stack, retaining Back and
browse context. Day controls use each local date's first valid instant, including a skipped
midnight,
page at most 128 programme rows with Show more, and inspect one opaque programme detail. Only
Watch live and Play from start start playback. A programme the channel's catch-up keeps shows ↺
and offers Play from start, before Watch live once it ended and after it while it is on; Watch
offers it too for the programme on now. It plays from the programme's start for the programme's
length, never as Live, and says "Catch-up" and when it aired; an ended programme the archive
doesn't keep says why. A programme still to come offers Remind me after Watch live
(`src/reminders.ts`, `modules/programme-reminders`): iOS asks once whether the app may notify,
and a refusal saves nothing and offers Open iOS Settings. A set reminder shows a bell after the
time and Cancel reminder, and is a local notification iOS shows at the programme's start, "Starting now
on {channel}", whether or not the app runs; tapping it opens the programme's details on Live, by its
channel and start, in Live's detail column from the split width, and plays nothing. Live's reminders list (`src/reminders-screen.tsx`, `live/reminders`) groups
them by day; a cross, a swipe to the left or VoiceOver's action cancels one. At launch, on return to the app and when a provider, its
channels or the guide change, each reminder is checked: another programme at its start, or none,
takes its notification down and says so in the list, and it comes back if the programme does. The
first guide that lists the channel decides. One before it that is still loading, or couldn't be opened,
read or replaced once expired, changes nothing, even when a later guide lists the channel; only a
provider that says it has no guide is passed over. A channel no guide lists now changes nothing either. Nothing runs in the background, so a schedule changed
while the app is closed is seen at the next check. iOS holds 64, so a 65th to notify is refused, as
is one iOS won't schedule; one a guide brings back past 64 says it isn't scheduled. A reminder goes when
its programme ends or its provider is removed. Permission, delivery, tap routing and the lock
screen need a native run. Search finds
movies, series and channels by name, and the guide's programmes on now or later by title
(`src/app/search.tsx`): 20 movies and 20 series at first, each kind with its own Show more
for the next 20 until every match shows. A programme opens its detail inside Search, whose Back
returns to the results. A movie's details and each episode row have a download button whose
symbol is the download's state; Downloads lists the queue, then the copies on the phone, with
Pause or Resume on each queue row, and Cancel, Retry, Remove, Play offline and Delete as each state
allows; a download waiting its turn moves a place up or down from its sheet, a swipe or VoiceOver
(`src/downloads-screen.tsx`, `src/download-controls.tsx`). A series' details also offer Download remaining for the season shown
and Review series download for every season: after a system sheet with the exact counts, they queue
that version's episodes one at a time in the series' own order, specials included, retry failed ones
and replace a missing copy only when asked, never one Watch is playing. It goes on while Downloads
is opened over the details. Cancel remaining stops it before the next episode, as do closing the
details, another version, any version accepted in the menu, the same one included, and a new login
or the provider's removal; what was queued stays. An addition already asked settles, but a retry or
a missing copy's new addition is only written while the run still stands
(`src/series-download.ts`, `src/series-download-row.tsx`). Play and Resume always stream; a
copy plays offline from Downloads,
its menu and an episode's check. The native owner schedules the queue and hands the next background
task to iOS before answering a background wake. iOS can defer starts, and force quit ends transfers.
Actual background and physical-device acceptance remain separate from source and compilation checks.

## Where it stands

- **iOS 0.1.0**, build 21 (archived from `release/ios-0.1` at `93e256dd`), replaced build 17 on
  Apple App Review on 6 November 2026 with manual release, where Apple readback confirmed
  `WAITING_FOR_REVIEW`. None of the work below changes that build or its review
  ([release card](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=288153777)).
- **iOS 0.2.0** is the parity wave on `main`: M3U playlists, XMLTV guides and channel mapping, the
  guide grid, programme Search, catch-up, custom lists, reminders, Live audio and subtitle tracks,
  embedded and online subtitles, the next-episode countdown, speed and Now Playing, the download
  queue's pause and order, offline series, metadata and diagnostics recovery, interface language,
  lighter launch and Automatic quality, and the adaptive iPad and Duo layouts below. Build 19,
  archived from `main` at `a80a34e2`, has been on TestFlight for the internal "Private iPhone
  testing" group since 3 November 2026, with the Downloads header ring and Play on TV. Build 18,
  from `7229b687`, predates both and stays available to the same group. There is no App Store
  release of 0.2.0. Build 20, from `99570bc6762add379589f7d999cb075a7a4f725b`, was delivered
  to the same internal group on 4 November 2026: Apple reports `VALID`, upload `COMPLETE`,
  `IN_BETA_TESTING` and group membership. This is internal beta availability; physical-device,
  receiver, playback/audio/GPU and accessibility acceptance remain separate, and the prebuilt
  React, ReactNativeDependencies and hermesvm dSYMs are still missing. Store images remain blocked
  by the 0.1.0 review, no editable 0.2.0 Store version and no documented Duo display type. Simulator
  results go on the [native acceptance card](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=288197148), and the [release card](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=288153777)
  holds what it still needs.
- **Play on TV** ([card](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=288196691))
  is in build 19, not build 18: an open Cast sender without Google's SDK, and the phone serving
  the stream on Wi-Fi while the app is in the foreground ([below](#play-on-tv)). It hasn't played
  on a real TV or been tried on a physical iPhone or iPad yet. More media formats have a researched route that hasn't been qualified on a device; its
  delivery card is blocked
  ([formats](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=288196422)).
- **Elsewhere:** the Mac App Store is a separate, planned desktop release whose sandbox feasibility comes first, with nothing submitted
  ([card](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=262337967)), and an
  Apple TV app is a future plan. Full desktop parity isn't claimed.

## Its own install

`apps/ios` is left out of the root workspace and has its own `pnpm-workspace.yaml` and lockfile,
so React Native never changes what the desktop installs. The shared packages are linked as source;
`metro.config.cjs` resolves their imports (arktype, effect) from this app, one copy of each, so
keep those two at the versions the root lockfile holds. Native modules are pinned to the versions
`expo@58.0.9` bundles (`node_modules/expo/bundledNativeModules.json`), not to what `expo install`
or the registry offers later, and the workspace doesn't install peers on its own, so only the
native modules named in `package.json` are linked into the build.

Run these commands from the repository root after installing the workspace. Pass the root's
pnpm version to Corepack because the iOS workspace can otherwise select a different version.

```sh
pm=$(node --print "require('./package.json').packageManager")
corepack "$pm" --dir apps/ios install --frozen-lockfile
pnpm exec tsc --noEmit -p apps/ios
pnpm exec tsc --noEmit -p apps/ios/scripts
```

To check the real iOS entry and its imports, run the same Metro export as CI.

```sh
pm=$(node --print "require('./package.json').packageManager")
CI=1 corepack "$pm" --dir apps/ios exec expo export --platform ios --output-dir ../../.local/ios-export --max-workers 2
```

This export needs no native build or signing. It proves bundle resolution; native behavior still
needs a simulator or device run. A pull request that changes the packages, Expo config or native
code also compiles the app for the simulator on GitHub (`ios-build.yml`), without running it.

Expo SDK 58 is a prerelease (React Native 0.88 release candidate). It is the first SDK whose
template adopts the UIScene life cycle, without which an app built with the iOS 27 SDK stops at
launch. `patches/` adds `URL.parse` and `URL.canParse` to React Native's type of the global `URL`:
at runtime Expo installs a WHATWG `URL` that has both.

Xtream stream addresses carry the username and password in their path, so they stay out of logs
and failures. `patches/` changes expo-video's warnings, which named the address and printed the
whole error with it, to name an error by domain and code only, and describes its asset without
its address, which AVKit's logs print. The player's failures reach the screen through
`withoutLogin` (`src/errors.ts`). `patches/` also makes expo-file-system's two handlers of
background session wakes answer at once for a session not theirs: Expo calls the system's handler
only once every handler answered, and theirs would wait forever on the app's download session.

On iOS 26.1 and later react-native-screens 4.29.0 lost a tab the viewer picked whenever a React
commit landed between UIKit's `shouldSelectTab:` and `didSelectTab:`: the tab showed, but JS kept
the one before, so the tab took no touches and leaving a tab closed nothing. `patches/` carries
upstream's fix to `RNSTabBarController.mm`, unchanged: it marks the controller's own selections
instead of the viewer's. It is the v4 backport of
[#4862](https://github.com/software-mansion/react-native-screens/pull/4862),
97ec4e250282bf4bdf376da9cd293ee9dfb385da, which applies to 4.29.0 byte for byte, then the
follow-up [#4894](https://github.com/software-mansion/react-native-screens/pull/4894) (#4890),
23127222c39b6d44aded6ef11130a7513dbb2735, both in react-native-screens 4.30.0
([issue #4855](https://github.com/software-mansion/react-native-screens/issues/4855)). Drop that
hunk once the SDK's react-native-screens is 4.30.0 or later.

`patches/` also lets the native labels follow a new interface language without a relaunch,
which react-native-screens doesn't do up to 4.30.1. A tab's title goes to its `UITab` before its
tab bar item, as upstream already does for its image
([#4813](https://github.com/software-mansion/react-native-screens/pull/4813)): on iOS 26.1 and
later the item write repaints the bar from the tab, so the title showed one change late. And a
screen under the visible one keeps its title and the back button above it current; upstream
configures it again only when it shows, so Settings' back button kept the language it was opened
in.

SDK 58 links prebuilt modules, which a patch can't reach, so `package.json` has autolinking build
ExpoFileSystem, ExpoVideo and RNScreens from their patched source.

## Public catalogue policy

The public iOS app excludes recognised adult channels, movies and series. Provider adult flags
and the shared category-name recognition are authoritative for this classification. Movies and
series are filtered before indexing, so browse, Search, Continue watching and details share the
same permitted catalogue. Saved watchlist records are checked against current provider lists and
remember a recognised exclusion across later removals and relaunch. Ordinary versions remain
available when a provider marks another version of the same title.

Playback rechecks that authority through format preparation and native admission. Raw catalogue
changes revoke pending or attached recognised sources. Queued download authorization waits for
the current title lists, so it can fail when no saved or provider catalogue is available.
Playback and new/retried download requests check the latest raw catalogue too, including while a
replacement index is being built. Newly recognised unfinished downloads are fenced without
removing their records. Recognised copies are hidden and cannot play; their files remain intact.
Ordinary personal copies remain playable offline. There is no adult opt-in in this release and
desktop policy is unchanged. Provider data with no recognisable classification is not proven
adult-free.

`test/downloads.test.ts` exercises refresh, restore, saved entries, stale action requests, a
restricted transfer and retained offline playback against the fixture provider. Native iPhone
acceptance remains separate from these service checks.

## Managed native playback contract

The pinned expo-video patch adds iOS contract version 1 on its existing player. After checking
`mrStreamerPlaybackContract`, an imperative owner can use `replaceObservedAsync`,
`detachObservedAsync`, `getObservedTracksAsync` and `selectObservedTrackAsync`, and subscribe to
`playbackObservation`. Attempt IDs are increasing positive safe integers. Native item IDs name
actual item objects. The first admission latches managed mode; legacy replacement and track
setters then refuse writes with `ERR_OBSERVED_LEGACY_WRITE`. Expo's native property setters
cannot throw, so the package's existing binding installs instance setters that call a synchronous
native assertion. Native setters also refuse the write. The existing player remains the owner.
Managed v1 accepts clear sources only. Any nonnil `source.drm` is rejected with
`ERR_OBSERVED_DRM_UNSUPPORTED` before admission, without consuming its attempt ID or starting
asset/key work. The legacy DRM path is unchanged.

Detach retires immediately and awaits owned asset/track loads before returning its local receipt.
`providerDisconnect: "unobservable"` cannot confirm a server connection has closed. A failed or
pending detach keeps admission blocked. Failure events expose only allowlisted domains and numeric
codes. Direct HLS HTTP causes may remain unknown; error-log numbers never become HTTP statuses.
Managed items do not run independent HLS playlist discovery or hidden foreground/reset reloads.

`src/playback.ts` is the sole app consumer. It installs one observation listener before any
attempt, allocates increasing attempt IDs before lookup, and filters sequence, attempt, exact
item and source revision. Legacy status/load/playing/time/end events no longer update playback.
A fresh nil-source player's fixed not-drained refusal permits one bootstrap retry on the same
player and attempt. Track policy uses the accepted pure decisions and native readback described below.
An attended Live channel uses core's quality order and bounded recovery. Before the first playing,
Automatic can try three candidates; an explicit channel pick plays alone. After playing, transient
failures reconnect after 1, 2, 4 and 8 seconds: to the candidate that played, except when
Automatic's stream stalled, lost its connection or didn't start, which opens the candidate a
quality below it; a lower one that fails before playing steps lower again or goes back
(`nextStep` in `src/media-policy.ts`). Thirty seconds of actual
playing on one attempt earns those four reconnects back. This permits at most seven opens in the
first unstable stretch and four after a stable reset, with no cross-provider fallback.
A playlist's channel plays the address its loaded list has. When that fails before it played, a
refusal included, the failed stream and its connection lease are let go of, the playlist is read
again and the channel plays the address it has now, which adds one open. A start reads the playlist
once at most, and its other candidates use that read. The channels it read then show in Live TV,
and one that is for adults by now doesn't play, also when a read of the movies and series alone
found that. The channel that failed last in Watch, Picture in Picture or AirPlay reads the playlist
straight away on its next such start, until it plays there or on a TV. A refused link's addresses
aren't used live until a read begun after the refusal; its recordings still play. Home's preview,
recordings and a TV don't read it again because a stream failed.

Only Watch, Picture in Picture or AirPlay, without viewer Pause, arms Live's deadlines: twenty
seconds from native attach to first playing, suspended while the channel shows Paused, then
fifteen seconds without media-time progress while native playback is not paused. Disarming preserves
spent time; progress resets the stall.
Lookup, download reclaim and reader drain have no startup deadline. Home preview, titles and
copies gain no watchdog or automatic recovery. Native unknown failures stay unknown; a measured
app deadline reports the network policy category without claiming an HTTP cause.

Each automatic attempt keeps the same viewer Choice, frozen track policies, holds, options,
pending Request and signed-in Source binding. It changes no Watch, PiP, mute or navigation intent.
Backoff shows Connecting and counts no telemetry playing time. Pause, Close, setting aside or lost
attention cancels recovery; a login replacement cannot reopen under either login. Explicit Try
again takes a fresh source binding and budget while keeping the Choice and confirmed holds.
There is one outcome per Epoch, true at first playing or false only when none played, and one
terminal failure. Every attach still waits for actual native and format closure and lease return;
a three-second drain wait failure stops recovery. These source rules still need native proof.

Stop, failure and replacement retain actual native detach and format close/closed promises before
publishing idle or failed. Replacement waits for positive matching native acknowledgement and all
format readers, including a late opening. A three-second wait can fail the new selection, while
real closing continues. Rejection, obsolete receipts and unknown closure keep admission blocked.
Direct streams appear in `Playback.closing`, which the Downloads screen shows as waiting. Stop
still returns `Saved`; progress-save completion does not prove reader closure or provider
disconnect. Close, Pause, Picture in Picture and AirPlay retain readers. A provider stream's
download lease is acquired before lookup and given back at once when nothing was submitted,
otherwise only after that positive closure; uncertain closure keeps it for the process.
`playbackReaders(key)` captures every reader of an item not yet known closed, the playing one and
retired, failed or uncertain ones, for copy deletion. Capture it before Stop.

Watch queries fresh track snapshots on menu opening. Ready and track observations also refresh
facts. Choices retain the exact native record, item, attempt and revision, refuse unplayable
options, and offer Off only when native allows it. Checkmarks use actual selected IDs after
readback, never a request acknowledgement. Display names are labels, not language, default or
forced facts. Missing language stays optional. A late menu or choice cannot act after Close,
navigation, replacement or a new revision. Automatic track choices use the frozen policy and
confirmed sound; native acknowledgements alone never establish a held or remembered selection.

Producer R54 compiled the player and passed five actual-player XCTest cases. R59 established HLS
playback, exact-record audio/subtitle selection and readback, stable consecutive revisions, Off,
item/revision fences, local MP4 and allowlisted failure payloads. R145's corrected six-row HLS probe
passed against a direct native oracle. Its instrumented loader boundary, held real group result and
both actual stale callback orders passed, with one sensitive stale-error control. These disposable
seams do not prove unmodified production timing equivalence. Same-item late/reordered groups and an
actual unplayable option remain capability-blocked. These are producer results, not consumer
Release/UI acceptance. Scoped producer fixtures remain in
`test/native-player-r24`; `managed-playback.test.ts` and the existing caller suites exercise the
app through native-port stand-ins. Actual consumer Release/UI verification remains required.

## Speed and Now Playing

Watch's Speed plays movies and episodes at 0.5× to 2×, saved in `media-preferences.json` for
every later title; channels and catch-up always play at 1×. A paused player stays paused when the
speed changes. The checkmark is the rate the patched player reports in each state observation
(AVPlayer's rate while it plays, else its default rate), never the request.

`src/media-controls.ts` and `modules/media-controls` publish Now Playing while Watch, Picture in
Picture, AirPlay or a Watch set aside shows the player, never Home's silent preview: a title's
name, line, length when known and position; a channel's name and Live; a programme from
catch-up its own name, Catch-up, length when known and position. Every kind also publishes its
reported speed and current playback rate, zero while paused. No address, provider, login or artwork goes there (a
channel's line in the app can name its provider). Stop and failure clear it and its commands.
Close pauses and clears them only when neither AirPlay nor Picture in Picture retains playback;
while either remains, Now Playing and its supported commands remain. The player's `ownsNowPlaying` keeps the audio session unmixed so iOS shows it,
without expo-video's own command targets. Play, pause, ±10 s, a position and next go through the
same calls as Watch's buttons; next only while Watch shows, and a channel takes play and pause
only. During a countdown, play and
pause only end it, as Space does, and Pause holds a Watch set aside paused. Each command names the
item it was sent for and is dropped once another shows. These are source and service checks; the real lock
screen, Control Center, headphones and background behavior still need native acceptance, including
where iOS shows next beside the ±10 s skips.

## Play on TV

Watch's TV button plays what plays on a Cast TV on the same Wi-Fi, through an open sender: no
Google SDK, account or registration. `modules/cast` browses `_googlecast._tcp` only while the
chooser is open, so Cast never makes iOS ask for Local Network before then; a provider on the
local network may already have made it ask. Denying it keeps this iPhone and AirPlay. It opens TLS to the TV's port 8009 and serves media. `src/cast.ts`
owns discovery and the relay, and `src/cast-media.ts` the way each kind of source goes to a TV. With Android it
shares `packages/mobile/cast/`: `session.ts` and `protocol.ts` speak the protocol (Default Media
Receiver `CC1AD845`, LOAD, PLAY, PAUSE, SEEK, SET_VOLUME, STOP, CLOSE and the heartbeat), and
`playlist.ts` decides what a TV is given of an HLS stream.

- **One reader, on the phone.** A TV is a route of the one player (`playback.ts`): the same lease
  and readers, with the relay as the stream's reader in AVPlayer's place. This iPhone, AirPlay,
  Picture in Picture and a TV never play together: while a TV plays, Watch hides AirPlay and
  Picture in Picture, so Disconnect and play here comes first.
- **What the TV gets:** `http://<phone's Wi-Fi IPv4>:<port>/<128-bit token>/0.<ext>` for one load,
  with the title and its line. The relay reads the provider with the source's headers, follows
  redirects itself and rewrites every playlist to opaque paths under the token, so no provider
  address, login or header reaches the TV. Revoking the token cuts its requests and connections.
- **First profile.** Matroska goes through a format session from 0 as fMP4 HLS, with resume as
  the LOAD's `currentTime`, the chosen sound track's rendition only and no subtitles. Refused
  with a plain reason before anything reaches the TV: AVI and other files, keys (even one that
  appears later), a channel that isn't HLS, no private Wi-Fi address, and HLS variants whose
  CODECS name anything outside H.264 up to level 4.1, 1080p and AAC (a Matroska file's own
  playlist must name them). MP4 and MOV go as they are, byte ranges and every track, and a
  channel's variants that name no codecs go unchecked: a TV that can't play them says so, and
  Watch says "<TV> couldn't play it." A Matroska file with any sound outside AAC, even beside an
  AAC track, is refused, since its renditions don't say which is which. Watch hides Audio,
  Subtitles and Speed while a TV plays.
- **Foreground only.** Leaving the app with a TV connected asks iOS for background time at once:
  the TV's media stops, the token goes, readers close and the lease returns, then the receiver
  stops and the connection closes, and Watch says "Stopped on the TV when you left the app." Without that time, or once it ends,
  the relay and the TV's connection close natively; a Matroska title's format session then
  closes when the app runs again, as one paused here does. The screen stays on while a TV is
  connected. There is no silent-audio keepalive. How long a TV plays what it buffered after the
  phone stops serving is unmeasured.
- **Ending on the TV.** Its remote, another sender's load or its receiver quitting ends the route
  where the title got to, says "<TV> stopped playing it." and leaves the TV to whoever plays
  there; a lost connection says "Lost <TV>." A title that finished stays finished.
- **Trust.** The TV isn't authenticated, as on the desktop: whatever answers the browse as a TV
  gets a TV's address and title, nothing more.

`test/cast.test.ts`, `test/cast-media.test.ts` and the `cast-*` tests in `packages/mobile/test/`
check the sender against a fake TV and the relay's rewriting on Linux. The module builds and links for the iOS 27 simulator, where Watch shows the
TV button and the chooser; nothing has played on a real TV or iPhone. Local Network on a
physical iPhone, discovery of a real TV, TLS to a real receiver, the relay reached from a TV,
playback, background timing and energy all still need a device.

## How it is built

Each responsibility has one owner, a plain module with a store the screens read:

- `src/account.ts`: the saved subscriptions and their lists. It adds them (the provider checks
  the login before anything is saved; the same account added again updates the one saved),
  edits, retries and removes them, signs each in with core's Xtream adapter (shared with the
  desktop) or a playlist link with `src/playlist.ts`, and loads each one's channels, and its movie and series lists once its login is
  checked. Each has its own login, loads and failures: one that fails, reloads or is removed
  leaves the others as they were. Changes to the registry and the Keychain run one at a time.
  Its requests to the provider ask iOS's URL cache to keep nothing: the cache would store each
  answer on disk under an address carrying the login, and answer a later Connect or reload with a
  failure a panel allowed it to keep. The first private betas didn't ask, so
  `modules/forget-cached-logins` empties that cache once, at the first launch of a build that has
  it, before the app's JavaScript runs.
- `src/catalogue-cache.ts`: each subscription's last channel list and movie and series lists, in
  Caches, which backups leave out. A launch shows lists saved less than 12 hours ago as loaded and
  asks the provider for none, though the login is still checked; older ones show while they load
  again, and stay when that fails. Reload, Try again and an add always ask. `account.ts` decides all
  of that; this module only keeps the files, one operation at a time per list. A copy holds the
  fields the app reads, with artwork addresses that could carry the login as none, and isn't written
  when other text holds a login secret (`login-safety.ts`, backed by
  `packages/mobile/accounts/login-in-text.ts`). Every row is checked on reading; version 1 copies
  saved by earlier versions also run the shared login check before use, upgrading to version 2 when
  they pass or being discarded and replaced when they fail. A list may take 64 MiB and 250,000 rows, every list together 256 MiB, the oldest movie
  and series lists going first. A new password or a removal deletes a subscription's copies first,
  and no write of the earlier login is saved after that.
- `src/startup.ts`: whether the app is still opening. A launch opens once every saved list has
  been read and the channels and the movie and series collections are worked out of those that
  show. A missing, unreadable or doubtful copy only ends that list's read, and a password the
  Keychain lost leaves that subscription with nothing to read; the other subscriptions' reads and
  views still hold the opening. With no subscription saved it opens at once. No login check or
  provider answer is waited for; a list a provider already gave is worked out with the rest.
  Until the app opens, `titles.ts` batches saved titles while another launch password or list
  read is pending, so providers' saved lists are indexed together once. After 8 seconds, once
  the saved registry is known, pending disk or Keychain reads stop holding the splash: known
  lists are indexed and show, and late answers join them after opening. The timer cannot
  interrupt synchronous JavaScript work. `src/startup-screen.tsx` covers the screens until then: iOS's launch screen
  (`expo-splash-screen`) and then the app's own copy of it at the same place, both drawing
  `assets/splash.png`, the approved artwork, kept as it is (nothing generates it), with "Opening
  your library" beneath after a second. Nothing on it moves.
- `src/media-preferences.ts`: separate saved title language, audio and subtitle policies, global
  Live quality and each channel's chosen stream in Documents/media-preferences.json. The same
  owner keeps the previous accepted raw contents in media-preferences.accepted.json before
  replacing the primary, so a refused native delete-then-move recovers that choice ahead of a
  pending proposal. Existing unreadable preference files make the owner read-only. Settings > Media uses system sheets;
  accepted choices are written before rows update, and failed writes keep the previous choice.
  Titles keep the device language until changed, then rebuild the index and collections in tasks
  and read TMDB names/details/episodes in that language. Saved manual version picks still win.
  Audio defaults to Follow title language, with original/preferred-language options. Playback
  targets the effective title language and falls back to the native playable default
  when unavailable. Subtitles default to forced-only, with Off/preferred-language options. A
  channel's pick, written through the same accepted path, names one of the streams the channel
  lists, by opaque subscription, channel and stream ids only; it replaces a pick kept under the
  channel's other stream ids, Automatic removes it, and picks in a shape this build doesn't know
  stay read-only. `src/media-policy.ts` holds the pure decisions the player applies: tracks from
  observed native snapshots, holds and readback confirmation, remembered manual picks, file track
  facts and the Live recovery table. Each viewer choice freezes audio/subtitle policy and actual
  title/original language; Try again keeps these and confirmed descriptor holds. Automatic choices
  use playable native options, and forced subtitles follow confirmed sound. Manual requests become
  holds only after actual readback, then remember a changing pick through this same preference
  writer. Settings changes affect the next choice. Live uses core's global quality and accepted
  channel pick to build its candidate plan. Watch's Quality sheet remains available while loading,
  playing, paused or failed. A pick writes before a new Choice starts; Automatic clears an override,
  including one that failed. A refused write keeps the accepted choice and current playback.
  Erase-history removal forgets the provider's picks or retains its erasing marker for launch retry;
  keeping history keeps the picks. Quality persistence, recovery timing and PiP/AirPlay through
  reconnect still require exact native and physical acceptance.
- `src/details-cache.ts`: title and season details opened, in Caches/details. Each provider's facts
  of a title sit under its subscription; TMDB's about of a title and of a season are shared, as its
  list metadata is. `titles.ts` decides when one shows; this module keeps the files, one operation
  at a time per subscription. A record holds the fields the app reads, artwork addresses that could
  carry the login as none, and isn't written when other text holds a login secret (`login-safety.ts`,
  backed by `packages/mobile/accounts/login-in-text.ts`). Saved provider title records and file facts
  are checked again on reading, and copies that fail are discarded or rewritten without the failing
  rows. A record may take 8 MiB, every record together 64 MiB and 2,048 records, counted
  in the UTF-8 bytes written with what writes under way have reserved, and a write left halfway that
  the disk won't delete counts too; the least recently written go first, up to 64 for one write,
  which isn't made when they don't make room. One older than 182 days isn't read. A new password or
  a removal deletes a subscription's records with its lists, and no write of the earlier login is
  saved after that. Launch reads no record: the budget is counted at the first write.
- `src/artwork-cache.ts`: channel logos and title pictures as files in Caches, so they show
  again after a relaunch and offline. React Native's Image only gets a file: its own loader would
  fetch through iOS's shared URL cache, which keeps answers on disk under their address. Pictures
  are fetched by expo-file-system's `DownloadTask` on its foreground session, which keeps no URL
  cache (`src/picture-transfer.ts`, which Downloads uses for a copy's pictures too), four at a
  time and one per address, for at most 15 seconds and 5 MiB each; a picture no one shows any more
  before its turn isn't fetched. The cache owns 160 MiB and 6,000 files, counting any it couldn't
  delete yet: a picture is let in once it fits, the least recently shown going first but never one
  showing, else it shows the fallback. One unseen for 60 days goes, and one fetched over 30 days
  ago is fetched again while it shows. A failed fetch, or a file that won't draw, shows the
  monogram or the title's name, and is tried again after five minutes or a relaunch. Only an
  address that gives away none of the logins signed in (`login-safety.ts`, backed by
  `packages/mobile/accounts/login-in-text.ts`), while every login
  this process signed in still is, enters the index, which is checked again against each login
  signed in later. Any other picture is kept only for the session, in a folder the index never
  names and the next launch empties: an address carrying a login goes as soon as that login is
  replaced or removed, and after such a change, lists of the earlier login may still show, so new
  pictures wait for a relaunch to be kept. A download's own pictures stay in its folder.
- `src/subscriptions.ts`: the registry, `subscriptions.json`, and how private beta 2's one
  subscription in `state.json` becomes its first entry under the same id. Accounts removed with
  their history kept are remembered, so adding one again takes its id, and its history, back. Ids
  whose Keychain item an add or a removal was writing when the app stopped are listed, and the
  next launch removes those items; nothing else in the Keychain is touched. Ids removed with
  their history are listed until all of it is deleted: each launch deletes what is left, and no new
  subscription takes one of those ids. Playlists, with their group mapping, are kept apart under
  `playlists` and `retiredPlaylists`, each with its place among all of them, so builds before
  playlists read the file as they wrote it.
- `src/playlist.ts`: a playlist link as a provider. It reads the playlist as it arrives, within
  64 MB and 100,000 entries, and imports it with core's parsing and group mapping, as the desktop
  does. The link stays in it and the Keychain; its secrets, and query values long enough to be a
  token, are the login the failures and saved copies keep out, as written or encoded. Every other
  query value but `type` and `output` is uncertain: saved copies hold none where no name's
  character runs on from it (core's `whole`), however short, so a list or file whose text holds
  one, as `en` from `lang=en`, isn't saved. The native guide reader and its redirects get both, and
  an https link's guide address is held to both before it is asked over http. Why a playlist didn't
  load is kept in English and said in the interface language by `src/errors.ts`.
- `src/playlist-groups.tsx`: a playlist's groups from Settings: what it holds, each group's pick of
  Live TV, Movies, Series or Skip, and the entries left out with why.
- `src/sources.ts`: each subscription's provider adapter and login, apart from every store, so no
  screen, snapshot or failure holds a password. Requests go to the subscription that lists what
  they name (`OwnedId`), and a failure hides only that subscription's login.
- `src/library.ts`: every subscription's channels together, by core's names, quality grouping and
  country rules, and the desktop's way of combining them: categories of one name in one country
  are one, and a channel is never joined across subscriptions. Two channels of one name say which
  subscription each is from. Channels in no category their provider lists come last, as Other
  channels, or as All channels when none lists categories, so Live shows every channel the
  desktop does. Each subscription's share is kept until its list changes; a new list is worked
  out a few slices per task (core's `steps.ts`), so input is handled between them, while what
  showed before stays.
- `src/titles.ts`: every subscription's movie and series lists, indexed together by core's
  `indexSteps`, both kinds a few slices per task so input is handled between them, and shown only
  once finished: a movie two list under one TMDB id is one title with both versions, never by
  name. The provider reads each list's rows a few slices per task too. Core's collections and
  search, details with TMDB's facts, and the file each version streams from, asked of its own
  subscription. TMDB's metadata comes from core's store (`metadata/store.ts`, shared with the
  desktop) and is kept in Caches. Opened details are saved (`details-cache.ts`) and show again
  after a restart: a provider's facts without asking while younger than a day and its lists
  haven't come again, else while it is asked, replaced by its answer or kept when it fails; TMDB's
  likewise for 150 days, a day when TMDB didn't know the title, and a TMDB failure is asked again
  at the next open. The details screen shows what is saved at once, and the answers as they come
  (`read.ts`). Nothing of a login replaced or removed since shows. Where a title streams from is
  only ever asked of its provider under the current login, never read from a saved record.
- `src/viewing.ts`: favourite channels, how far titles got, episode marks and Continue watching:
  core's `ViewingRecord` service over core's in-memory store, its snapshot in `viewing.json`, one
  record per subscription under its id. A favourite keeps its provider's stream ids of the channel
  and shows by the channel Live lists now (`account.ts` hands it the library as it shows), so a
  channel's qualities are one favourite and the same ids of two providers are two. `src/favourites.ts`
  reads them for the screens: a favourite opens only as a channel its own provider lists while
  that provider signs in. The others, of a provider that needs its password, whose channels
  haven't come or no longer list them, are counted under the list by provider, open nothing and
  keep their places, as a new order moves only the rows shown. An order made from favourites that
  changed since is refused, and a write `viewing.json` won't take leaves the record as it was.
  A provider removed with its history kept keeps its favourites for its return; removed with its
  history deleted, they go too. Beside the record, `viewing.json` keeps which of a provider's
  stream ids were seen together in one channel (`favouriteMembership`, `src/viewing-membership.ts`),
  given to core's record through its optional `favourite` port. So a favourite stays one
  favourite while its provider lists only some of its qualities, across relaunches too: one star
  takes out every stream of it, and a new order moves them all, so a quality listed again brings
  back neither a removed favourite nor an old order, as long as some stream still shows them
  together. A panel listing qualities' rows again in other categories can leave nothing that
  does, which looks like a real split: a stream no list shows then stays a favourite of its own,
  an unstar can leave it saved, and the favourite comes back once it is listed again. The
  channels listed now always win: streams
  a list splits between channels follow theirs, and those no channel lists stay saved on their
  own until one channel lists them together again; no name or other provider joins them. Every
  write of the record writes this memory with it, and a regrouping the catalogue shows is written
  as it shows; one the file refuses waits for the next write, so a relaunch before then doesn't
  know it. Starring, unstarring and reordering are decided and written before their promise is
  answered. A file without the memory, as earlier builds wrote, gains it from the channels shown
  from then on; what they no longer show of an older favourite can't be known. A memory of
  another version, or one this build can't trust, is written back as it is, and favourites then
  go by the channels listed now alone, until a provider's history is deleted: as it can't tell
  what of it was that provider's, that deletion drops all of it. An older build that writes the
  file drops the memory.
- `src/watchlist.ts`: saved movies and series, each subscription's record in `watchlists.json`,
  shown as one by core's watchlist rules. Beta 2's `watchlist.json` is read until the first change.
  It also gives the Watchlist screen its rows (`src/watchlist-screen.tsx`), newest saved or by
  name. A row is the title the lists have now, or what was saved of it, with why it isn't listed:
  lists still loading, lists that didn't load or a password needed. "No longer listed" shows only
  once every provider that may list it answered and its lists are indexed. Nothing playable is
  made of what was saved. Remove takes out the entry as it stands then, for every provider
  showing it, and nothing when a sheet left open names records gone since. A provider removed
  with its history kept keeps its saves for its return; removed with its history deleted, its
  saves go too. A refused write leaves the entry and says so.
- `src/downloads.ts`: movies and episodes downloaded to the phone, as the desktop's downloads:
  `downloads.json`, a folder per download in `Documents/downloads`, and nothing else. Transfers go
  through `src/download-task.ts` to the app's own native scheduler of one background URLSession
  (`modules/background-downloads`), so the bytes never pass through JavaScript. It runs one task at
  a time and goes on to the next authorized download by itself while the app is in the background
  or suspended, and after iOS ends its process: the next task is persisted and handed to iOS with an
  earliest begin date a second after its provider's last request ended, before the system's wake
  handler is answered, or the wake is refused after five seconds. iOS may defer it further; a
  user's force quit ends the transfers. In the foreground, `downloads.ts` keeps a window of up to
  32 exact file authorizations: each is reserved, written on its record, then armed with the
  file's request, made from the login only then; the native side keeps the request, headers and
  resume data in the Keychain, per subscription, never in a record. Each subscription's download
  authority is a generation bound to its exact login by `account.ts`, outside the login itself, so
  lists, Live and artwork never wait on it and a failed binding holds back downloads alone. A new
  password or a removal first fences the subscription's downloads durably, in the native ledger or
  by deleting its Keychain items, without waiting for a transfer to end; when neither can be made
  the change is refused. After a ledger fence the subscription's whole Keychain service goes too,
  requests and resume data of reservations never armed included, or at the next reconcile. Only an
  authorization's own receipt changes its record, once, by its
  sequence, and is acknowledged once written down. A pause for playback keeps the same
  authorization; a request that breaks in front of the viewer fails, and Retry goes on from its
  resume data; one that breaks while nobody watched waits for the app to be open. When the server
  refuses resume data, the native side deletes it and starts once more from nothing, and says so;
  when the phone can't delete it, the download fails, and only Retry asks again. A Keychain that
  doesn't answer, as before the first unlock, never counts as a missing login: a finished file
  waits with every byte, and nothing starts in place of resume data it couldn't read, until a later
  reconcile. The first time the app is open in a process, every receipt is taken in, unfinished
  removals finish and logins are bound before anything new starts, a launch the viewer sees
  holding the native queue from its first moment; a receipt that can't be written down keeps its
  file and holds its download back from the queue until it is, a completion from its
  subscription's removal too; a native queue whose authority is damaged
  is started over once then, keeping copies, records and logins, and a locked or full one never is.
  A stream of the same subscription takes the connection first with a lease of this process
  (`onAdmission` in `playback.ts`): the transfer pauses, then is cancelled, and the stream waits for
  its request's actual end and a second of grace, or fails rather than ask for a second
  connection; damaged download storage alone never holds it back. A stream also waits a second
  after the stream before it, except a live channel whose address is known, after a stream that
  played and was open for at least a second: it starts at once. When that is refused, or the
  player couldn't prepare it within 5 seconds, its playlists and tracks read, it is tried once
  more a second after it closed, then goes on as any other start. A playlist's channel reads the
  playlist again for that try, and uses its loaded address only when the playlist's host can't be
  reached, has a server error, was asked too often (HTTP 429) or takes over 10 seconds: any other
  refusal, a web page, or a playlist that has the channel no more, or only for adults, ends the
  start. Its login's channels then wait the second again for as long as the app runs, unless that
  try was refused too: then until another channel waited and played on its first try (`waits` in
  `playback.ts`). Films, catch-up and a TV always wait. A paused stream keeps its lease until
  Stop. Removing a download writes its intent on its record, fences its authorization, then drops
  the record; its folder goes once its task and every player reader of the copy actually closed
  (`playbackReaders`), and otherwise stays until they do or the next launch. A copy is
  complete only once the native side moved it into place at the whole size the server announced,
  under authority read again just before; a file beside an unfinished download is deleted before
  it is authorized again. A removed subscription's unfinished downloads end, with their files and
  resume data; a copy completed first stays, plays from the phone with no login or network, and
  keeps its own progress, also given to the subscription's viewing record while it is saved. A copy
  playing goes on when the last subscription is removed. Build 14's queue is copied into
  `queue-v2.json` before its `ledger.json` is emptied, and its resume data, and beta 3's under
  `download:<id>`, is taken over by a later request of the very same address; going back to build
  14 is not supported.
  Each newly downloaded episode also keeps the exact immediate successor from its provider's
  series order. Watch offers manual Next, and the countdown once an episode played to its end,
  only when that successor is a complete local copy of the same provider and series version.
  Next saves first, then rechecks the copies and uses the target copy's own resume point. A
  missing copy stops continuation without skipping or streaming. Older copies with no saved order still play normally.
  `modules/downloads-folder` makes `Documents/downloads` at launch and keeps it out of backups;
  `modules/background-downloads` keeps its queue and the one file it is finishing in Application
  Support, out of backups, and its request authority in the Keychain, both readable after the first
  unlock (native: both take a new build). Swift compilation, iOS scheduling, wakes, termination,
  first unlock and the Keychain are verified only on a Mac and a phone.
- `src/playback.ts`: the one `expo-video` player and what it plays, a channel or a title. Home's
  preview, Watch, Picture in Picture and the accessory all show or control this player; none
  opens a stream of its own. Another channel or title, Stop, removing its subscription and a failure each let go
  of the stream. `src/play-title.ts` plays movies and episodes in it, saving how far they got;
  saves go one at a time, in order, so a late one never overwrites a newer position, and Resume,
  Continue watching, Next and a copy's Play read where a title got to only once they ended. Closing
  Watch pauses what plays and saves where it got to, unless Picture in Picture or AirPlay already
  shows it; Stop ends it. A refused save shows a system alert, once until a save is kept again;
  one refused because its provider was removed meanwhile doesn't.
  A title or copy in a file AVPlayer can't open, such as Matroska, plays through a format
  session (`src/title-formats.ts`, `modules/title-formats`): native code reads the file, from the
  provider over one request at a time or from the phone, and serves it to this player as HLS on
  127.0.0.1, its picture and each sound track copied as they are and its text subtitles as
  WebVTT. Nothing of a new play reaches the provider until earlier native and format readers
  positively close. A local closure receipt
  cannot acknowledge server connection accounting.
- `src/storage.ts`: what the app keeps between launches, apart from secrets and the registry, in
  `state.json` in Documents: recent channels by subscription, the country last chosen in Live for Home, the
  version picked in each title's details by subscription and TMDB id, as the desktop keeps them,
  and beta 2's subscription for an older build to show. `src/files.ts` writes every file whole, through a file
  beside it. Removing a subscription keeps its history unless the viewer deletes it too.
- `src/telemetry/`: product statistics, on by default for new installs in builds containing the default-on correction. Earlier onboarding-correction builds default to off. One owner
  keeps the viewer's choice, a random installation id and a bounded outbox in `analytics.json`,
  and builds every event from fixed observations: the app's activity, the player's state and
  the screen on show. Deliberate beta On/Off choices survive; undecided beta identities, outbox
  and unfinished work are discarded before capture, recovery or delivery. Settings > Privacy turns sharing off or on. Neither setup nor a launch with restored providers asks.
  Only confirmed absence of both statistics files receives the new default, which is saved before capture.
  Corrupt or unreadable files keep sharing off. A valid staged Off takes priority over an older On.
  A staged On alone cannot enable sharing. **Keep sharing off** saves Off and can replace a truncated
  temporary file. It leaves inaccessible or unsupported records untouched. Events and properties are in `docs/telemetry.md`.
- `src/secrets.ts`: passwords in the Keychain. Keychain items outlive the app, so the first launch
  after installing removes what an earlier install left there, by an index of the ids it wrote;
  writes, removals and clearing run one at a time so none loses another's change to the index.

Routes are in `src/app` (Expo Router): `(tabs)` are the system's native tabs, Home, Live, Movies
and Series. Every screen of theirs has one top bar (`src/header.tsx`): the brand on the left, after
the back button on a pushed screen, and Search, Settings and Downloads on the right, less the
button of the screen it is on. The reactive Downloads item trails the system's Search and Settings
buttons. Downloads, Settings and what Settings opens (`provider`, Add
provider or a provider's Edit; `playlist`; `guides` and `guide-map`; `diagnostics`; `licences` and a
component's `licence`) are Home's screens, pushed
on the tab they were asked from (the other tabs' route files re-export them), and close as the viewer leaves that tab; Movies' and Series'
details under them stay. `search` opens over the tabs, fading in, and closes back onto the screen
it opened over; it keeps its text until the app ends, and says, above the keyboard (or atop the
results when too little room is left there), when the latest text is still being searched and which
providers' lists are still loading or failed. `connect` shows until a subscription is saved. With copies on
the phone, Connect also opens `offline`, the same Downloads outside the tabs, so copies play with
no provider saved, after a relaunch too. Connect and `provider` share `src/provider-form.tsx`. Settings lists each provider as a row with how it
stands; pressing one offers Retry, its reloads, Edit and Remove as a system sheet, and Remove asks
whether to delete its history too. A playlist's sheet offers Playlist groups and one Reload
playlist instead of the two reloads.

Settings > General > Interface language offers System default and the desktop's languages (English,
Nederlands, Français, Deutsch, Español) as a system sheet. `src/language.ts` saves the choice in
`language.json` and resolves it with core's `resolveLanguage` against the iPhone's preferred
languages (`AppleLanguages`): System default is the first the app speaks, else English. The root
layout applies it before any screen loads; a new pick shows at once, without a relaunch, in the tab
bar and every tab's top bar too (`useTabScreenOptions`). The app's own text is in `src/i18n/`, one
catalogue per feature area keyed by its English text (`onboarding.ts`, `navigation.ts`,
`settings.ts`, `failures.ts` for the provider failures `errors.ts` puts, `live.ts` for Live, Find,
Favourites, lists, the Guide, Schedules, programmes and Reminders, `status.ts` for the status line
every tab shares, `watch.ts` for Watch, its sheets and the mini player, `library.ts` for Home,
Search, Movies, Series, collections, details and Watchlist, `downloads.ts` for Downloads and the
top bar's queue status, and `pages.ts` for Settings' own pages and stack titles), and an area
compiles only with every language's text. Guide days and times, counts, sizes, speeds and lists of
providers are written in the language too. A new pick redraws the screens already open where they
stand, keeping Live's tab, country and scroll, the browse row, filters, Search query and results,
and Watch's stream, position, speed and tracks, and schedules each reminder's notification again in
its words. A playback failure already on screen, a system sheet or alert already open, and a
download failure saved with a provider's reason or a title that was gone keep the language they were
made in. Provider, channel, category, list, programme, title, genre and service names and the
provider's collection names are never translated, nor the catalogue's
English country names, which Live's saved place is kept by, nor the shared Diagnostics text, which
stays English for support. VoiceOver action names stay English identities while their labels are
translated.
iOS's own controls, such as text menus, follow the localizations the app bundle declares, which this
leaves as they were.

Downloads' header entry is one fixed 44-point slot with no text: its circle is a still ring of the
transfer's actual fraction, dotted when the size is unknown, a dim track while waiting, queued or
paused, and carries a badge when only retryable failures are left. Watch's existing button shows
the queue's actual percentage, received bytes when its size is unknown, provider wait, queue
count or failure as text. Search offers the same entry, with that text, while that status exists,
closing Search onto Downloads on its original tab and keeping the query. VoiceOver reads the full
status on all three. They read the existing downloads store (`src/download-status.tsx`);
completed copies alone leave no extra status. There is no new timer, transfer or animated
indicator.
Watch (`src/watch.tsx`) is a layer over the navigation rather than a route, because the view that
starts Picture in Picture has to stay while it plays. Its Downloads and Settings open on the tab
under it, closing Search first if Watch came back over it (`openOnTabs` in `src/header.tsx`):
Picture in Picture takes what plays where it can, else Watch is set aside paused (`setAside` in
`playback.ts`) and the accessory brings it back, a title from where it paused and a channel live
again. With no provider saved there are no tabs and no accessory, so Watch offers only Downloads,
the offline list, and only while Picture in Picture can take the copy; a copy set aside when the
last provider is removed shows in Watch again as it stood. A movie or an episode turns it to
landscape (`expo-screen-orientation`); closing it unlocks again, and iOS turns the screens under it as the
phone is held. On the simulator the screens follow its device orientation (agent-device's
`orientation`), not where Watch left them. `patches/` makes expo-video report Picture in Picture
brought back to the app, which its own view never forwarded, and hold AVKit's answer until Watch
has shown the player again, so the picture returns into Watch rather than Home.
Watch's Live Quality sheet reads accepted channel picks at opening and fences its native callback
by item, source, request and menu generation, including when the same item failed. Its playing row
is marked only while playing or paused. Watch offers Audio and Subtitles for a live channel too
(`TextButtons` in `src/watch.tsx`; the fixtures' stream 7999 declares both). Watch's Audio and Subtitles query observed native tracks and select the exact record with its
item, attempt and revision. Duplicate display labels stay distinct by native ID and optional name;
checkmarks follow actual readback. Requests share one queue with automatic policy; an acknowledgement
does not confirm a hold or remember a preference. Later selection-only snapshots can confirm it.
See the managed contract above for the remaining native gates.
`src/glass.tsx` draws the app's own controls as Liquid Glass, and solid before iOS 26 or with
Reduce Transparency on. `src/loading.tsx` shows how lists stand, from what `account.ts` and
`titles.ts` hold: still shapes where content hasn't come yet, with a soft highlight crossing them
while the screen is in front, the app active and Reduce Motion off, and a status line in glass at
the bottom of the screen naming what loads for the first time. Over usable lists, provider failures
get a compact notice with Details opening Settings and a labelled close button. `provider-notice.ts`
observes the public roster and keeps session acknowledgements by provider id, through tabs, resume
and unchanged retries. A failed source must answer successfully before its incident resets; removal
clears it too. Password-needed incidents are distinct. Empty/first-load failures keep their explanation
and recovery inline. Dismissal never changes account errors or lists. A list that loads again while
its last one shows says nothing. `libraryStatus` requires `usableContent` from the existing owners: derived Live channels and
published title collections of the screen's kind, before query or collection filters. Saved raw
provider rows do not establish that content can show. Home counts channels and movies; Search
counts channels, movies and series through the pure `useHasTitles` snapshot. This reads the
collections already made without starting collection work. Hosts such as Search must compose
progress with `libraryStatus` and resolve
`useProviderStatus` before announcements and placement, so dismissing a provider failure keeps other
status text, actions and progress.

Live channels are asked for as HLS, which AVPlayer plays and panels serve beside MPEG-TS. On the
simulator the fixture channels showed what that covers: H.264 with AAC or AC-3 plays; MPEG-2 fails
with "Cannot Decode"; HEVC in MPEG-TS segments plays its sound without a picture. The formats the
desktop converts with ffmpeg don't play yet. A route to more of them is researched on Linux, not
qualified on a device, and its delivery card is blocked ([formats](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=288196422)).

Titles are tried whatever their file type: a version that fails says so in Watch and in its
details, and the version menu marks it and offers the others. Matroska (`.mkv`) goes through a
format session; everything else goes to AVPlayer as it is, as does a `.mkv` that turns out to be
another container. A session plays an H.264 or HEVC picture with AAC-LC, HE-AAC, AC-3, E-AC-3 or
MP3 sound, with its sound tracks to choose from, starting where the title stopped. With no other
playable sound family, it also offers fixed-block FLAC, mono or stereo, 16 or 24 bits, at 44.1
or 48 kHz, with each block lasting at least two ticks of the track's clock; other FLAC variants
fail with a reason. A track that ends early, pauses or starts late is silent there. One whose
frames this can't make silent, such as FLAC, HE-AAC or E-AC-3 over 5.1, may start or end up to
0.1 s (for FLAC, one frame) inside the picture; elsewhere it stops at a gap with a message when
chosen, as FLAC also does at an invalid frame or a change in frame length. Try again goes on
with the main sound, so a FLAC-only title stops there again. A track AVPlayer doesn't play in
HLS, such as AAC Main, or one that starts more than
five seconds after where playing starts, isn't offered. It needs the file's keyframe index
(Matroska's Cues); other Matroska files fail as files Mr. Streamer can't play.

A session serves each SubRip, ASS (or SSA) and WebVTT subtitle track as a WebVTT rendition, cut
at the picture's segments, which Watch's Subtitles lists like any other. ASS keeps italics, bold
and underline and loses positions, styles and drawings. A forced track is marked FORCED in the
playlist, which AVPlayer reads as forced-only, and its lines also show in the regular track of its
language.
A line that spans segments is in each. To recover one already on screen where playing starts or
after a seek, the session reads it from its cluster using the file's index and cue length (FFmpeg
and mkvmerge list subtitle lines there by default). Recall is bounded to eight lines per pass and
8 MiB beyond each cluster; Cues tables larger than 16 MiB are not read. A line outside those bounds
can remain absent after a seek. In the core, a failed source read fails the segment request.
Retrying after the source recovers retains indexed lines within those bounds. The app ends the
session on such a failure instead, and Try again opens a new one. A listed line without a length
is read only when it is the last to begin before the segment. A file whose index leaves a line out shows it only
once playing passes where it begins. The other subtitle tracks, pictures such as PGS, DVD and DVB,
teletext, formats the session doesn't know, and text tracks compressed with zlib or bzip2 or
encrypted, which its FFmpeg can't read, aren't served, and Watch's Subtitles names them, with their
format, as ones that can't show here: the first 16, then how many more. Track numbers and encodings
come from the file's Tracks: from its first 256 KB, as opening read them, else from where its
SeekHead says, 1 MB at most. A file whose Tracks can't be read that way has its text tracks named as
ones that can't show, their encoding unknown. A line whose text is over 64 KB shows, at its time,
"This line is too large to show."; a segment whose lines of a track outgrow 4 MB, or 16 MB with
the title's other tracks, shows "These subtitles are too large to show." over the picture, which
plays on, and the segments around it show their lines, whichever was asked for first.

| Where it plays                                 | Shows                                                              | Can't show                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| A title AVPlayer opens (MP4, MOV and the rest) | What AVPlayer reads itself: MP4 text (mov_text), CEA-608 tracks    | Anything AVPlayer doesn't, unnamed                                                        |
| A Matroska title through a session             | SubRip, ASS, SSA, WebVTT as WebVTT                                 | PGS, DVD, DVB, teletext, XSUB, compressed or encrypted text, others: named in Watch       |
| A downloaded copy                              | The same as the file played from the provider, read from the phone | The same                                                                                  |
| A Live channel (HLS from the panel)            | The stream's WebVTT renditions and captions as AVPlayer reads them | DVB subtitles and teletext in its segments, which AVPlayer can't see and Watch can't name |

`modules/title-formats/reference/subtitle-fixtures.sh` makes synthetic files with a 35-second line,
forced, ASS and WebVTT tracks, and copies whose index lists none of them, whose tracks are out of
number order, with a track zlib, bzip2, header-stripping, twice or encrypted encoded, with Tracks
past the first 256 KB or none it can find, with a damaged index, with a 111 KB drawing, a 70 KB
line, a 1 MB packet, 4 MB of lines alone, before a later line or in six tracks past 16 MB, and with
one or 20 DVB tracks; `check.c` asks each subtitle segment of a title just opened, as after a seek,
for `subs.mkv` and the file with the later line also with its reads failing from each one on, and
`verify.py` checks every segment's lines against ffmpeg's own reading of the source.
`modules/title-formats/reference/flac-check.sh <out>` checks FLAC admission, gaps, bounded reads
and subtitle retries on synthetic files. `subtitle-check.sh <out>` runs the subtitle fixtures
with what each must show, and fails on any miss. Whether AVPlayer shows, seeks and switches these renditions as HLS describes, captions inside a
Matroska title's picture included, is still to be seen on the simulator and a phone.

### Online subtitles

Settings > Subtitles keeps the viewer's own SubDL API key in the Keychain, shown only as Saved or
Not set, and the text size downloaded subtitles show at (`src/app/(tabs)/(home)/settings.tsx`).
Saving or opening either asks SubDL nothing. OpenSubtitles, which needs an account login as well as
a key, stays on the desktop. For a movie or an episode, Watch's Subtitles lists the file's own
tracks and Off as before, then the subtitle downloaded for that version, Find online and, while one
shows, Adjust timing. Find online searches SubDL (`src/online-subtitles.ts`) with the TMDB id when
known. Without one, a movie uses its name and available year; an episode uses its series name,
season and episode number, without the series' year. Movie searches include the available year
with a TMDB id too. The languages are the viewer's subtitle language, title language and English;
no provider name, login or address is sent. Without a TMDB id, SubDL's answer counts only when the
title it found has that name, and that year when one was sent; SubDL broadens a search it can't
match. A result is one SRT or WebVTT file on SubDL's download host, alone or the only one in a ZIP
file, under 10 MiB; a file anywhere else isn't listed. Picking it downloads it,
keeps it for that exact version (`src/downloaded-subtitles.ts`, one file per version under
`online-subtitles/`, the 100 changed last) and shows it over the picture. A missing or refused key,
a Keychain that won't give it, a used-up allowance, no connection and an unreadable file each say
so. An answer a redirect brought from another host is refused. Searches and downloads are for the
play they were asked for: another play, Stop, a newer search, a file track or Off picked meanwhile,
or erasing the provider's history ends them, and nothing they bring is kept.

While a downloaded subtitle shows, the playback owner turns the file's own off without changing the
subtitle preference. Picking a file track or Off hides it for that version: it stays listed and no
longer shows by itself, and that pick isn't remembered as the preference either. While it is on,
the next play of the version, or of a downloaded copy of it, shows it again, offline too, with its
timing. Adjust timing moves it 0.1 or 1 second earlier or later, converts its frame rate between
23.976, 24 and 25 fps, or goes back with Reset. Watch draws the lines from the player's time,
redrawing only when they change, at Small, Medium or Large, which Dynamic Type scales. Removing a
provider with its history deletes its versions' subtitles; a reinstall clears the key with the
app's other Keychain items.

| Output             | While a downloaded subtitle is on                         |
| ------------------ | --------------------------------------------------------- |
| Watch on the phone | Drawn over the picture                                    |
| Picture in Picture | No subtitles: neither the download nor the file's own     |
| AirPlay            | No subtitles on the receiver; Watch on the phone draws it |

The sheets where a downloaded subtitle is chosen or shown again say that Picture in Picture and
AirPlay then show none. `test/online-subtitles.test.ts` covers the requests, failures, ZIP, host
and redirect checks, keeping, a refused save, timing, the file's own tracks around a download, work
a newer choice or an erasure outlives, and erasure, against a SubDL stand-in;
`test/online-subtitles-erasure.test.ts` erases through the account, `test/watch-subtitles.test.ts`
drives Watch's sheets and cues, and `test/media-settings.test.ts` the Settings rows. Drawing, timing
against the picture, VoiceOver and large text in Watch still need a native run.

`scripts/build-ffmpeg.sh ios` builds the FFmpeg libraries a session links, before
`expo prebuild`; `modules/title-formats/reference` checks its segments on Linux. On the simulator
a Matroska file with H.264 and AAC played, over the network and as a copy, from where it stopped
and after seeks; the test AVI (MPEG-4 Part 2, MP3) ran to its end without a picture.

TMDB uses the viewer's own key from Settings > TMDB, kept in the Keychain, else
`EXPO_PUBLIC_TMDB_KEY` (`EXPO_PUBLIC_TMDB_API` points at a test server). Without either key,
provider facts and previously saved TMDB answers remain available; new TMDB facts cannot be
fetched. Settings > TMDB shows the key, how TMDB stands and how many titles it has facts for, with
Try again. Settings > About always shows TMDB's logo and notice, including after key removal,
because cached TMDB facts can remain.

Settings' Diagnostics first shows what it would share: how the app and each numbered provider
stand, as kinds and counts, with no address, login, name, history, path or device identity, and
Share hands exactly that text to the system's share sheet; nothing is sent by the app itself
(`src/diagnostics.ts`). Settings' Privacy opens the privacy policy, `https://mrstreamer.app/privacy`, in the browser, and
About opens Licences: the app under GPL-3.0-only, then every component the build carries, each
with its licence, its exact source and its notices in full, read from `src/licences.json` with no
network. `scripts/licences.ts` generates that file from the release bundle's source map (the
JavaScript packages in it, and licence files of code they vendor), the native modules Expo links
and `licences/manifest.json`, which pins what isn't an npm package (FFmpeg with its configure
flags, Hermes and React Native's third-party pods) and texts packages were published without. A
package with no licence text, or a pin that no longer matches, fails it. Run it after a dependency,
patch or FFmpeg change and commit the result; `testflight.sh archive` runs it with `--check`
against the native project's `Podfile.lock` (`scripts/native-pods.ts`) and refuses a stale file,
a pod Licences doesn't describe, a manifest-pinned pod at another version than Licences shows, or
one inside the native project that React Native doesn't generate there.

## What Hermes lacks

The shared rules use some JavaScript that Hermes on iOS doesn't have or gets wrong.
`packages/mobile/polyfills.ts` installs what the runtime proof showed missing, before anything else loads:
`Intl.Locale`, `PluralRules`, `ListFormat`, `DisplayNames` and `NumberFormat` (FormatJS, with the
interface languages' data) and `Array.prototype.toSorted` and `toReversed` (core-js). Still
missing and not polyfilled: `Buffer`, so `core/guide/xmltv` can't load, and `crypto.randomUUID`
and `crypto.subtle`, which `core/guide/address`, `service` and `ondemand/files` take from
`node:crypto`. `playlist/import` hashes with `core/sha256` instead, so M3U playlists map on the
phone with the desktop's ids.

Hermes's array methods ignore `Symbol.species`, so an Array subclass's `map` returns a plain
Array. ArkType's intersection results are such a subclass. From arktype 2.2.9, its
`@ark/schema` 0.56.8 keeps the class in both `invert` and `withPrefixKey`, replacing our local
patch. Without that workaround, a union of object schemas, as the statistics events are, fails
to build on the iPhone with "undefined is not a function". The root tests run on Node, which
honours species, so only the app shows it.

## iPad and Duo

The app runs on iPad (`supportsTablet`), in any orientation and in a multitasking window, and on
an iPhone Duo's outer and inner displays. One rule picks the layout: the window's width in points
(`splitAt` in `src/ui.tsx`), never the device, screen or orientation. Under 700 points, or under
1000 at accessibility text sizes, every tab keeps the iPhone's layout. From there, Live shows its
list beside a detail column, where a channel's Schedule and a programme over it open in place of
being pushed; the column reads "Choose a channel's Schedule" until one is. A programme chosen in
the Guide grid opens there alone, with Back to Guide. Home, Movies and Series
keep their layouts at every width, and the system places the tab bar and the now playing
accessory. At accessibility text sizes, on every width, a Live row's star sits under
its programme lines.

A resize, rotation or fold keeps the list mounted, so its tab, country and scroll position stay.
A Schedule pushed on Live's stack moves into the column, on the same day and with its programme,
once it is the stack's top. As the window narrows with the list showing, the column's Schedule
goes back onto the stack, so Back returns to the list; with another screen over the list, such
as Settings or Find, the column closes instead. A programme pushed from the Guide grid crosses
the same way, alone, so Back still returns to the grid. The grid's day, window, scroll position
and last programme chosen are kept through all of it. The Schedule's own scroll position and pages
loaded with Show more start again on the other side. Watch stays the one view of the one player
and never remounts with the window, so nothing reconnects and audio, subtitle and quality
choices and downloads are kept. Watch asks for landscape for a movie or an episode only in a
window under 700 points on its short side, as on an iPhone or a Duo; iPadOS ignores the request
in a multitasking window, and a larger window shows the picture as it stands.

With a keyboard, `modules/key-commands` lists the shortcuts while ⌘ is held
(`src/key-commands.ts`): ⌘1 to ⌘4 select the tabs, ⌘F opens Search, ⌘, Settings and ⌘[ goes
back, Live's detail column first, and does nothing at a tab's root. In Watch, Space plays and
pauses and ← and → skip ten seconds while the stream loads, plays or is paused. Esc or ⌘. closes
whenever Watch shows. While its Quality, Audio or Subtitles sheet is open, the keys are the
sheet's. Elsewhere, moving between buttons with Tab and the arrows is the system's keyboard
focus, which every button has.

Focused source verification is `pnpm exec vitest run apps/ios/test/guide-screen.test.ts
apps/ios/test/key-commands.test.ts apps/ios/test/watch-picture-in-picture.test.ts`. It does not
show native behaviour. Still to check on the exact native candidate, on iPad portrait, landscape
and half-width windows and on Duo outer and inner displays folded and unfolded: the column at
700 points, a Schedule and programme crossing it both ways with Back, scroll and day kept, the
Guide grid's scroll, window, cells and programme crossing it with Back to Guide, Watch
and Picture in Picture surviving a fold with no second stream, the key commands reaching the app
and listed while ⌘ is held, also with no text field focused, keyboard focus and VoiceOver reaching
every Guide grid cell, VoiceOver moving to the column's channel, large text, and safe areas and bar
placement. Results on the managed iPad and Duo simulators go on the
[native acceptance card](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=288197148)
as they run, with the build they ran on. It already records what those tools couldn't reach: the
Duo's hinge and notification permission.

## On the simulator

On the workbench, with the Mac mini's simulator (see the `mac-mini` skill). The fixture panel is
the desktop tests' fake Xtream provider with live HLS in front, its movie and series files and a
fake TMDB under `/tmdb/3`; log in to `http://127.0.0.1:8791` as `fixture` / `fixture-pass`.
`FIXTURE_TITLES` sizes the movie and series lists. Its control port (8792) stays on the workbench
and makes the channel lists, the movie and series lists, a channel or title files fail, or holds
movie and series details back to try what a slow panel does; see `scripts/fixture-server.ts`.
For measurements, `FIXTURE_PROFILE=measure` serves lists with known 4K titles and additions dated
from `FIXTURE_ANCHOR`, and `FIXTURE_LOGOS=png` lists raster channel logos; with it,
`FIXTURE_ART_CACHEABLE=1` lets caches keep them and `FIXTURE_ART_LOGIN=1` puts the login in their
addresses, for checking what the artwork cache keeps. For Search and the watchlist, run both
panels with `FIXTURE_PROFILE=browse`: the first adds 125 movies and 125 series Search finds for
"Ocean" and two titles of one name, the second lists one of those too, so the two share it. Its
controls unlist the shared one and hold the lists; `/profile` declares the lists each panel
started with, which an unlisted title doesn't change. See `scripts/browse-profile.ts`. A second
panel, for several providers, runs beside it on other ports with `FIXTURE_SECOND=1` and its own
login, such as
`FIXTURE_SECOND=1 FIXTURE_USERNAME=second FIXTURE_PASSWORD=second-pass node scripts/fixture-server.ts 8793 8794`;
add it in Settings > Add provider at `http://127.0.0.1:8793`. Its channels have the first's ids. For favourites, the control port's `/live-lists` leaves streams
the panel listed out of its later channel lists, as a provider dropping a quality or a channel
does, and lists them again (`scripts/live-lists.ts`); Reload in Settings then reads it. Leaving
out 100000, 100001 and 100002, the one channel in three qualities, takes Belgium's Kwaliteit, the
only category it is in, away from Find countries or categories as well.

The panel combines FFmpeg-generated test media with synthetic repository clips from
`apps/desktop/test/fixtures`, silent unless `FIXTURE_SOUND=1`: a clip with sound is served as a
copy whose sound is silent in the same streams and codecs ([testing](../../docs/contributing/testing.md#sound)). Generated artifacts are kept under `.local/ios-fixture` or
`FIXTURE_OUT`. With `FIXTURE_MEDIA_CACHE`, a directory, each generated piece is also kept there
and copied from it by later sessions instead of encoded again, as CI does. `scripts/native-fixtures/media.ts` records both kinds in the provenance: the
control port's `/provenance` and `provenance.json` say where each piece came from; no provider
or broadcast media is served. Catch-up plays as HLS on channel 1000 for three days and 1006 for
two (`catch-up.ts`). Stream 7999, "TEST | Live sound and subtitles (EN/NL)", has two sound and two
subtitle renditions for Live tracks (`tracks.ts`). `/title-transfers` paces, breaks off or replaces
title files for the download queue (`transfers.ts`), and `/live-link` paces live segments for
Automatic quality runs (`live-link.ts`). `test/native-fixtures.test.ts` checks the media's
silence, tracks and provenance in the suite, and needs ffmpeg and ffprobe; catch-up answers,
`/title-transfers` and `/live-link` pacing have no test of their own.

In T3 sessions, agents open the simulator with `device_open` and launch, relaunch and drive the app, with
taps, typing, screenshots and recordings, through the AgentDevice command it returns, never through
ssh or `simctl` (see the `mac-mini` skill). The fixture, Metro and tunnel commands below can run
in T3 sessions. Build and install the native app using the Xcode build/install-only steps in that
skill, then launch it with the bound AgentDevice command. Do not run the `expo run:ios` or
`simctl launch` lines below in T3: both launch outside its managed device session. Those two
lines are for sessions without T3's device tools. A simulator run proves what that exact build did on that
simulator. Physical iPhones, iPads and Duos, background transfers iOS defers, notifications iOS
delivers and receivers are separate results: what runs goes on the [native acceptance card](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=288197148), and the [release card](https://github.com/orgs/Mr-Streamer-OSS/projects/1?pane=issue&itemId=288153777) the checks only the owner's hardware can make.

```sh
node scripts/fixture-server.ts 8791 8792
node scripts/proof-server.ts 8790
REACT_NATIVE_PACKAGER_HOSTNAME=127.0.0.1 EXPO_PUBLIC_PROOF_URL=http://127.0.0.1:8790 \
  EXPO_PUBLIC_TMDB_KEY=fixture EXPO_PUBLIC_TMDB_API=http://127.0.0.1:8791/tmdb/3 \
  ./node_modules/.bin/expo start --port 8197 --clear
onmac tunnel 8197 8791 8790
onmac run -- zsh -c 'cd apps/ios && pnpm install --frozen-lockfile && npx expo run:ios --device <udid> --no-bundler'
ssh mac-mini xcrun simctl launch <udid> app.mrstreamer.player -RCT_jsLocation 127.0.0.1:8197
```

The build has no development client, so a deep link doesn't tell it where Metro is: launch it
with `-RCT_jsLocation`, at the port Metro advertises, which its lazy chunks use too. `app.json`
turns off Expo's tsconfig `paths` support, which the app doesn't use: it followed `extends` above
`apps/ios`, outside what Metro watches, and failed the first bundle after every start with
"Failed to collapse". Metro on the workbench has served transforms of files as they were before
an edit, so start it with `--clear` before taking evidence, and check the code that runs.

To check that no login reaches a log, start the panel with canary credentials, distinctive and
with characters an address encodes, sign in with them and make streams fail (the control port's
`fail-live` and the offline channel), then scan Metro's output, the app's stdout and stderr and
the simulator's unified log (`xcrun simctl spawn <udid> log show`). UI automation through XCTest
logs the accessibility values it reads, the username field's among them, under
`com.apple.dt.xctest`; leave those entries out of the scan.

```sh
FIXTURE_USERNAME='cnry Usr7Kq' FIXTURE_PASSWORD='cnry+Pw@9&Zq' node scripts/fixture-server.ts 8791 8792
node scripts/log-scan.ts 'cnry Usr7Kq' 'cnry+Pw@9&Zq' metro.log unified.log
```

## Runtime proof

`src/proof/` runs shared rules on Hermes, and `scripts/proof-server.ts` runs the same cases in
Node and compares them. Each area in `src/proof/groups/` loads on its own, so a module that fails
on Hermes fails only its group. It is a development screen, Runtime proof, linked from Connect and
Settings, so it runs on demand rather than at launch. Each run sends one
report; receipts go to `.local/ios-proof/` at the repository's root. A release build leaves the
proof out: `src/app/proof.tsx` loads it only in development.

## Signed iPhone candidates and TestFlight

The app installs as `app.mrstreamer.player`, the desktop's `appId`, in development and release
builds alike. Its version is its own, not the desktop's: `app.json` names `0.2.0` with
`ios.buildNumber` `20`. Build 20 was archived from frozen source
`99570bc6762add379589f7d999cb075a7a4f725b`, uploaded once and delivered to the existing
Private iPhone testing internal group on 4 November 2026. Apple readback confirms `VALID`, upload
`COMPLETE`, `IN_BETA_TESTING` and group membership; the inspected archive and IPA contain device
families 1 and 2. Previous builds, testers and group settings were preserved. This delivery did
not submit 0.2.0 to App Review or release it publicly. Build 19 was archived from `a80a34e2`, uploaded once and added to the
internal TestFlight group on 3 November 2026, where App Store Connect shows it VALID and in beta
testing; it has Play on TV and the Downloads header ring. Build 18, archived from `7229b687`,
predates both and stays in that group. Build 21 of 0.1.0 (archived from `release/ios-0.1` at `93e256dd`) replaced build 17 on App Review on
6 November 2026 with manual release, where Apple readback confirmed `WAITING_FOR_REVIEW`; leave that
build and its review as they are.
Before each archive, read the current App Store Connect build and upload inventory again, confirm
the candidate number is unused or allocate the next unused number; builds 20 and 21 are now used. Record the dated
readback and allocation on the candidate's project card.
The submitted 0.1.0 candidate used `supportsTablet: false`, requesting iPhone device family 1
without a native iPad target; Apple's iPhone compatibility mode on iPad is separate. The
next-release source sets `supportsTablet: true`, requesting iPhone and iPad families 1 and 2.
Inspect `UIDeviceFamily` in the actual archive/export before delivery; configuration alone does
not prove the tablet target is present in that build.

Xtream panels are mostly plain `http://` servers at whatever address the viewer types, so
`app.json` lets the app load from any host without HTTPS. Expo's template allows local networking
only, and while that key is there iOS ignores the wider one: a panel over `http://` fails to load
on an iPhone. App Review will want a reason for this exception; internal TestFlight testing has no
review. `ITSAppUsesNonExemptEncryption` is false, because the app's only encryption is the
system's HTTPS and Keychain, so uploads skip the export compliance question.

The icon, `assets/icon.png`, is the desktop's Store tile at 1024 px, rendered with the desktop's
icons by `pnpm icons:export` in `apps/desktop`.

The build runs on the Mac mini from a committed checkout, through its fleet-managed signing
interface. Xcode resolves the existing cached team profiles with Automatic signing; the fleet's
profiles are Xcode managed and cannot be used under Manual. The device archive uses Apple Development;
the App Store export uses Apple Distribution. No provisioning-update or device-registration flags
are passed, so missing material fails rather than creating or refreshing profiles:

```sh
onmac run -- onmac-job apps/ios/scripts/testflight.sh archive
onmac run -- onmac-job apps/ios/scripts/testflight.sh export app-store
# Deliberately restricted alternative for a different candidate:
onmac run -- onmac-job apps/ios/scripts/testflight.sh export internal-only
```

Load the approved production environment privately before archiving. The CLI requires the TMDB
key and production statistics inputs, disables Expo dotenv loading and refuses fixture overrides. Keep inputs,
their hashes and all artifacts in ignored private storage. No provider login belongs in the bundle.
Run `pnpm check`, both iOS typechecks, real Metro export and affected contract tests first.

`archive` prebuilds a Release device app with embedded JavaScript/Hermes and its composed source
map, checks the licence inventory against installed pods, retains matching FFmpeg dSYMs from the
exact linked build outputs, then records committed source and file hashes. An existing archive, map or receipt is preserved. Export verifies those hashes and refuses another source
commit, including a rebase. It also rejects added or missing receipt files and added, removed or
retargeted symlinks before exporting or uploading. Symlink paths and targets are recorded in a
separate JSON receipt covered by the archive hashes.
`export` always saves locally with `method: app-store-connect` and
`destination: export`; it cannot upload. Both explicit intents preserve version/build. A local
export is not Apple processing, App Store eligibility or public release acceptance.

A separately authorized `upload app-store` or `upload internal-only` sends the source-bound archive.
There is no implicit upload intent. The app record must already exist. After an authorized upload,
read back Apple's exact build identity, processing state and audience; an old internal-only beta
cannot stand in for this candidate. Upload, tester delivery, build selection and public submission
remain separate permissions.

Before accepting a candidate, inspect the actual archive and IPA: device family, bundle/version,
minimum OS, signatures/profile/entitlements, embedded bundle and configuration hashes, Mach-O device
slices/linkage, licences/source inventory and dSYM UUID matches. Retain archive, IPA, map, symbols,
logs and source privately before cleaning only this task's Mac mirror. Legal clearance, physical
phone/accessibility, old-beta upgrades and download acceptance remain independent gates.

Apple's [SDK minimum](https://developer.apple.com/news/?id=ueeok6yw) requires iOS SDK 26 or later
for uploads from 28 April 2026. Its [15 October release notes](https://developer.apple.com/help/app-store-connect/release-notes/)
accept Xcode 27.1 / iOS 27.1 for App Store uploads. Check the actual managed toolchain before building.
Keep the pinned Expo 58 / RN 0.88 release candidate / Hermes inputs; no SDK upgrade is implied.
The observed minimum OS remains a candidate artifact fact, not the SDK version.

The provider guide foundation is `src/guide.ts`, built from what both phones share in
`packages/mobile/guide/` (`GuidePlatform` names what each does its own way) and fed by account
restore, sign-in, catalogue and erasure lifecycle calls. It resolves only the current catalogue's trusted IDs, including stream
aliases. The private Expo Guide module downloads on a utility callback queue, refuses automatic
redirects, validates gzip and XML before indexing, and publishes complete immutable SQLite
generations through one atomic manifest. Cached queries and account controls run independently of unrelated ingestion; cancellation waits for the relevant job to close its resources. Failed refreshes retain last-good data, transient read errors at restore or attach keep intact saved guide files on disk and report unavailable until a retry reads them again (while confirmed absence or corruption still prunes), quiet background cancellation permits a foreground retry, and committed publication receipts reconcile the cache across lifecycle changes. Missing native
bindings report unavailable. Removal and password replacement revoke work before awaited erasure,
including when viewing history is kept.

Settings > Guides adds up to eight external XMLTV guides by link (`src/guide-sources.ts`). Each is
its own owner of the same native store under an `xmltv-` id, so it downloads, publishes and keeps
its last good guide within the same budgets and redirect rules (the 256 MiB guide disk is shared by
every guide), and removal revokes its work before erasure. Its link, which may hold a key, is a
Keychain item; `guides.json` keeps its origin, name and a fingerprint, and a guide whose link the
Keychain lost still reads its saved guide until the link is entered again, which keeps it. Another
link is a new guide in the old one's place. `guides.json.next` is read when `guides.json` is gone or
isn't a guides file, unless a later version wrote it (`src/files.ts` `readSavedJson`). A `guides.json`
that can't be read at launch shows no guides and offers **Retry**, which shows every guide's saved
programmes again once it reads, a locked one's too. When neither file is a guides file of this
version, **Start over** asks first, then writes an empty list and erases the saved programmes and
links of the guide ids either file still names. It moves the damaged file aside as
`guides.json.damaged` until the empty one, written as `guides.json.reset`, is in place, so one that
fails or is cut short leaves the list damaged rather than empty, or gives way to a whole
`guides.json.next`. The next save clears what it left.
Until then nothing writes over it, the native store keeps the guides' saved programmes unread and
their links stay. Without either file, every external guide's saved programmes go. A new link is at
most 8,192 characters and a new guide's name 200; a longer one already saved stays. A name can't hold
"://". Map
channels maps a channel, by its key, to a guide id typed by hand, with a preview of which guide
answers; mappings go with the subscription's history. A channel reads its mapped id in every guide
first, then its own ids, its provider's guide before the external ones in order. The native store
can't list a guide's channels, so no picker is offered.

`src/guide-ui.tsx` reads the owner's immutable snapshot only while the screen is focused. Live
queries at most 40 visible channels' listings, its Guide grid at most 24 visible channels' days,
and Home at most 12 including Stage, with the existing two native read workers.
Channel/day/catalogue changes, source revision changes from the existing sign-in
owner, removal and authoritative cache loss retire presentation and late answers. Routine owner
notifications reload the current request, except the Guide grid's days already read, while
settled rows stay mounted, including across blur,
refocus and Programme/Back. Pending work aborts and subscriptions stop when the screen blurs.
Schedule refreshes replace the represented page span atomically; Show more never appends with a
prior generation's cursor. Failed/refused replacements retain known rows, mark stale generation
presentation, and keep outdated cursors disabled until a valid replacement. Ambiguous channels
retain their provider's visible/spoken label beside populated programmes and on the Guide grid's
channel names.
There is no UI polling clock, guide cache, provider request or XML parser. The owner's
foreground minute notifications update progress and Today after midnight. Stale last-good data
stays marked; cold, missing, discarded and failed reads finish with honest empty/unavailable
copy. Provider settings is the recovery entry. There is no pull-to-refresh or promised queued
retry: a pending attach suppresses refresh, and a failed attach retries at once on foreground, every
15 minutes, or through manual refresh and account sign-in. A channel whose listing can't be read is
left out of its batch and keeps the one shown before. Out of date and Guide unavailable follow the
guide that answered a day, grid row or programme (`DayPage.guide`, `programmeStatus`), or the
provider's own where none did. The Expo bridge and native UI geometry, VoiceOver, Dynamic Type, rotation and physical
phone performance still need the exact-app verification below; source tests do not establish them.

Focused source verification is `pnpm exec vitest run apps/ios/test/guide-screen.test.ts`.
For native acceptance, open Home, preview a tile, open its Schedule and a programme, then Back;
open Live > Guide, choose/clear a country, scroll the grid, move it Earlier, Later and between
days, open a programme cell and a channel's Schedule, Show more, inspect details and press Watch
live. Return through native Back to the same day and
country. Repeat with cold/missing/stale/failed guide, account recovery, a held read during
provider replacement/removal, foreground and local calendar boundaries on short, long and
skipped-midnight DST days. Check large
text, VoiceOver reading each grid cell and Live rows' Play and star actions, rotation and scrolling
during ingestion on the
exact Expo/Hermes native candidate. These native checks remain UNRUN by this source unit.

A guide is asked for with `Accept-Encoding: gzip`. URLSession unpacks an answer labelled gzip before
it delivers it, so there only the Content-Length bounds the wire. An answer under that label it can't
read (plain text, a gzip cut off or in several parts) is asked for once more, uncompressed. Initial native refusals are a
32 MiB Content-Length, 32 MiB delivered callback bytes of an unlabelled answer, 64 MiB unpacked XML
(by URLSession or from a `.gz` file), 64 KiB raw
tokens/channel/programme elements, depth 32, 250,000 input programme rows, 10,000 kept programme
channel IDs, 32 MiB per database, 256 MiB total guide disk and a 256 MiB free-space floor.
These are conservative budgets to measure on devices, not phone-safety or exact compressed-wire
limits. Every guide connection uses a private non-default SQLite VFS. Sorting, journals and VACUUM
scratch files stay under the guide root and share before-growth disk/free-space checks with
spools and manifest staging. Per-connection mmap, preallocation hints and WAL shared-memory
writes are disabled. The free-space check reserves allocation rounding and 64 KiB metadata
headroom for growth; zero-byte revocation metadata, overwrites, renames and deletion do not require that reserve. It cannot reserve space against unrelated filesystem writers. UTF-8 XML only; one bounded external XMLTV DOCTYPE is blanked before parsing, with no DTD resolution. Internal subsets and entity declarations are refused. Programme prose uses the native guide check: it refuses a password anywhere in saved text,
including ordinary-word collisions, and a playlist link's uncertain query value standing whole,
as written or decoded, while usernames within prose are allowed. The guide's redirects are checked
against the same login and uncertain values. No guide artwork,
provider URLs or request metadata is saved. `modules/guide/test/run.py` compiles the production
core against Mac, simulator and device SDKs and runs fake-only host fixtures. It excludes the Expo
wrapper, does not install an app, and cannot establish Release/Hermes registration or iOS runtime
acceptance. Full native application and hardware verification remain required before release.
