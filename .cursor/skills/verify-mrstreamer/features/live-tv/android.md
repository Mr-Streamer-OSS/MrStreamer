# Android Explore app

Android Connect > Explore app admits an ephemeral browse session through the real destinations.
`apps/android/src/preview/` supplies fictional local presentation facts without creating a source
or provider. Home, Live, Guide schedules/programmes, Movies, Series and Search use those facts;
content actions use a common provider-required boundary, which opens one Add provider sheet titled
for the action (`apps/android/src/preview/controls.tsx`). A Preview mode strip heads every
destination scene, beside the rail on tablets; its Add provider opens the real form directly and
its close button is Exit preview, as is Back at Live's root. The sheet and form open over the
mounted browse tree, so Keep exploring, Cancel and Back retain its context. Normal connection removes examples, and Exit preview
or process restart restores the source gate without clearing personal data. Source contracts and
rendered library/reminder actions are covered by `apps/android/test/preview.test.ts` and
`apps/android/test/preview-screens.test.ts`. Installed phone/tablet navigation, Back, TalkBack,
large text, provider transition and native effect absence remain separate Android acceptance.

## Saved channels at a launch

A launch shows the channels each subscription and playlist listed last, with **Loading channels
from …** under them until the provider's list is in, or **Couldn't load channels from …** and
**Retry** when it doesn't come. They play, star and open their schedule as the provider's do, and
the Guide opens on them. `apps/android/test/saved-channels.test.ts` covers this through the real
sources and file module: a slow, absent or changed provider, two subscriptions, adults' channels,
removal and a new login, a damaged file, a full disk and an app killed during a save. On the
emulator, the file is `cache/channels/` in the app's data; start once online and let it save, then
start again with the provider stopped.

## The Guide grid as it scrolls

Live's Guide tab and the pushed Guide read a day, two pages at most, for the rows in view alone, 24
at most (`useGridRow` in `apps/android/src/guide/grid.tsx`). A row scrolled out of view keeps its
day while that is complete and among the last 1,536 programmes seen out of view, about 32 channels
of 48, so scrolling back shows it at once with no read, also after the list unmounted it. Past
that, on every scroll as well as every read, the row seen longest ago goes first, and a row in view
never goes. The rows in view renew their detail tokens and page cursors in the guide owner (`renew`
in `packages/mobile/guide/guide.ts`), so of the 8,192 it holds it evicts those of rows no longer
kept first.

An empty row, a failed one and one with its second page refused go as they leave the view and are
read again once back in it. So does a complete one after another day, a new login, channel list,
guide or mapping, the background, an eviction of its detail tokens or the end of its guide. The
rows in view stay shown while they are read again for these, except after another day or a new
login, which takes the channels away first. The rows of a list that empties, as in a country with no
channels, count as out of view, though the list says nothing of it. The grid keeps nothing once
closed.

`apps/android/test/guide-grid-scroll.test.ts` covers this with the real grid and guide owner over a
stand-in native guide and list. Native scrolling needs the emulator: in Guide, scroll a few screens
down and back, and the rows show their programmes without **Loading guide…**.

## A saved playlist at a launch and Retry

A launch and **Retry** ask a saved playlist link for its list once, and check the link by that
answer's first line. One that isn't a playlist asks for the login again and drops the addresses its
channels played from, as a refused link does; a busy or silent provider keeps them. Nothing of a list
shows until all of it is in. Connecting a new link asks twice: a check before the link is saved, then
the list. `apps/android/test/playlist-restore.test.ts` covers this through the real sources against a
host that answers 429 to a second request, and the time limits: 15 seconds for the first line, 90 for
all of it. On the emulator, count the requests for the link at the provider.

## A guide's download at a launch

Opening the Guide starts each provider's download while its channels still load. That one download
goes on as the saved channels, the provider's list and a reload of it come in. Another login or
removing the provider ends it. So does leaving the app, and it begins again on return, and so do 3
minutes, which count as a failure. A guide that failed, or that the provider said it has none of, is
asked for again at once when the viewer presses **Retry**, **Reload channels** or the Guide's **Try
again**, signs in again, or comes back to the app after the channels failed too. Asked during a
download, that one goes on, and another begins only if it fails. By itself a failed guide waits 15
minutes. A login the phone couldn't read, or a guide it couldn't open, is tried again as the
channels change. `apps/android/test/guide-part.test.ts` covers this for a subscription and a
playlist through the real sources, and counts the downloads begun and cancelled.

## A programme's Play from start and Catch-up

A programme's details offer **Watch live** at once, and **Play from start** or **Catch-up** when the
channel's archive holds it. The days each channel keeps come with the provider's list the app loaded,
so opening one asks the provider for nothing, and neither does a programme still to come. Saved
channels don't say how many days, so until the provider's list is in, or when it doesn't come, the
details look the archive up themselves, with **Couldn't check playback** and **Try again** when that
fails or finds no single channel of that id. `apps/android/test/play-entry-archive.test.ts` covers
this for a subscription and a playlist through the real sources, and counts the requests.

## While something plays

The native player tells its position every second. Only the seek bar on Watch shows it, so nothing
else renders for it: not Watch, the mini player, a saved copy's screen or Home, whose Stage may be
previewing. The Stage's programme bar moves by a clock of its own, every 30 seconds.
`usePlayback` (`apps/android/src/player/playback.ts`) gives a screen what plays without that
position, and Watch's 10 s jumps read the position at the press.
`apps/android/test/playback-tick.test.ts` counts renders over a minute of playing on the real player
model, and covers dragging the seek bar and what still shows at once. On the emulator, play a movie,
let the controls hide and wait past a minute, then tap and press **Forward 10 seconds**: it goes on
from the time the seek bar shows.

## Find countries or categories

**Find countries or categories**, in Live's shortcuts, opens with its field focused and lists every
country, then every category, by name, mounting only the rows near the screen. A country goes back
to Live showing it; a category opens its channels, and Back returns to the same text and results.
The first tap opens a result while the keyboard is up. Providers still loading or failed are named
under the results, also when there are none, and "No country or category is called …" shows only
for typed text. `apps/android/test/live-find.test.ts` covers this with a stand-in list that draws
its first rows only; scrolling and the keyboard need the emulator.
