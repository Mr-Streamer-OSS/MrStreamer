# Android packaging, signing and distribution

This document describes how Mr. Streamer builds source-bound Android Play App Bundles (`.aab`),
directly installable APKs (`.apk`) and bundle-generated split APKs (`.apks`), how signing lineage
keeps Play and direct APK updates compatible, what automated verification checks on shipped bytes,
and which device and owner gates remain separate before any public distribution.

Android 0.1.0 is source on `main` only. Nothing in this packaging workflow uploads to Google Play,
publishes a public APK, or mutates store accounts.

## Package identity and toolchain

| Property            | Value                                                                         | Source of truth                                      |
| ------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------- |
| Package ID          | `app.mrstreamer.player`                                                       | `apps/android/app.json`, `android/app/build.gradle`  |
| Version             | `versionName` / `versionCode` (currently `0.1.0` / `1`)                       | `apps/android/app.json`, `android/app/build.gradle`  |
| SDK bounds          | `minSdkVersion` 26 (Android 8), `targetSdkVersion` 36, `compileSdkVersion` 37 | `apps/android/app.json`, `android/gradle.properties` |
| Native ABIs         | `arm64-v8a`, `x86_64`                                                         | `apps/android/android/gradle.properties`             |
| Engine / R8         | Hermes, New Architecture, R8 minify enabled                                   | `apps/android/android/gradle.properties`             |
| Native library mode | Uncompressed (`expo.useLegacyPackaging=false`) for 16 KB page alignment       | `apps/android/android/gradle.properties`             |
| Play splits         | ABI and density splits on; language splits off (preserves EN/NL switching)    | `apps/android/android/app/build.gradle`              |
| Dependency metadata | `dependenciesInfo` disabled for APK and AAB                                   | `apps/android/android/app/build.gradle`              |
| Backup / transfer   | `allowBackup=false`, `fullBackupContent=false`, `data_extraction_rules.xml`   | `apps/android/plugins/no-backup.cjs`                 |

`apps/android/scripts/release/gradle-plugin.cjs` is registered in `apps/android/app.json`, so
regenerating `apps/android/android/` with `expo prebuild --platform android --clean --no-install`
retains the release signing guards, `dependenciesInfo` stripping and Play bundle split settings.

## Signing lineage: Play App Signing vs direct APK

Android `PackageManager` allows an in-place update (preserving sealed Keystore logins, settings,
viewing progress, downloads and reminders) **only** when the installed APK's signing certificate
matches the previously installed APK's certificate (or, on Android 9 / API 28+, carries a verified
APK Signature Scheme v3 key-rotation lineage from it; because `minSdkVersion` is 26, Android
8.0–8.1 / API 26–27 ignores v3 and still requires the original v2 certificate for in-place
updates). A mismatch fails with `INSTALL_FAILED_UPDATE_INCOMPATIBLE` and forces uninstall + data
loss.

Do **not** confuse the **Play Upload Key** with the **App Signing Key**:

- **App Signing Key:** signs the APKs installed on devices. For compatible Play and direct APK
  updates, Play-delivered splits and direct APKs must share this one App Signing Key lineage.
- **Play Upload Key:** signs only the `.aab` uploaded to Google Play Console. Google Play verifies
  the upload signature, strips it, and re-signs the delivered split APKs with the App Signing Key.
  Keeping the upload key separate lets the owner reset a compromised upload key in Play Console
  without breaking installed users' update lineage.

### Planned single-lineage setup (Owner Gate before first distribution)

Before the first public Google Play or direct APK release, the maintainer must complete this
one-time key custody setup offline (never on CI runners or agent machines):

1. Generate the **App Signing Key** offline (PKCS12, RSA 3072/4096 or ECDSA, strong passphrase,
   offline redundant backup). Record its SHA-256 certificate fingerprint.
