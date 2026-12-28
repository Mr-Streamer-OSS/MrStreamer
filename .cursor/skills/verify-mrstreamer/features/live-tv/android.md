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

## A programme's Play from start and Catch-up

A programme's details offer **Watch live** at once, and **Play from start** or **Catch-up** when the
channel's archive holds it. The days each channel keeps come with the provider's list the app loaded,
so opening one asks the provider for nothing, and neither does a programme still to come. Saved
channels don't say how many days, so until the provider's list is in, or when it doesn't come, the
details look the archive up themselves, with **Couldn't check playback** and **Try again** when that
fails or finds no single channel of that id. `apps/android/test/play-entry-archive.test.ts` covers
this for a subscription and a playlist through the real sources, and counts the requests.
