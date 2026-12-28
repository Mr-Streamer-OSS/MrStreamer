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

## Find countries or categories

**Find countries or categories**, in Live's shortcuts, opens with its field focused and lists every
country, then every category, by name, mounting only the rows near the screen. A country goes back
to Live showing it; a category opens its channels, and Back returns to the same text and results.
The first tap opens a result while the keyboard is up. Providers still loading or failed are named
under the results, also when there are none, and "No country or category is called …" shows only
for typed text. `apps/android/test/live-find.test.ts` covers this with a stand-in list that draws
its first rows only; scrolling and the keyboard need the emulator.
