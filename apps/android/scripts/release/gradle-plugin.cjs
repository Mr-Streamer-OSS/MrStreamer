// Expo config plugin that keeps Android release signing, Play bundle split rules and
// reproducible dependency-metadata stripping intact across `expo prebuild --clean`.
const BEGIN_MARKER = "// @mrstreamer begin release-packaging";
const END_MARKER = "// @mrstreamer end release-packaging";

const SIGNING_HELPER_BLOCK = `${BEGIN_MARKER}
def mrstreamerReleaseSigningMode = (findProperty('mrstreamer.signing.mode') ?: System.getenv('MR_STREAMER_ANDROID_SIGNING_MODE') ?: '').toString().trim()
def mrstreamerStoreFile = (findProperty('mrstreamer.signing.storeFile') ?: System.getenv('MR_STREAMER_ANDROID_KEYSTORE_PATH') ?: '').toString().trim()
def mrstreamerStorePassword = (findProperty('mrstreamer.signing.storePassword') ?: System.getenv('MR_STREAMER_ANDROID_KEYSTORE_PASSWORD') ?: '').toString()
def mrstreamerKeyAlias = (findProperty('mrstreamer.signing.keyAlias') ?: System.getenv('MR_STREAMER_ANDROID_KEY_ALIAS') ?: '').toString().trim()
def mrstreamerKeyPassword = (findProperty('mrstreamer.signing.keyPassword') ?: System.getenv('MR_STREAMER_ANDROID_KEY_PASSWORD') ?: '').toString()
def mrstreamerHasSigningInput = [mrstreamerStoreFile, mrstreamerStorePassword, mrstreamerKeyAlias, mrstreamerKeyPassword].any { it != null && it.length() > 0 }
def mrstreamerEffectiveSigningMode = mrstreamerReleaseSigningMode ?: (mrstreamerHasSigningInput ? 'release' : 'debug-local')
if (!(mrstreamerEffectiveSigningMode in ['debug-local', 'unsigned', 'release'])) {
    throw new GradleException("Unsupported mrstreamer.signing.mode: \${mrstreamerEffectiveSigningMode}. Expected unsigned, release, or debug-local.")
}
if (mrstreamerEffectiveSigningMode == 'unsigned' && mrstreamerHasSigningInput) {
    throw new GradleException("Unsigned release builds refuse signing credentials; unset release signing properties and environment variables.")
}
if (mrstreamerEffectiveSigningMode == 'debug-local' && mrstreamerHasSigningInput) {
    throw new GradleException("debug-local signing mode cannot be combined with release signing inputs.")
}
if (mrstreamerEffectiveSigningMode == 'release') {
    if (!mrstreamerStoreFile || !mrstreamerStorePassword || !mrstreamerKeyAlias || !mrstreamerKeyPassword) {
        throw new GradleException("Release signing requires keystore path, store password, key alias and key password.")
    }
    def mrstreamerResolvedStore = file(mrstreamerStoreFile).canonicalFile
    def mrstreamerDebugStore = file('debug.keystore').canonicalFile
    if (!mrstreamerResolvedStore.isFile()) {
        throw new GradleException("Release keystore file does not exist.")
    }
    if (mrstreamerResolvedStore == mrstreamerDebugStore || mrstreamerKeyAlias.equalsIgnoreCase('androiddebugkey')) {
        throw new GradleException("Release signing refuses the committed debug keystore or androiddebugkey alias.")
    }
}
def mrstreamerVersionCodeOverride = (findProperty('mrstreamer.versionCode') ?: '').toString().trim()
if (mrstreamerVersionCodeOverride && !(mrstreamerVersionCodeOverride ==~ /^[1-9][0-9]*$/)) {
    throw new GradleException("mrstreamer.versionCode must be a positive integer.")
}
def mrstreamerVersionNameOverride = (findProperty('mrstreamer.versionName') ?: '').toString().trim()
${END_MARKER}`;

const SIGNING_CONFIG_SNIPPET = `        if (mrstreamerEffectiveSigningMode == 'release') {
            release {
                storeFile file(mrstreamerStoreFile)
                storePassword mrstreamerStorePassword
                keyAlias mrstreamerKeyAlias
                keyPassword mrstreamerKeyPassword
                enableV1Signing false
                enableV2Signing true
                enableV3Signing true
            }
        }`;

const BUNDLE_AND_DEPS_BLOCK = `    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }
    bundle {
        abi {
            enableSplit = true
        }
        density {
            enableSplit = true
        }
        language {
            // In-app interface language switching requires all app resources to stay in the install.
            enableSplit = false
        }
    }`;

function applyReleasePackagingGradle(contents) {
  let next = contents;

  if (!next.includes(BEGIN_MARKER)) {
    const target = "\nandroid {\n";

    if (!next.includes(target)) {
      throw new Error("Could not find android { block in android/app/build.gradle");
    }

    next = next.replace(target, `\n${SIGNING_HELPER_BLOCK}\n\nandroid {\n`);
  }

  next = next.replace(
    /        versionCode (\d+)\n/,
    "        versionCode mrstreamerVersionCodeOverride ? mrstreamerVersionCodeOverride.toInteger() : $1\n",
  );
  next = next.replace(
    /        versionName "([^"]+)"\n/,
    '        versionName mrstreamerVersionNameOverride ?: "$1"\n',
  );

  if (!next.includes("enableV3Signing true")) {
    const debugSigningTarget = `        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }`;

    if (!next.includes(debugSigningTarget)) {
      throw new Error("Could not find debug signingConfig in android/app/build.gradle");
    }

    next = next.replace(debugSigningTarget, `${debugSigningTarget}\n${SIGNING_CONFIG_SNIPPET}`);
  }

  // Anchor strictly inside `buildTypes { ... release {` so `buildTypes.debug` stays untouched.
  const releaseBlockPattern =
    /(    buildTypes \{\n[\s\S]*?\n        release \{\n(?:[ \t]*\/\/[^\n]*\n)*)(            signingConfig signingConfigs\.debug\n)/;

  const releaseSigningReplacement =
    "            signingConfig mrstreamerEffectiveSigningMode == 'release' ? signingConfigs.release : (mrstreamerEffectiveSigningMode == 'unsigned' ? null : signingConfigs.debug)\n";

  if (releaseBlockPattern.test(next)) {
    next = next.replace(releaseBlockPattern, `$1${releaseSigningReplacement}`);
  }

  if (!next.includes("dependenciesInfo {")) {
    const packagingTarget = "    packagingOptions {";

    if (!next.includes(packagingTarget)) {
      throw new Error("Could not find packagingOptions block in android/app/build.gradle");
    }

    next = next.replace(packagingTarget, `${BUNDLE_AND_DEPS_BLOCK}\n${packagingTarget}`);
  }

  return next;
}

module.exports = (config) => {
  // Load lazily so Vitest in the root workspace can test `applyReleasePackagingGradle`
  // without installing `apps/android/node_modules`.
  const { withAppBuildGradle } = require("expo/config-plugins");

  return withAppBuildGradle(config, (mod) => {
    mod.modResults.contents = applyReleasePackagingGradle(mod.modResults.contents);

    return mod;
  });
};

module.exports.applyReleasePackagingGradle = applyReleasePackagingGradle;