2. When enrolling `app.mrstreamer.player` in Google Play App Signing, choose **Export and upload a
   key from Java keystore** (using Google Play's PEPK tool) to register that App Signing Key as the
   Play App Signing key. Do **not** let Play generate a separate unexportable App Signing Key if
   direct APKs will also be distributed, because Play does not export Play-generated private keys.
3. Generate a separate **Play Upload Key** and register its public certificate in Play Console as
   the upload key for `.aab` submissions.
4. Sign direct APKs with the **App Signing Key** (v2 + v3 enabled; v1 disabled on `minSdkVersion`
   26+) and sign Play `.aab` submissions with the **Play Upload Key**.
5. Before opening public distribution, download an APK delivered by Google Play's internal testing
   track and verify with `apksigner verify --print-certs` that its SHA-256 signing certificate
   fingerprint matches the direct APK's App Signing Key fingerprint verbatim.

### Gradle signing modes and private input recipe

`apps/android/android/app/build.gradle` reads `mrstreamer.signing.mode` (or
`MR_STREAMER_ANDROID_SIGNING_MODE`):

- `unsigned`: sets `signingConfig null` and refuses any signing environment variables. Produces
  unsigned `.aab` and `.apk` inspection/build inputs without signing material. Because signing an
  unsigned file afterward changes its bytes and hashes, signed owner release candidates should be
  produced directly with `--mode release` so `receipt.json` and `SHA256SUMS.txt` match the final
  signed artifacts.
- `release`: requires the App Signing Key via Gradle properties or environment variables:
  - `MR_STREAMER_ANDROID_KEYSTORE_PATH` (`-Pmrstreamer.signing.storeFile`)
  - `MR_STREAMER_ANDROID_KEYSTORE_PASSWORD` (`-Pmrstreamer.signing.storePassword`)
  - `MR_STREAMER_ANDROID_KEY_ALIAS` (`-Pmrstreamer.signing.keyAlias`)
  - `MR_STREAMER_ANDROID_KEY_PASSWORD` (`-Pmrstreamer.signing.keyPassword`)

  To sign the Play `.aab` with a separate **Play Upload Key** while signing the direct `.apk` and
  local verification splits with the **App Signing Key**, also set all four
  `MR_STREAMER_ANDROID_UPLOAD_KEYSTORE_PATH`, `MR_STREAMER_ANDROID_UPLOAD_KEYSTORE_PASSWORD`,
  `MR_STREAMER_ANDROID_UPLOAD_KEY_ALIAS` and `MR_STREAMER_ANDROID_UPLOAD_KEY_PASSWORD` environment
  variables (partial upload variables fail closed; when all four are omitted, `--mode release` signs
  both outputs with the single `MR_STREAMER_ANDROID_KEYSTORE_*` key).

  Gradle fails closed if any input is missing, if the keystore file does not exist, or if the path
  or alias resolves to `apps/android/android/app/debug.keystore` or `androiddebugkey`. Direct APKs
  use v2 and v3 signing (`enableV1Signing false`, `enableV2Signing true`, `enableV3Signing true`).
  Passwords and keystore paths are never written to receipts or logs.

- `debug-local`: default only when neither a signing mode nor any release signing input is supplied,
  preserving local emulator builds (`fleet-android gradle assembleRelease`). Rejected by all release
  packaging commands.

## Reproducible packaging and verification commands

Run from the repository root after installing both frozen lockfiles (`pnpm install --frozen-lockfile`
and `pnpm --dir apps/android install --frozen-lockfile`):

```sh
# 1. Secretless static preflight (no Android SDK required; runs in CI)
node apps/android/scripts/release/package.ts preflight

# 2. Unsigned production-ready AAB, direct APK, bundle splits and receipt (requires JDK 17 + Android SDK)
node apps/android/scripts/release/package.ts build --mode unsigned --out .local/android-unsigned

# 3. Ephemeral test-only signed AAB, direct APK, bundle splits and receipt (disposable key, never distributable)
node apps/android/scripts/release/package.ts build --mode ephemeral-test --out .local/android-ephemeral

# 4. Re-verify a built candidate directory offline without rebuilding
node apps/android/scripts/release/package.ts verify --dir .local/android-ephemeral

# 5. Check signing lineage and upgrade compatibility between two candidates
node apps/android/scripts/release/package.ts check-compatibility \
  --previous .local/android-v1/receipt.json \
  --next .local/android-v2/receipt.json
```

Owner release signing uses `--mode release` with the four private App Signing Key environment
variables (and optionally the four `MR_STREAMER_ANDROID_UPLOAD_*` variables for a separate Play
Upload Key) loaded from owner-managed custody (never committed, never printed). Production release
builds refuse `--allow-dirty`, require a clean committed working tree (`git status --porcelain`
empty), and refuse `--version-code` or `--version-name` overrides so the built manifest matches
`apps/android/app.json` and `apps/android/android/app/build.gradle` verbatim.

Ephemeral test-only runs generate a disposable 30-day PKCS12 keypair with subject
`CN=Mr Streamer Ephemeral Test (…), OU=Non-Production Verification, O=Mr Streamer Test Only, C=XX`,
delete it on completion (unless `--save-ephemeral-keystore <path>` is paired with
`--ephemeral-keystore-pass-env <VAR>` for a local upgrade pair), and
stamp `"signingClass": "ephemeral-test"`, `"testOnly": true`, `"distributionReady": false` in
`receipt.json`. Build and verification reject a release signed with a disposable Mr. Streamer
certificate, including the upload key and split APKs. Verification checks the certificates on
the files even if the receipt labels them as production. An upgrade can pass the compatibility
check while distribution remains pending. Both receipts must confirm distribution readiness
before the pair is eligible, and any outstanding device or owner step rules that out.

## What `receipt.json` and verification prove

`build` writes `receipt.json` and `SHA256SUMS.txt` only after every audit passes; `verify`
re-checks `SHA256SUMS.txt` coverage, artifact hashes, signatures, certificate fingerprints, merged
manifest identity, 4 KB/16 KB alignment and shipped-bytes hygiene against `receipt.json`:

- **Source & toolchain binding:** full 40-character Git commit SHA, tree SHA, clean/dirty state,
  Node, pnpm, Java, Gradle, AGP, NDK, Kotlin, Android build-tools, SDK versions, Expo, React Native,
  Hermes/NewArch/R8 flags and configured ABIs.
- **Artifact & split identities:** byte sizes and SHA-256 checksums for `.aab`, direct `.apk`,
  AGP/bundletool `.apks` split archive, `SHA256SUMS.txt`, and every individual split APK inside
  `splits/*.apk` (master, ABI and density splits).
- **4 KB and 16 KB page alignment (`apps/android/scripts/release/elf-alignment.ts`):** parses every
  `.so` ELF header (`PT_LOAD` `p_align`, `p_offset`, `p_vaddr`) and exact ZIP local-header data
  offset across the direct APK, the AAB, and every bundle-generated split APK, plus `zipalign -c -P
16 -v 4` on every APK and split. Any 64-bit native library that fails 16 KB ELF alignment or is
  compressed or misaligned inside an APK/split fails the build.
- **Merged manifest audit (`apps/android/scripts/release/inspect.ts`):** checks `aapt2` badging and
  `AndroidManifest.xml` tree for `app.mrstreamer.player`, `debuggable=false`, `allowBackup=false`,
  `fullBackupContent=false`, `dataExtractionRules`, `extractNativeLibs!=true`,
  `expo.modules.updates.ENABLED=false`, required permissions (`INTERNET`, `FOREGROUND_SERVICE`,
  `FOREGROUND_SERVICE_MEDIA_PLAYBACK`, `FOREGROUND_SERVICE_DATA_SYNC`, `POST_NOTIFICATIONS`,
  `SCHEDULE_EXACT_ALARM`, `RECEIVE_BOOT_COMPLETED`), required reminder/media/transfer components, and
  strict absence of forbidden permissions (`USE_EXACT_ALARM`, `SYSTEM_ALERT_WINDOW`,
  `READ_EXTERNAL_STORAGE`, `WRITE_EXTERNAL_STORAGE`, `VIBRATE`).
- **Production config & shipped-bytes hygiene:** enforces `EXPO_NO_DOTENV=1`, refuses fixture env
  overrides (`EXPO_PUBLIC_TMDB_API`, `EXPO_PUBLIC_PROOF_URL`,
  `EXPO_PUBLIC_MR_STREAMER_ANALYTICS_LOCAL_ENDPOINT`), hashes configured public PostHog analytics
  inputs without storing raw values, verifies embedded `assets/index.android.bundle` and
  `res/xml/data_extraction_rules.xml`, verifies `BUNDLE-METADATA/com.android.tools.build.libraries/dependencies.pb`
  is absent, refuses bundled keystores/dotenv/fixtures/secrets/loopback endpoints, and verifies the
  committed `apps/android/licenses/` inventory (`246` components, `178` native, `GPL-3.0-only` self
  notice, zero proprietary Google Play Services Cast/Firebase/ad SDKs) and canonical privacy policy
  link (`https://mrstreamer.app/privacy`).

## Data safety, privacy and store disclosures

The packaging audit holds shipped bytes to the privacy and licensing guarantees in
[docs/privacy.md](../../../docs/privacy.md) and [apps/android/licenses/README.md](../licenses/README.md):

- **No Mr. Streamer account, ads or third-party ad/crash SDKs:** `releaseRuntimeClasspath.txt` is
  checked for absence of proprietary Google Cast SDK (`play-services-cast`), Firebase, Crashlytics
  and ad SDKs.
- **Local-only sensitive data:** provider logins and custom guide links are sealed with Android
  Keystore AES-GCM under `noBackupFilesDir/credentials` and `noBackupFilesDir/guide-links`, and
  excluded from cloud backup and device transfer.
- **Optional statistics:** only active in release builds compiled with
  `EXPO_PUBLIC_MR_STREAMER_ANALYTICS_RELEASE_BUILD=1`, an approved PostHog host
  (`https://eu.i.posthog.com` or `https://us.i.posthog.com`) and a public write-only `phc_*` token;
  unsigned/CI builds without those inputs compile capture off.
- **Exact alarms:** the manifest declares user-granted `SCHEDULE_EXACT_ALARM` and never declares
  `USE_EXACT_ALARM` (see [apps/android/docs/reminders.md](./reminders.md)).
- **GPL-3.0-only & third-party notices:** Settings > Licences renders `apps/android/licenses/manifest.json`
  and links the repository source; `python3 apps/android/scripts/test_licenses.py` verifies
  fail-closed regeneration.

## Installed update and safe removal procedure (Device Gate)

Offline packaging and `check-compatibility` verify signing lineage, manifest rules and alignment on
exact bytes, but **do not** replace installed Android `PackageManager` execution. Before releasing
to users, run this exact sequence on an isolated emulator (`Pixel_9_API_37` or 16 KB page-size
emulator) and a physical Android device (never a daily-driver profile):

1. **Install candidate v1:** install the exact built direct APK (`adb install <v1>.apk`) or Play
   split set (`bundletool install-apks --apks=<v1>.apks`) on a clean device with no existing
   `app.mrstreamer.player` install.
2. **Seed user state:** connect a synthetic/test provider, switch interface language in Settings,
   set the statistics toggle, record viewing progress, star a favourite, complete an offline
   download, and schedule a programme reminder. Confirm Settings > Licences opens and shows the
   bundled component inventory.
3. **Update in place to candidate v2:** install candidate `v2` (`versionCode` > `v1`) with
   `adb install -r <v2>.apk` (and, for cross-channel validation, update a Play split install using
   the direct APK signed with the aligned App Signing Key, and vice versa).
4. **Verify state preservation:** relaunch without clearing data and confirm:
   - saved provider logins unlock from Android Keystore without re-entering credentials,
   - interface language and statistics choices remain unchanged,
   - viewing progress, favourites and completed offline downloads remain playable,
   - saved programme reminders survive `MY_PACKAGE_REPLACED` recovery.
5. **Verify safe removal:** uninstall with `adb uninstall app.mrstreamer.player`, reinstall `v2`
   cleanly, and confirm the app starts on Connect with zero leftover providers, credentials,
   downloads or reminders.
6. **Verify 16 KB runtime support:** repeat launch and playback checks on a 16 KB page-size Android
   15+/16+ image or device (`adb shell getconf PAGE_SIZE` prints `16384`).

## CI workflow and explicit limits

`.github/workflows/android-packaging.yml` runs strictly read-only (`contents: read`) with zero
secrets and zero publication steps:

- On Android pull requests, `preflight` runs `package.ts preflight` and `test_licenses.py`
  (Android TypeScript checking and the Android Vitest suite run in `.github/workflows/checks.yml`).
- On manual `workflow_dispatch`, `candidate` builds and audits a non-publishing `unsigned` or
  `ephemeral-test` AAB, direct APK and bundle split archive and uploads the receipt and artifacts
  for 14 days.

### Remaining gates outside source packaging

- **Owner gates:** offline production App Signing Key generation and backup, Google Play App Signing
  PEPK key import, separate Play Upload Key creation, Play Console Data safety and
  `SCHEDULE_EXACT_ALARM` declarations, Play-delivered vs direct APK fingerprint verification, and
  explicit release approval.
- **Device gates:** isolated emulator and physical-device fresh install, in-place upgrade state
  preservation (logins, settings, progress, downloads, reminders), cross-channel Play <-> direct APK
  update test, clean uninstall verification, and runtime 16 KB page-size execution.
