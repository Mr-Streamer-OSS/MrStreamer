#!/usr/bin/env node
// Source-bound Android Play AAB and direct APK packaging, auditing, receipt and compatibility CLI.
// Never uploads to Play, never publishes releases, never touches real signing keys or devices,
// and never prints keystore passwords or private key material.
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ANDROID_PACKAGE_ID,
  AndroidReleaseReceipt,
  evaluateUpdateCompatibility,
  hasDisposableSigner,
  type GateItem,
  type SigningClass,
} from "./compatibility.ts";
import { auditArchiveAlignment } from "./elf-alignment.ts";
import {
  auditDirectApk,
  auditLicenceInventory,
  auditShippedBytes,
  findAndroidSdkTools,
  inspectAabSignature,
  inspectApksBundleSplits,
  sha256File,
  type AndroidSdkTools,
} from "./inspect.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = resolve(SCRIPT_DIR, "../..");
const REPO_ROOT = resolve(APP_DIR, "../..");

const FORBIDDEN_FIXTURE_ENV_VARS = [
  "EXPO_PUBLIC_TMDB_API",
  "EXPO_PUBLIC_PROOF_URL",
  "EXPO_PUBLIC_MR_STREAMER_ANALYTICS_LOCAL_ENDPOINT",
] as const;

const APPROVED_ANALYTICS_HOSTS = new Set(["https://eu.i.posthog.com", "https://us.i.posthog.com"]);
const POSTHOG_PROJECT_TOKEN_PATTERN = /^phc_[A-Za-z0-9_-]+$/;

export interface PreflightReport {
  readonly passed: boolean;
  readonly packageId: string;
  readonly versionName: string;
  readonly versionCode: number;
  readonly configuredAbis: readonly string[];
  readonly checks: readonly {
    readonly id: string;
    readonly passed: boolean;
    readonly detail: string;
  }[];
  readonly failures: readonly string[];
}

function readGradleProperty(propsText: string, key: string): string {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^${escaped}=(.*)$`, "m").exec(propsText);

  return match?.[1]?.trim() ?? "";
}

/** Secretless static preflight that runs in CI and locally without requiring the Android SDK. */
export function runPreflight(appDir = APP_DIR, repoRoot = REPO_ROOT): PreflightReport {
  const checks: { readonly id: string; readonly passed: boolean; readonly detail: string }[] = [];
  const failures: string[] = [];

  const record = (id: string, passed: boolean, detail: string) => {
    checks.push({ id, passed, detail });

    if (!passed) failures.push(`${id}: ${detail}`);
  };

  const appJson = JSON.parse(readFileSync(join(appDir, "app.json"), "utf8")) as {
    readonly expo: {
      readonly version: string;
      readonly android: {
        readonly package: string;
        readonly versionCode: number;
        readonly allowBackup: boolean;
      };
      readonly plugins: readonly (string | readonly [string, ...(readonly never[])])[];
    };
  };

  const buildGradle = readFileSync(join(appDir, "android/app/build.gradle"), "utf8");
  const gradleProps = readFileSync(join(appDir, "android/gradle.properties"), "utf8");

  const manifestXml = readFileSync(
    join(appDir, "android/app/src/main/AndroidManifest.xml"),
    "utf8",
  );

  const dataExtractionXmlPath = join(
    appDir,
    "android/app/src/main/res/xml/data_extraction_rules.xml",
  );

  const packageId = appJson.expo.android.package;
  const versionName = appJson.expo.version;
  const versionCode = appJson.expo.android.versionCode;

  const configuredAbis = readGradleProperty(gradleProps, "reactNativeArchitectures")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  record(
    "package-identity-alignment",
    packageId === ANDROID_PACKAGE_ID &&
      buildGradle.includes(`applicationId '${ANDROID_PACKAGE_ID}'`) &&
      buildGradle.includes(`namespace '${ANDROID_PACKAGE_ID}'`),
    `app.json (${packageId}) and android/app/build.gradle must agree on ${ANDROID_PACKAGE_ID}.`,
  );

  const escapedVersionName = versionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const gradleVersionCodeOk = new RegExp(
    `^\\s*versionCode\\s+(?:mrstreamerVersionCodeOverride\\s*\\?\\s*mrstreamerVersionCodeOverride\\.toInteger\\(\\)\\s*:\\s*)?${versionCode}\\s*$`,
    "m",
  ).test(buildGradle);

  const gradleVersionNameOk = new RegExp(
    `^\\s*versionName\\s+(?:mrstreamerVersionNameOverride\\s*\\?:\\s*)?"${escapedVersionName}"\\s*$`,
    "m",
  ).test(buildGradle);

  record(
    "version-alignment",
    gradleVersionCodeOk && gradleVersionNameOk,
    `app.json (${versionName} / ${versionCode}) must match android/app/build.gradle defaultConfig.`,
  );

  record(
    "gradle-release-signing-guard",
    buildGradle.includes("// @mrstreamer begin release-packaging") &&
      buildGradle.includes("mrstreamerEffectiveSigningMode == 'release'") &&
      buildGradle.includes("androiddebugkey") &&
      buildGradle.includes("enableV2Signing true") &&
      buildGradle.includes("enableV3Signing true"),
    "android/app/build.gradle must enforce fail-closed release signing, v2+v3 schemes and debug-key rejection.",
  );

  record(
    "prebuild-plugin-registered",
    appJson.expo.plugins.some((entry) => entry === "./scripts/release/gradle-plugin.cjs"),
    "app.json must register ./scripts/release/gradle-plugin.cjs so expo prebuild retains release config.",
  );

  record(
    "dependencies-info-disabled",
    buildGradle.includes("dependenciesInfo") &&
      buildGradle.includes("includeInApk = false") &&
      buildGradle.includes("includeInBundle = false"),
    "android/app/build.gradle must disable Google Play encrypted dependenciesInfo blocks.",
  );

  record(
    "bundle-language-split-disabled",
    buildGradle.includes("language {") && buildGradle.includes("enableSplit = false"),
    "Play bundle language splitting must be disabled to preserve in-app language switching.",
  );

  const legacyPackaging = readGradleProperty(gradleProps, "expo.useLegacyPackaging");
  const minifyEnabled = readGradleProperty(gradleProps, "android.enableMinifyInReleaseBuilds");

  record(
    "page-alignment-config",
    legacyPackaging === "false" && configuredAbis.includes("arm64-v8a"),
    `expo.useLegacyPackaging=${legacyPackaging} (expected false for uncompressed 16 KB .so alignment); ABIs=${configuredAbis.join(",")}.`,
  );

  record(
    "release-minify-enabled",
    minifyEnabled === "true",
    `android.enableMinifyInReleaseBuilds=${minifyEnabled} (expected true).`,
  );

  record(
    "no-backup-policy",
    appJson.expo.android.allowBackup === false &&
      manifestXml.includes('android:allowBackup="false"') &&
      manifestXml.includes('android:fullBackupContent="false"') &&
      manifestXml.includes('android:dataExtractionRules="@xml/data_extraction_rules"') &&
      existsSync(dataExtractionXmlPath),
    "Android backup and device-to-device transfer must stay disabled across API 26-36+.",
  );

  record(
    "manifest-no-use-exact-alarm",
    !manifestXml.includes("USE_EXACT_ALARM") &&
      !readFileSync(
        join(appDir, "modules/reminders/android/src/main/AndroidManifest.xml"),
        "utf8",
      ).includes("USE_EXACT_ALARM"),
    "USE_EXACT_ALARM must never be declared; reminders use user-granted SCHEDULE_EXACT_ALARM.",
  );

  const licenceAudit = auditLicenceInventory(appDir, repoRoot);

  record(
    "licence-and-privacy-inventory",
    licenceAudit.issues.length === 0,
    licenceAudit.issues.length === 0
      ? `Verified ${licenceAudit.componentCount} components (${licenceAudit.nativeCount} native), privacy URL ${licenceAudit.privacyPolicyUrl}, zero proprietary Cast/ad/Firebase SDKs.`
      : licenceAudit.issues.join(" "),
  );

  return {
    passed: failures.length === 0,
    packageId,
    versionName,
    versionCode,
    configuredAbis,
    checks,
    failures,
  };
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function gitOutput(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
}

function parseToolchain(appDir: string, tools: AndroidSdkTools) {
  const pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")) as {
    readonly dependencies: Record<string, string>;
  };

  const gradleProps = readFileSync(join(appDir, "android/gradle.properties"), "utf8");

  const wrapperProps = readFileSync(
    join(appDir, "android/gradle/wrapper/gradle-wrapper.properties"),
    "utf8",
  );

  const gradleMatch = /gradle-([0-9.]+)-/.exec(wrapperProps);
  const gradleVersion = gradleMatch?.[1] ?? "unknown";

  let agpVersion = "unknown";
  let ndkVersion = "unknown";
  let kotlinVersion = "unknown";
  const rnCatalogPath = join(appDir, "node_modules/react-native/gradle/libs.versions.toml");

  if (existsSync(rnCatalogPath)) {
    const catalog = readFileSync(rnCatalogPath, "utf8");
    agpVersion = /^agp\s*=\s*"([^"]+)"/m.exec(catalog)?.[1] ?? agpVersion;
    ndkVersion = /^ndkVersion\s*=\s*"([^"]+)"/m.exec(catalog)?.[1] ?? ndkVersion;
    kotlinVersion = /^kotlin\s*=\s*"([^"]+)"/m.exec(catalog)?.[1] ?? kotlinVersion;
  }

  const kotlinMetadataPath = join(
    appDir,
    "android/app/build/kotlinToolingMetadata/kotlin-tooling-metadata.json",
  );

  if (existsSync(kotlinMetadataPath)) {
    const kotlinMetadata = JSON.parse(readFileSync(kotlinMetadataPath, "utf8")) as {
      readonly buildPluginVersion?: string;
    };

    if (kotlinMetadata.buildPluginVersion) {
      kotlinVersion = kotlinMetadata.buildPluginVersion;
    }
  }

  const javaRun = spawnSync(
    process.env["JAVA_HOME"] ? join(process.env["JAVA_HOME"], "bin/java") : "java",
    ["-version"],
    { encoding: "utf8" },
  );

  const javaLine =
    `${javaRun.stderr ?? ""}\n${javaRun.stdout ?? ""}`
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ?? "unknown";

  const pnpmVersion = execFileSync("pnpm", ["--version"], { encoding: "utf8" }).trim();

  return {
    node: process.version,
    pnpm: pnpmVersion,
    java: javaLine,
    gradle: gradleVersion,
    agp: agpVersion,
    ndk: ndkVersion,
    kotlin: kotlinVersion,
    buildTools: tools.buildToolsVersion,
    compileSdk: Number.parseInt(readGradleProperty(gradleProps, "android.compileSdkVersion"), 10),
    targetSdk: Number.parseInt(readGradleProperty(gradleProps, "android.targetSdkVersion"), 10),
    minSdk: Number.parseInt(readGradleProperty(gradleProps, "android.minSdkVersion"), 10),
    expo: pkg.dependencies["expo"] ?? "unknown",
    reactNative: pkg.dependencies["react-native"] ?? "unknown",
    hermesEnabled: readGradleProperty(gradleProps, "hermesEnabled") === "true",
    newArchEnabled: readGradleProperty(gradleProps, "newArchEnabled") === "true",
    minifyEnabled:
      readGradleProperty(gradleProps, "android.enableMinifyInReleaseBuilds") === "true",
    useLegacyPackaging: readGradleProperty(gradleProps, "expo.useLegacyPackaging") === "true",
    configuredAbis: readGradleProperty(gradleProps, "reactNativeArchitectures")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  };
}

interface EphemeralKeystore {
  readonly path: string;
  readonly storePassword: string;
  readonly keyAlias: string;
  readonly keyPassword: string;
  readonly cleanup: () => void;
}

/** Generates a task-owned disposable PKCS12 test keystore with an explicit non-production DN. */
function createEphemeralKeystore(
  tools: AndroidSdkTools,
  label: string,
  persistPath?: string,
  explicitPassword?: string,
): EphemeralKeystore {
  const tempDir = persistPath ? null : mkdtempSync(join(tmpdir(), "mrstreamer-ephemeral-ks-"));
  const keystorePath = persistPath ? resolve(persistPath) : join(tempDir!, "ephemeral-test.p12");
  mkdirSync(dirname(keystorePath), { recursive: true });

  if (existsSync(keystorePath)) {
    throw new Error(`Ephemeral keystore destination already exists: ${keystorePath}.`);
  }

  const secret = explicitPassword || randomBytes(24).toString("hex");
  const keyAlias = "mrstreamer-ephemeral-test";
  const safeLabel = label.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40) || "test";
  const dname = `CN=Mr Streamer Ephemeral Test (${safeLabel}), OU=Non-Production Verification, O=Mr Streamer Test Only, C=XX`;

  execFileSync(
    tools.keytool,
    [
      "-genkeypair",
      "-storetype",
      "PKCS12",
      "-keystore",
      keystorePath,
      "-alias",
      keyAlias,
      "-keyalg",
      "RSA",
      "-keysize",
      "3072",
      "-sigalg",
      "SHA256withRSA",
      "-validity",
      "30",
      "-dname",
      dname,
      "-storepass:env",
      "MR_STREAMER_EPHEMERAL_PASS",
      "-keypass:env",
      "MR_STREAMER_EPHEMERAL_PASS",
    ],
    {
      env: { ...process.env, MR_STREAMER_EPHEMERAL_PASS: secret },
      stdio: "pipe",
    },
  );

  return {
    path: keystorePath,
    storePassword: secret,
    keyAlias,
    keyPassword: secret,
    cleanup: () => {
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function validateProductionEnvironment(env: NodeJS.ProcessEnv) {
  for (const key of FORBIDDEN_FIXTURE_ENV_VARS) {
    if (env[key] && env[key].trim().length > 0) {
      throw new Error(`Refusing Android release build with fixture override ${key} set.`);
    }
  }

  const releaseBuild = env["EXPO_PUBLIC_MR_STREAMER_ANALYTICS_RELEASE_BUILD"]?.trim() || null;
  const host = env["EXPO_PUBLIC_MR_STREAMER_ANALYTICS_HOST"]?.trim() || null;
  const token = env["EXPO_PUBLIC_MR_STREAMER_ANALYTICS_PROJECT_TOKEN"]?.trim() || null;
  const anyAnalytics = Boolean(releaseBuild || host || token);

  if (anyAnalytics) {
    if (releaseBuild !== "1") {
      throw new Error(
        "Incomplete analytics configuration: EXPO_PUBLIC_MR_STREAMER_ANALYTICS_RELEASE_BUILD must be '1'.",
      );
    }

    if (!host || !APPROVED_ANALYTICS_HOSTS.has(host)) {
      throw new Error(
        "Invalid EXPO_PUBLIC_MR_STREAMER_ANALYTICS_HOST: must be https://eu.i.posthog.com or https://us.i.posthog.com.",
      );
    }

    if (!token || !POSTHOG_PROJECT_TOKEN_PATTERN.test(token)) {
      throw new Error(
        "Invalid EXPO_PUBLIC_MR_STREAMER_ANALYTICS_PROJECT_TOKEN: expected public write-only phc_* token.",
      );
    }
  }

  return {
    expoNoDotenv: true,
    fixtureOverridesAbsent: true,
    analyticsEnabled: anyAnalytics,
    analyticsHost: host,
    inputSha256s: {
      analyticsReleaseBuild: releaseBuild ? sha256Text(releaseBuild) : null,
      analyticsHost: host ? sha256Text(host) : null,
      analyticsProjectToken: token ? sha256Text(token) : null,
    },
  };
}

export function parseArgs(
  argv: readonly string[],
  allowedFlags: ReadonlySet<string>,
): Map<string, string> {
  const flags = new Map<string, string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;

    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }

    const eq = arg.indexOf("=");
    let key: string;
    let value: string;

    if (eq !== -1) {
      key = arg.slice(2, eq);
      value = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      const next = argv[i + 1];

      if (!next || next.startsWith("--")) {
        value = "true";
      } else {
        value = next;
        i++;
      }
    }

    if (!allowedFlags.has(key)) {
      throw new Error(`Unknown CLI flag: --${key}.`);
    }

    flags.set(key, value);
  }

  return flags;
}

function buildGates(
  signingClass: SigningClass,
  dirty: boolean,
  versionOverrideApplied: boolean,
): {
  readonly ownerGates: GateItem[];
  readonly deviceGates: GateItem[];
} {
  const ownerGates: GateItem[] = [
    {
      id: "production-app-signing-lineage",
      status: signingClass === "release" ? "satisfied" : "pending-owner",
      summary:
        signingClass === "release"
          ? "Signed with explicit non-debug release signing material."
          : "Owner must generate/custody the real production App Signing Key, import it into Google Play App Signing (PEPK) alongside a separate Play Upload Key, and sign direct APKs with that exact App Signing Key before first distribution.",
    },
    {
      id: "play-console-data-safety-and-policy",
      status: "pending-owner",
      summary:
        "Owner must complete Google Play Console Data safety declarations, exact-alarm (SCHEDULE_EXACT_ALARM) policy justification, Play App Signing enrollment and store listing review.",
    },
    {
      id: "public-release-authority",
      status: "pending-owner",
      summary:
        "No Play upload, public APK publication or account mutation is authorized by source/packaging builds; maintainer approval is required for distribution.",
    },
  ];

  if (dirty || versionOverrideApplied) {
    ownerGates.push({
      id: "clean-source-commit",
      status: "pending-owner",
      summary:
        "Candidate was built from a dirty working tree or with a test-only versionCode/versionName override; production candidates must build from one clean committed revision with matching app.json and build.gradle versions.",
    });
  }

  const deviceGates: GateItem[] = [
    {
      id: "installed-fresh-launch-and-permissions",
      status: "pending-device",
      summary:
        "Install exact candidate on an isolated Android emulator and physical Android device; verify launch, Connect, Settings/Licences, reminder permission routing and Media3 playback.",
    },
    {
      id: "installed-in-place-update-preservation",
      status: "pending-device",
      summary:
        "Install candidate N, seed logins, settings, viewing progress, downloads and reminders, update in place to candidate N+1 (direct APK -> direct APK and Play split APKs <-> direct APK), confirm full state preservation and clean uninstall.",
    },
    {
      id: "runtime-16kb-page-size-device-check",
      status: "pending-device",
      summary:
        "Static ELF PT_LOAD and ZIP 16 KB alignment are audited on shipped bytes; runtime launch on a 16 KB page-size Android 15+/16+ image or device remains a separate device gate.",
    },
  ];

  return { ownerGates, deviceGates };
}

const BUILD_FLAGS = new Set([
  "mode",
  "out",
  "allow-dirty",
  "version-code",
  "version-name",
  "ephemeral-keystore-path",
  "ephemeral-keystore-pass-env",
  "save-ephemeral-keystore",
]);

const VERIFY_FLAGS = new Set(["dir"]);
const COMPAT_FLAGS = new Set(["previous", "next", "allow-same-version", "out"]);

interface EvaluatedArtifacts {
  readonly directAudit: ReturnType<typeof auditDirectApk>;
  readonly aabAlignment: ReturnType<typeof auditArchiveAlignment>;
  readonly aabSignature: ReturnType<typeof inspectAabSignature>;
  readonly splits: ReturnType<typeof inspectApksBundleSplits>;
  readonly directBytesAudit: ReturnType<typeof auditShippedBytes>;
  readonly aabBytesAudit: ReturnType<typeof auditShippedBytes>;
  readonly directPrimaryCert: string | null;
  readonly splitPrimaryCert: string | null;
  readonly uploadPrimaryCert: string | null;
  readonly debugRejected: boolean;
  readonly allSplitsPassed4k: boolean;
  readonly allSplitsPassed16k: boolean;
  readonly directAndSplitMatch: boolean;
  readonly failures: string[];
}

function evaluateCandidateArtifacts(
  paths: {
    readonly aabPath: string;
    readonly apkPath: string;
    readonly apksPath: string;
  },
  expect: {
    readonly signingClass: SigningClass;
    readonly expectedVersionCode: number;
    readonly expectedVersionName: string;
    readonly configuredAbis: readonly string[];
  },
  tools: AndroidSdkTools,
): EvaluatedArtifacts {
  const directAudit = auditDirectApk(paths.apkPath, tools);
  const aabAlignment = auditArchiveAlignment(paths.aabPath, "aab");
  const aabSignature = inspectAabSignature(paths.aabPath, tools);
  const signed = expect.signingClass !== "unsigned";
  const splits = inspectApksBundleSplits(paths.apksPath, tools, signed);
  const directBytesAudit = auditShippedBytes(paths.apkPath, "apk", APP_DIR, REPO_ROOT, tools);
  const aabBytesAudit = auditShippedBytes(paths.aabPath, "aab", APP_DIR, REPO_ROOT, tools);

  const directPrimaryCert = directAudit.signature.certificates[0]?.sha256 ?? null;
  const splitCerts = new Set<string>();

  for (const split of splits) {
    const cert = split.signature.certificates[0]?.sha256;

    if (cert) splitCerts.add(cert);
  }

  const splitPrimaryCert = splitCerts.size === 1 ? [...splitCerts][0]! : null;
  const uploadPrimaryCert = aabSignature.certificates[0]?.sha256 ?? null;

  const debugRejected =
    !directAudit.signature.certificates.some((cert) => cert.isDebugCertificate) &&
    !aabSignature.certificates.some((cert) => cert.isDebugCertificate) &&
    splits.every((split) => !split.signature.certificates.some((cert) => cert.isDebugCertificate));

  const allSplitsPassed4k = splits.every((split) => split.passed4k);
  const allSplitsPassed16k = splits.every((split) => split.passed16k);

  const directAndSplitMatch =
    directPrimaryCert !== null &&
    splitPrimaryCert !== null &&
    directPrimaryCert === splitPrimaryCert;

  const failures: string[] = [
    ...directAudit.manifest.issues,
    ...directAudit.alignment.issues,
    ...aabAlignment.issues,
    ...directBytesAudit.issues,
    ...aabBytesAudit.issues,
  ];

  if (directAudit.manifest.versionCode !== expect.expectedVersionCode) {
    failures.push(
      `Built manifest versionCode (${directAudit.manifest.versionCode}) does not match expected ${expect.expectedVersionCode}.`,
    );
  }

  if (directAudit.manifest.versionName !== expect.expectedVersionName) {
    failures.push(
      `Built manifest versionName (${directAudit.manifest.versionName}) does not match expected ${expect.expectedVersionName}.`,
    );
  }

  if (directAudit.alignment.libraries.length === 0) {
    failures.push("Direct APK contains no native libraries.");
  }

  if (aabAlignment.libraries.length === 0) {
    failures.push("AAB contains no native libraries.");
  }

  const splitAbiSet = new Set<string>();

  for (const split of splits) {
    for (const abi of split.abis) splitAbiSet.add(abi);
  }

  for (const abi of expect.configuredAbis) {
    if (!directAudit.alignment.abis.includes(abi)) {
      failures.push(`Direct APK is missing configured native ABI: ${abi}.`);
    }

    if (!aabAlignment.abis.includes(abi)) {
      failures.push(`AAB is missing configured native ABI: ${abi}.`);
    }

    if (!splitAbiSet.has(abi)) {
      failures.push(`Bundle splits are missing configured native ABI: ${abi}.`);
    }
  }

  if (!directAudit.zipalign16k) {
    failures.push("Direct APK failed zipalign -c -P 16 -v 4.");
  }

  if (!debugRejected) {
    failures.push("Built artifact carries the committed Android debug certificate.");
  }

  if (
    expect.signingClass === "release" &&
    hasDisposableSigner(directAudit.signature, aabSignature, splits)
  ) {
    failures.push("Release artifacts cannot use a disposable test certificate.");
  }

  if (signed) {
    if (!directAudit.signature.verified) {
      failures.push("Direct APK signature failed verification.");
    }

    if (!directAudit.signature.v2 || !directAudit.signature.v3) {
      failures.push("Direct APK must carry verified v2 and v3 signatures.");
    }

    if (!aabSignature.verified) {
      failures.push("AAB upload signature failed verification.");
    }

    if (!directAndSplitMatch) {
      failures.push("Direct APK and bundle-generated split APK signing certificates differ.");
    }
  } else {
    if (directAudit.signature.signed) {
      failures.push("Unsigned build unexpectedly produced a signed direct APK.");
    }

    if (aabSignature.signed) {
      failures.push("Unsigned build unexpectedly produced a signed AAB.");
    }

    if (splits.some((split) => split.signature.signed)) {
      failures.push("Unsigned build unexpectedly produced signed bundle split APKs.");
    }
  }

  for (const split of splits) {
    for (const issue of split.issues) {
      failures.push(`split/${split.name}: ${issue}`);
    }
  }

  return {
    directAudit,
    aabAlignment,
    aabSignature,
    splits,
    directBytesAudit,
    aabBytesAudit,
    directPrimaryCert,
    splitPrimaryCert,
    uploadPrimaryCert,
    debugRejected,
    allSplitsPassed4k,
    allSplitsPassed16k,
    directAndSplitMatch,
    failures,
  };
}

function buildCommand(argv: readonly string[]): void {
  const flags = parseArgs(argv, BUILD_FLAGS);
  const modeRaw = flags.get("mode") ?? "unsigned";

  if (modeRaw !== "unsigned" && modeRaw !== "ephemeral-test" && modeRaw !== "release") {
    throw new Error(`Invalid --mode ${modeRaw}. Expected unsigned, ephemeral-test, or release.`);
  }

  const signingClass: SigningClass = modeRaw;
  const outArg = flags.get("out");

  if (!outArg) {
    throw new Error("Missing required --out <empty-output-directory>.");
  }

  const outDir = resolve(outArg);

  if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    throw new Error(`Output directory must be empty before building: ${outDir}.`);
  }

  const allowDirty = flags.get("allow-dirty") === "true";
  const versionCodeOverride = flags.get("version-code") ?? "";
  const versionNameOverride = flags.get("version-name") ?? "";
  const reuseKeystorePath = flags.get("ephemeral-keystore-path") ?? "";
  const reuseKeystorePassEnv = flags.get("ephemeral-keystore-pass-env") ?? "";
  const keepKeystorePath = flags.get("save-ephemeral-keystore") ?? "";

  if (signingClass === "release" && allowDirty) {
    throw new Error("Production release builds refuse --allow-dirty; commit all changes first.");
  }

  if ((versionCodeOverride || versionNameOverride) && signingClass === "release") {
    throw new Error(
      "Production release builds refuse --version-code/--version-name overrides; commit the stamped version in app.json and build.gradle.",
    );
  }

  if (versionCodeOverride && !/^[1-9][0-9]*$/.test(versionCodeOverride)) {
    throw new Error(`Invalid --version-code: ${versionCodeOverride}. Expected a positive integer.`);
  }

  if (keepKeystorePath) {
    const explicitPass = reuseKeystorePassEnv ? (process.env[reuseKeystorePassEnv] ?? "") : "";

    if (!reuseKeystorePassEnv || !explicitPass) {
      throw new Error(
        "--save-ephemeral-keystore requires --ephemeral-keystore-pass-env naming a non-empty environment variable so a follow-up upgrade build can reuse the keystore.",
      );
    }
  }

  const preflight = runPreflight(APP_DIR, REPO_ROOT);

  if (!preflight.passed) {
    throw new Error(`Android release preflight failed:\n- ${preflight.failures.join("\n- ")}`);
  }

  const sourceCommitBefore = gitOutput(["rev-parse", "HEAD"], REPO_ROOT);
  const sourceTreeBefore = gitOutput(["rev-parse", "HEAD^{tree}"], REPO_ROOT);
  const dirtyBefore = gitOutput(["status", "--porcelain"], REPO_ROOT).length > 0;

  if (dirtyBefore && !allowDirty) {
    throw new Error(
      "Working tree has uncommitted changes. Commit first so the candidate binds to one revision, or pass --allow-dirty for non-distributable local testing.",
    );
  }

  const productionConfig = validateProductionEnvironment(process.env);
  const tools = findAndroidSdkTools();

  let ephemeral: EphemeralKeystore | null = null;

  try {
    const gradleMode: "unsigned" | "release" = signingClass === "unsigned" ? "unsigned" : "release";

    const gradleEnv: NodeJS.ProcessEnv = {
      ...process.env,
      EXPO_NO_DOTENV: "1",
      ANDROID_HOME: tools.androidHome,
      ANDROID_SDK_ROOT: tools.androidHome,
      MR_STREAMER_ANDROID_SIGNING_MODE: gradleMode,
    };

    let uploadGradleEnv: NodeJS.ProcessEnv | null = null;

    if (signingClass === "unsigned") {
      delete gradleEnv["MR_STREAMER_ANDROID_KEYSTORE_PATH"];
      delete gradleEnv["MR_STREAMER_ANDROID_KEYSTORE_PASSWORD"];
      delete gradleEnv["MR_STREAMER_ANDROID_KEY_ALIAS"];
      delete gradleEnv["MR_STREAMER_ANDROID_KEY_PASSWORD"];
    } else if (signingClass === "ephemeral-test") {
      if (reuseKeystorePath) {
        const pass = reuseKeystorePassEnv ? (process.env[reuseKeystorePassEnv] ?? "") : "";

        if (!existsSync(reuseKeystorePath) || !pass) {
          throw new Error(
            "Reusing an ephemeral keystore requires an existing --ephemeral-keystore-path and non-empty --ephemeral-keystore-pass-env.",
          );
        }

        gradleEnv["MR_STREAMER_ANDROID_KEYSTORE_PATH"] = resolve(reuseKeystorePath);
        gradleEnv["MR_STREAMER_ANDROID_KEYSTORE_PASSWORD"] = pass;
        gradleEnv["MR_STREAMER_ANDROID_KEY_ALIAS"] = "mrstreamer-ephemeral-test";
        gradleEnv["MR_STREAMER_ANDROID_KEY_PASSWORD"] = pass;
      } else {
        const explicitPass = reuseKeystorePassEnv ? (process.env[reuseKeystorePassEnv] ?? "") : "";

        ephemeral = createEphemeralKeystore(
          tools,
          sourceCommitBefore.slice(0, 12),
          keepKeystorePath || undefined,
          explicitPass || undefined,
        );

        gradleEnv["MR_STREAMER_ANDROID_KEYSTORE_PATH"] = ephemeral.path;
        gradleEnv["MR_STREAMER_ANDROID_KEYSTORE_PASSWORD"] = ephemeral.storePassword;
        gradleEnv["MR_STREAMER_ANDROID_KEY_ALIAS"] = ephemeral.keyAlias;
        gradleEnv["MR_STREAMER_ANDROID_KEY_PASSWORD"] = ephemeral.keyPassword;
      }
    } else {
      // Normalize relative keystore paths before running gradlew from apps/android/android.
      const appKeystorePath = process.env["MR_STREAMER_ANDROID_KEYSTORE_PATH"]?.trim() ?? "";

      if (appKeystorePath) {
        gradleEnv["MR_STREAMER_ANDROID_KEYSTORE_PATH"] = resolve(appKeystorePath);
      }

      const uploadStore = process.env["MR_STREAMER_ANDROID_UPLOAD_KEYSTORE_PATH"]?.trim() ?? "";
      const uploadStorePass = process.env["MR_STREAMER_ANDROID_UPLOAD_KEYSTORE_PASSWORD"] ?? "";
      const uploadAlias = process.env["MR_STREAMER_ANDROID_UPLOAD_KEY_ALIAS"]?.trim() ?? "";
      const uploadKeyPass = process.env["MR_STREAMER_ANDROID_UPLOAD_KEY_PASSWORD"] ?? "";

      const anyUpload = Boolean(uploadStore || uploadStorePass || uploadAlias || uploadKeyPass);

      if (anyUpload) {
        if (!uploadStore || !uploadStorePass || !uploadAlias || !uploadKeyPass) {
          throw new Error(
            "Separate Play Upload Key signing requires all four MR_STREAMER_ANDROID_UPLOAD_* environment variables.",
          );
        }

        uploadGradleEnv = {
          ...gradleEnv,
          MR_STREAMER_ANDROID_KEYSTORE_PATH: resolve(uploadStore),
          MR_STREAMER_ANDROID_KEYSTORE_PASSWORD: uploadStorePass,
          MR_STREAMER_ANDROID_KEY_ALIAS: uploadAlias,
          MR_STREAMER_ANDROID_KEY_PASSWORD: uploadKeyPass,
        };
      }
    }

    const versionArgs: string[] = [];

    if (versionCodeOverride) versionArgs.push(`-Pmrstreamer.versionCode=${versionCodeOverride}`);

    if (versionNameOverride) versionArgs.push(`-Pmrstreamer.versionName=${versionNameOverride}`);

    const androidDir = join(APP_DIR, "android");
    const gradleBin = join(androidDir, "gradlew");

    // Force Metro JS bundle regeneration so toggled EXPO_PUBLIC_* analytics inputs never reuse a stale bundle.
    const primaryTasks = uploadGradleEnv
      ? [
          ":app:createBundleReleaseJsAndAssets",
          "--rerun",
          ":app:assembleRelease",
          ":app:makeApkFromBundleForRelease",
        ]
      : [
          ":app:createBundleReleaseJsAndAssets",
          "--rerun",
          ":app:bundleRelease",
          ":app:assembleRelease",
          ":app:makeApkFromBundleForRelease",
        ];

    const buildRun = spawnSync(gradleBin, [...primaryTasks, ...versionArgs, "--console=plain"], {
      cwd: androidDir,
      env: gradleEnv,
      stdio: "inherit",
    });

    if (buildRun.status !== 0) {
      throw new Error(`Gradle release packaging failed with exit code ${buildRun.status}.`);
    }

    if (uploadGradleEnv) {
      const uploadRun = spawnSync(
        gradleBin,
        [":app:bundleRelease", ...versionArgs, "--console=plain"],
        {
          cwd: androidDir,
          env: uploadGradleEnv,
          stdio: "inherit",
        },
      );

      if (uploadRun.status !== 0) {
        throw new Error(
          `Gradle Play upload AAB signing failed with exit code ${uploadRun.status}.`,
        );
      }
    }

    const sourceCommitAfter = gitOutput(["rev-parse", "HEAD"], REPO_ROOT);
    const dirtyAfter = gitOutput(["status", "--porcelain"], REPO_ROOT).length > 0;

    if (sourceCommitAfter !== sourceCommitBefore || (!allowDirty && dirtyAfter)) {
      throw new Error("Repository revision or working tree changed during the build.");
    }

    const aabSource = join(androidDir, "app/build/outputs/bundle/release/app-release.aab");
    const signedApkSource = join(androidDir, "app/build/outputs/apk/release/app-release.apk");

    const unsignedApkSource = join(
      androidDir,
      "app/build/outputs/apk/release/app-release-unsigned.apk",
    );

    const directApkSource = gradleMode === "unsigned" ? unsignedApkSource : signedApkSource;

    const apksSource = join(
      androidDir,
      "app/build/intermediates/apks_from_bundle/release/makeApkFromBundleForRelease/bundle.apks",
    );

    for (const [label, artifactPath] of [
      ["AAB", aabSource],
      ["Direct APK", directApkSource],
      ["Bundle split APKS", apksSource],
    ] as const) {
      if (!existsSync(artifactPath)) {
        throw new Error(`Expected ${label} artifact not found at ${artifactPath}.`);
      }
    }

    const actualToolchain = parseToolchain(APP_DIR, tools);

    const expectedVersionCode = versionCodeOverride
      ? Number.parseInt(versionCodeOverride, 10)
      : preflight.versionCode;

    const expectedVersionName = versionNameOverride || preflight.versionName;

    const evaluated = evaluateCandidateArtifacts(
      { aabPath: aabSource, apkPath: directApkSource, apksPath: apksSource },
      {
        signingClass,
        expectedVersionCode,
        expectedVersionName,
        configuredAbis: actualToolchain.configuredAbis,
      },
      tools,
    );

    if (evaluated.failures.length > 0) {
      throw new Error(
        `Android candidate verification failed:\n- ${evaluated.failures.join("\n- ")}`,
      );
    }

    const versionName = evaluated.directAudit.manifest.versionName;
    const versionCode = evaluated.directAudit.manifest.versionCode;
    const suffix = signingClass === "release" ? "" : `-${signingClass}`;
    const baseName = `mr-streamer-android-${versionName}-vc${versionCode}${suffix}`;

    mkdirSync(outDir, { recursive: true });
    const aabDestName = `${baseName}.aab`;
    const apkDestName = `${baseName}.apk`;
    const apksDestName = `${baseName}.apks`;
    const aabDest = join(outDir, aabDestName);
    const apkDest = join(outDir, apkDestName);
    const apksDest = join(outDir, apksDestName);

    copyFileSync(aabSource, aabDest);
    copyFileSync(directApkSource, apkDest);
    copyFileSync(apksSource, apksDest);

    const versionOverrideApplied = Boolean(versionCodeOverride || versionNameOverride);

    const { ownerGates, deviceGates } = buildGates(
      signingClass,
      dirtyBefore || dirtyAfter,
      versionOverrideApplied,
    );

    const receipt: AndroidReleaseReceipt = AndroidReleaseReceipt.assert({
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      packageId: evaluated.directAudit.manifest.packageId,
      versionCode,
      versionName,
      distributionReady: false,
      testOnly: signingClass !== "release",
      source: {
        commit: sourceCommitBefore,
        tree: sourceTreeBefore,
        dirty: dirtyBefore || dirtyAfter,
        appJsonVersion: preflight.versionName,
        appJsonVersionCode: preflight.versionCode,
        versionOverrideApplied,
      },
      toolchain: actualToolchain,
      productionConfig,
      signing: {
        signingClass,
        gradleMode,
        debugCertificateRejected: evaluated.debugRejected,
        directApk: evaluated.directAudit.signature,
        aabUpload: evaluated.aabSignature,
        splitApkPrimaryCertSha256: evaluated.splitPrimaryCert,
        directApkPrimaryCertSha256: evaluated.directPrimaryCert,
        uploadCertSha256: evaluated.uploadPrimaryCert,
        directAndSplitCertificatesMatch: evaluated.directAndSplitMatch,
        lineagePlan:
          "Single installed App Signing Key across Google Play App Signing (imported via PEPK) and Direct APK; separate Play Upload Key signs the .aab uploaded to Play Console.",
      },
      artifacts: {
        aab: {
          fileName: aabDestName,
          bytes: statSync(aabDest).size,
          sha256: sha256File(aabDest),
          abis: [...evaluated.aabAlignment.abis],
          libraryCount: evaluated.aabAlignment.libraries.length,
          passed4k: evaluated.aabAlignment.passed4k,
          passed16k: evaluated.aabAlignment.passed16k,
        },
        directApk: {
          fileName: apkDestName,
          bytes: statSync(apkDest).size,
          sha256: sha256File(apkDest),
          abis: [...evaluated.directAudit.alignment.abis],
          libraryCount: evaluated.directAudit.alignment.libraries.length,
          passed4k: evaluated.directAudit.alignment.passed4k,
          passed16k: evaluated.directAudit.alignment.passed16k && evaluated.directAudit.zipalign16k,
          zipalign16k: evaluated.directAudit.zipalign16k,
        },
        bundleSplitsArchive: {
          fileName: apksDestName,
          bytes: statSync(apksDest).size,
          sha256: sha256File(apksDest),
          splitCount: evaluated.splits.length,
          splits: evaluated.splits,
          allSplitsPassed4k: evaluated.allSplitsPassed4k,
          allSplitsPassed16k: evaluated.allSplitsPassed16k,
        },
      },
      manifest: evaluated.directAudit.manifest,
      shippedBytes: {
        directApk: evaluated.directBytesAudit,
        aab: evaluated.aabBytesAudit,
      },
      ownerGates,
      deviceGates,
    });

    const receiptPath = join(outDir, "receipt.json");
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n");

    const checksumLines = [
      `${receipt.artifacts.aab.sha256}  ${receipt.artifacts.aab.fileName}`,
      `${receipt.artifacts.directApk.sha256}  ${receipt.artifacts.directApk.fileName}`,
      `${receipt.artifacts.bundleSplitsArchive.sha256}  ${receipt.artifacts.bundleSplitsArchive.fileName}`,
      `${sha256File(receiptPath)}  receipt.json`,
    ];

    writeFileSync(join(outDir, "SHA256SUMS.txt"), checksumLines.join("\n") + "\n");

    console.log(
      JSON.stringify(
        {
          status: "ok",
          outDir,
          packageId: receipt.packageId,
          versionName: receipt.versionName,
          versionCode: receipt.versionCode,
          signingClass: receipt.signing.signingClass,
          distributionReady: receipt.distributionReady,
          directApkSha256: receipt.artifacts.directApk.sha256,
          aabSha256: receipt.artifacts.aab.sha256,
          splitCount: receipt.artifacts.bundleSplitsArchive.splitCount,
          passed16k:
            receipt.artifacts.directApk.passed16k &&
            receipt.artifacts.aab.passed16k &&
            receipt.artifacts.bundleSplitsArchive.allSplitsPassed16k,
        },
        null,
        2,
      ),
    );
  } finally {
    ephemeral?.cleanup();
  }
}

function verifyCommand(argv: readonly string[]): void {
  const flags = parseArgs(argv, VERIFY_FLAGS);
  const dirArg = flags.get("dir");

  if (!dirArg) {
    throw new Error("Missing required --dir <candidate-directory>.");
  }

  const candidateDir = resolve(dirArg);
  const receiptPath = join(candidateDir, "receipt.json");
  const sumsPath = join(candidateDir, "SHA256SUMS.txt");

  if (!existsSync(receiptPath) || !existsSync(sumsPath)) {
    throw new Error(
      `Candidate directory is missing receipt.json or SHA256SUMS.txt: ${candidateDir}.`,
    );
  }

  const receipt = AndroidReleaseReceipt.assert(JSON.parse(readFileSync(receiptPath, "utf8")));
  const tools = findAndroidSdkTools();
  const failures: string[] = [];

  const requiredFiles = [
    receipt.artifacts.aab.fileName,
    receipt.artifacts.directApk.fileName,
    receipt.artifacts.bundleSplitsArchive.fileName,
    "receipt.json",
  ].sort();

  const listedFiles: string[] = [];

  for (const line of readFileSync(sumsPath, "utf8").split("\n").filter(Boolean)) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);

    if (!match) {
      failures.push(`Malformed SHA256SUMS.txt line: ${line}`);
      continue;
    }

    const expectedHash = match[1]!;
    const fileName = match[2]!;
    listedFiles.push(fileName);
    const targetPath = join(candidateDir, fileName);

    if (!existsSync(targetPath)) {
      failures.push(`Missing file listed in SHA256SUMS.txt: ${fileName}`);
      continue;
    }

    const actualHash = sha256File(targetPath);

    if (actualHash !== expectedHash) {
      failures.push(
        `SHA-256 mismatch for ${fileName}: expected ${expectedHash}, got ${actualHash}.`,
      );
    }
  }

  if (JSON.stringify([...listedFiles].sort()) !== JSON.stringify(requiredFiles)) {
    failures.push(
      `SHA256SUMS.txt must cover exactly ${requiredFiles.join(", ")}; found ${listedFiles.join(", ") || "<empty>"}.`,
    );
  }

  const aabPath = join(candidateDir, receipt.artifacts.aab.fileName);
  const apkPath = join(candidateDir, receipt.artifacts.directApk.fileName);
  const apksPath = join(candidateDir, receipt.artifacts.bundleSplitsArchive.fileName);

  if (sha256File(aabPath) !== receipt.artifacts.aab.sha256) {
    failures.push("AAB file hash disagrees with receipt.json.");
  }

  if (sha256File(apkPath) !== receipt.artifacts.directApk.sha256) {
    failures.push("Direct APK file hash disagrees with receipt.json.");
  }

  if (sha256File(apksPath) !== receipt.artifacts.bundleSplitsArchive.sha256) {
    failures.push("Bundle splits archive hash disagrees with receipt.json.");
  }

  const evaluated = evaluateCandidateArtifacts(
    { aabPath, apkPath, apksPath },
    {
      signingClass: receipt.signing.signingClass,
      expectedVersionCode: receipt.versionCode,
      expectedVersionName: receipt.versionName,
      configuredAbis: receipt.toolchain.configuredAbis,
    },
    tools,
  );

  for (const issue of evaluated.failures) {
    failures.push(issue);
  }

  if (evaluated.directAudit.manifest.packageId !== receipt.packageId) {
    failures.push(
      `Direct APK packageId (${evaluated.directAudit.manifest.packageId}) disagrees with receipt (${receipt.packageId}).`,
    );
  }

  if (evaluated.directPrimaryCert !== receipt.signing.directApkPrimaryCertSha256) {
    failures.push("Direct APK signing certificate fingerprint disagrees with receipt.json.");
  }

  if (evaluated.splitPrimaryCert !== receipt.signing.splitApkPrimaryCertSha256) {
    failures.push("Bundle split APK signing certificate fingerprint disagrees with receipt.json.");
  }

  if (evaluated.uploadPrimaryCert !== receipt.signing.uploadCertSha256) {
    failures.push("AAB upload signing certificate fingerprint disagrees with receipt.json.");
  }

  if (evaluated.splits.length !== receipt.artifacts.bundleSplitsArchive.splitCount) {
    failures.push(
      `Split APK count changed: receipt=${receipt.artifacts.bundleSplitsArchive.splitCount}, actual=${evaluated.splits.length}.`,
    );
  }

  if (failures.length > 0) {
    throw new Error(`Candidate verification failed:\n- ${failures.join("\n- ")}`);
  }

  console.log(
    JSON.stringify(
      {
        status: "verified",
        candidateDir,
        packageId: receipt.packageId,
        versionName: receipt.versionName,
        versionCode: receipt.versionCode,
        signingClass: receipt.signing.signingClass,
        distributionReady: receipt.distributionReady,
      },
      null,
      2,
    ),
  );
}

function checkCompatibilityCommand(argv: readonly string[]): void {
  const flags = parseArgs(argv, COMPAT_FLAGS);
  const prevArg = flags.get("previous");
  const nextArg = flags.get("next");

  if (!prevArg || !nextArg) {
    throw new Error("Missing required --previous <receipt.json> and --next <receipt.json>.");
  }

  const previous = AndroidReleaseReceipt.assert(JSON.parse(readFileSync(resolve(prevArg), "utf8")));
  const next = AndroidReleaseReceipt.assert(JSON.parse(readFileSync(resolve(nextArg), "utf8")));

  const report = evaluateUpdateCompatibility(previous, next, {
    allowSameVersionCrossChannel: flags.get("allow-same-version") === "true",
  });

  const outArg = flags.get("out");

  if (outArg) {
    const outPath = resolve(outArg);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  }

  console.log(JSON.stringify(report, null, 2));

  if (!report.compatible) {
    process.exitCode = 1;
  }
}

function main(): void {
  const [subcommand, ...rest] = process.argv.slice(2);

  switch (subcommand) {
    case "preflight": {
      const report = runPreflight(APP_DIR, REPO_ROOT);
      console.log(JSON.stringify(report, null, 2));

      if (!report.passed) process.exitCode = 1;

      return;
    }

    case "build":
      buildCommand(rest);

      return;
    case "verify":
      verifyCommand(rest);

      return;
    case "check-compatibility":
      checkCompatibilityCommand(rest);

      return;
    default:
      console.error(
        "Usage: node apps/android/scripts/release/package.ts <preflight|build|verify|check-compatibility> [options]",
      );
      process.exitCode = 2;
  }
}

if (import.meta.main) {
  main();
}
