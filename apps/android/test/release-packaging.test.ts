import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateRawSync } from "node:zlib";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import {
  ANDROID_PACKAGE_ID,
  AndroidReleaseReceipt,
  evaluateUpdateCompatibility,
  type AndroidReleaseReceipt as Receipt,
} from "../scripts/release/compatibility.ts";
import {
  PAGE_SIZE_16K,
  PAGE_SIZE_4K,
  auditArchiveBufferAlignment,
  auditElfBytes,
} from "../scripts/release/elf-alignment.ts";
import {
  KNOWN_DEBUG_CERT_SHA256,
  auditShippedBytesBuffer,
  checkZipalign16k,
  inspectAabSignature,
  inspectApkSignature,
  parseAapt2ManifestAudit,
  parseApksignerOutput,
  parseKeytoolJarCerts,
  type AndroidSdkTools,
} from "../scripts/release/inspect.ts";
import { runPreflight } from "../scripts/release/package.ts";

const require = createRequire(import.meta.url);
const APP_DIR = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(APP_DIR, "../..");

/** Builds a minimal valid ELF64 little-endian binary with one PT_LOAD segment at `pAlign`. */
function makeElf64(pAlign: number, offset = 0, vaddr = 0): Buffer {
  const headerSize = 64;
  const phSize = 56;
  const buf = Buffer.alloc(headerSize + phSize);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2; // 64-bit
  buf[5] = 1; // little-endian
  buf[6] = 1; // ELF version
  buf.writeUInt16LE(3, 16); // ET_DYN
  buf.writeUInt16LE(183, 18); // EM_AARCH64
  buf.writeUInt32LE(1, 20);
  buf.writeBigUInt64LE(BigInt(headerSize), 32); // e_phoff
  buf.writeUInt16LE(headerSize, 52); // e_ehsize
  buf.writeUInt16LE(phSize, 54); // e_phentsize
  buf.writeUInt16LE(1, 56); // e_phnum

  // PT_LOAD program header
  buf.writeUInt32LE(1, headerSize); // p_type = PT_LOAD
  buf.writeUInt32LE(5, headerSize + 4); // p_flags = R|X
  buf.writeBigUInt64LE(BigInt(offset), headerSize + 8);
  buf.writeBigUInt64LE(BigInt(vaddr), headerSize + 16);
  buf.writeBigUInt64LE(BigInt(vaddr), headerSize + 24);
  buf.writeBigUInt64LE(BigInt(buf.length), headerSize + 32);
  buf.writeBigUInt64LE(BigInt(buf.length), headerSize + 40);
  buf.writeBigUInt64LE(BigInt(pAlign), headerSize + 48);

  return buf;
}

interface SyntheticZipEntry {
  readonly name: string;
  readonly data: Buffer;
  readonly compress?: boolean;
  readonly alignDataTo?: number;
}

/** Writes a deterministic valid ZIP archive with optional exact local-header data alignment. */
function makeZip(items: readonly SyntheticZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const item of items) {
    const nameBytes = Buffer.from(item.name, "utf8");
    const method = item.compress ? 8 : 0;
    const payload = item.compress ? deflateRawSync(item.data) : item.data;

    let extraLen = 0;

    if (item.alignDataTo && !item.compress) {
      const baseDataOffset = offset + 30 + nameBytes.length;
      const remainder = baseDataOffset % item.alignDataTo;
      extraLen = remainder === 0 ? 0 : item.alignDataTo - remainder;
    }

    const extra = Buffer.alloc(extraLen);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(item.data.length, 22);
    lfh.writeUInt16LE(nameBytes.length, 26);
    lfh.writeUInt16LE(extraLen, 28);

    localParts.push(lfh, nameBytes, extra, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(item.data.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBytes);
    offset += lfh.length + nameBytes.length + extra.length + payload.length;
  }

  const cdBuffer = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuffer, eocd]);
}

function makeReceipt(overrides: {
  readonly versionCode?: number;
  readonly versionName?: string;
  readonly signingClass?: "unsigned" | "ephemeral-test" | "release";
  readonly distributionReady?: boolean;
  readonly directCert?: string | null;
  readonly splitCert?: string | null;
  readonly uploadCert?: string | null;
  readonly lineage?: readonly string[];
  readonly isDebug?: boolean;
  readonly v2?: boolean;
  readonly v3?: boolean;
  readonly allowBackup?: boolean;
  readonly passed16k?: boolean;
}): Receipt {
  const signingClass = overrides.signingClass ?? "ephemeral-test";
  const signed = signingClass !== "unsigned";

  const directCert =
    overrides.directCert !== undefined ? overrides.directCert : signed ? "a".repeat(64) : null;

  const splitCert = overrides.splitCert !== undefined ? overrides.splitCert : directCert;
  const uploadCert = overrides.uploadCert !== undefined ? overrides.uploadCert : directCert;
  const isDebug = overrides.isDebug ?? false;
  const v2 = overrides.v2 ?? signed;
  const v3 = overrides.v3 ?? signed;
  const passed16k = overrides.passed16k ?? true;
  const sha = "1".repeat(40);
  const digest = "b".repeat(64);

  const certList = directCert
    ? [
        {
          sha256: directCert,
          sha1: "2".repeat(40),
          subjectDn: isDebug ? "CN=Android Debug" : "CN=Mr Streamer Test",
          issuerDn: isDebug ? "CN=Android Debug" : "CN=Mr Streamer Test",
          keyAlgorithm: "RSA-3072",
          isDebugCertificate: isDebug,
        },
      ]
    : [];

  const uploadCertList = uploadCert
    ? [
        {
          sha256: uploadCert,
          sha1: "3".repeat(40),
          subjectDn: isDebug ? "CN=Android Debug" : "CN=Mr Streamer Upload",
          issuerDn: isDebug ? "CN=Android Debug" : "CN=Mr Streamer Upload",
          keyAlgorithm: "RSA-3072",
          isDebugCertificate: isDebug,
        },
      ]
    : [];

  const splitCertList = splitCert
    ? [
        {
          sha256: splitCert,
          sha1: "4".repeat(40),
          subjectDn: isDebug ? "CN=Android Debug" : "CN=Mr Streamer Test",
          issuerDn: isDebug ? "CN=Android Debug" : "CN=Mr Streamer Test",
          keyAlgorithm: "RSA-3072",
          isDebugCertificate: isDebug,
        },
      ]
    : [];

  const apkSig = {
    signed,
    verified: signed,
    v1: false,
    v2,
    v3,
    v31: false,
    v4: false,
    certificates: certList,
    lineageSha256s: overrides.lineage ? [...overrides.lineage] : directCert ? [directCert] : [],
    warnings: [],
  };

  return AndroidReleaseReceipt.assert({
    schemaVersion: 1,
    generatedAt: "2026-12-18T15:00:00.000Z",
    packageId: ANDROID_PACKAGE_ID,
    versionCode: overrides.versionCode ?? 1,
    versionName: overrides.versionName ?? "0.1.0",
    distributionReady: overrides.distributionReady ?? false,
    testOnly: signingClass !== "release",
    source: {
      commit: sha,
      tree: sha,
      dirty: false,
      appJsonVersion: overrides.versionName ?? "0.1.0",
      appJsonVersionCode: overrides.versionCode ?? 1,
      versionOverrideApplied: signingClass !== "release" && (overrides.versionCode ?? 1) !== 1,
    },
    toolchain: {
      node: "v24.0.0",
      pnpm: "11.24.0",
      java: "openjdk 17",
      gradle: "9.4.1",
      agp: "9.2.1",
      ndk: "27.1.12297006",
      kotlin: "2.2.10",
      buildTools: "37.0.0",
      compileSdk: 37,
      targetSdk: 36,
      minSdk: 26,
      expo: "58.0.9",
      reactNative: "0.88.0-rc.4",
      hermesEnabled: true,
      newArchEnabled: true,
      minifyEnabled: true,
      useLegacyPackaging: false,
      configuredAbis: ["arm64-v8a", "x86_64"],
    },
    productionConfig: {
      expoNoDotenv: true,
      fixtureOverridesAbsent: true,
      analyticsEnabled: false,
      analyticsHost: null,
      inputSha256s: {
        analyticsReleaseBuild: null,
        analyticsHost: null,
        analyticsProjectToken: null,
      },
    },
    signing: {
      signingClass,
      gradleMode: signed ? "release" : "unsigned",
      debugCertificateRejected: !isDebug,
      directApk: apkSig,
      aabUpload: {
        signed,
        verified: signed,
        certificates: uploadCertList,
        warnings: [],
      },
      splitApkPrimaryCertSha256: splitCert,
      directApkPrimaryCertSha256: directCert,
      uploadCertSha256: uploadCert,
      directAndSplitCertificatesMatch:
        !signed || (directCert !== null && splitCert !== null && directCert === splitCert),
      lineagePlan: "Single App Signing Key across Play and Direct APK; separate Play Upload Key.",
    },
    artifacts: {
      aab: {
        fileName: "mr-streamer.aab",
        bytes: 1000,
        sha256: digest,
        abis: ["arm64-v8a", "x86_64"],
        libraryCount: 2,
        passed4k: true,
        passed16k,
      },
      directApk: {
        fileName: "mr-streamer.apk",
        bytes: 1000,
        sha256: digest,
        abis: ["arm64-v8a", "x86_64"],
        libraryCount: 2,
        passed4k: true,
        passed16k,
        zipalign16k: passed16k,
      },
      bundleSplitsArchive: {
        fileName: "mr-streamer.apks",
        bytes: 1000,
        sha256: digest,
        splitCount: 1,
        splits: [
          {
            name: "base-arm64_v8a.apk",
            bytes: 500,
            sha256: digest,
            abis: ["arm64-v8a"],
            libraryCount: 1,
            passed4k: true,
            passed16k,
            zipalign16k: passed16k,
            signature: {
              ...apkSig,
              certificates: splitCertList,
            },
            issues: [],
          },
        ],
        allSplitsPassed4k: true,
        allSplitsPassed16k: passed16k,
      },
    },
    manifest: {
      packageId: ANDROID_PACKAGE_ID,
      versionCode: overrides.versionCode ?? 1,
      versionName: overrides.versionName ?? "0.1.0",
      minSdkVersion: 26,
      targetSdkVersion: 36,
      compileSdkVersion: 37,
      debuggable: false,
      allowBackup: overrides.allowBackup ?? false,
      fullBackupContentFalse: true,
      hasDataExtractionRules: true,
      extractNativeLibs: false,
      usesCleartextTraffic: true,
      expoUpdatesEnabled: false,
      permissions: ["android.permission.INTERNET"],
      forbiddenPermissionsPresent: [],
      requiredComponentsPresent: ["app.mrstreamer.player.MainActivity"],
      missingRequiredComponents: [],
      issues: [],
    },
    shippedBytes: {
      directApk: {
        passed: true,
        bundlePath: "assets/index.android.bundle",
        bundleSha256: digest,
        bundleBytes: 128,
        hasDataExtractionRulesXml: true,
        hasPlayDependenciesMetadata: false,
        forbiddenEntries: [],
        forbiddenStrings: [],
        licenceComponentCount: 246,
        licenceNativeCount: 178,
        privacyPolicyUrl: "https://mrstreamer.app/privacy",
        proprietarySdkFindings: [],
        issues: [],
      },
      aab: {
        passed: true,
        bundlePath: "base/assets/index.android.bundle",
        bundleSha256: digest,
        bundleBytes: 128,
        hasDataExtractionRulesXml: true,
        hasPlayDependenciesMetadata: false,
        forbiddenEntries: [],
        forbiddenStrings: [],
        licenceComponentCount: 246,
        licenceNativeCount: 178,
        privacyPolicyUrl: "https://mrstreamer.app/privacy",
        proprietarySdkFindings: [],
        issues: [],
      },
    },
    ownerGates: [],
    deviceGates: [],
  });
}

describe("Android release packaging preflight and Gradle plugin", () => {
  it("passes static release preflight on the repository Android project", () => {
    const report = runPreflight(APP_DIR, REPO_ROOT);
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.packageId).toBe(ANDROID_PACKAGE_ID);
    expect(report.configuredAbis).toContain("arm64-v8a");
  });

  it("transforms a stock Expo build.gradle cleanly without touching debug and is a no-op on the committed file", () => {
    const plugin = require("../scripts/release/gradle-plugin.cjs") as {
      readonly applyReleasePackagingGradle: (contents: string) => string;
    };

    const stockTemplate = `
android {
    defaultConfig {
        applicationId 'app.mrstreamer.player'
        versionCode 1
        versionName "0.1.0"
    }
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            // Caution!
            signingConfig signingConfigs.debug
            minifyEnabled enableMinifyInReleaseBuilds
        }
    }
    packagingOptions {
        jniLibs {
            useLegacyPackaging false
        }
    }
}
`;

    const transformed = plugin.applyReleasePackagingGradle(stockTemplate);
    expect(transformed).toContain("// @mrstreamer begin release-packaging");
    expect(transformed).toContain("enableV3Signing true");
    expect(transformed).toContain("includeInApk = false");
    expect(transformed).toContain("includeInBundle = false");
    expect(transformed).toContain("enableSplit = false");
    expect(transformed).toMatch(
      /buildTypes \{\n        debug \{\n            signingConfig signingConfigs\.debug\n        \}/,
    );
    expect(transformed).toContain(
      "signingConfig mrstreamerEffectiveSigningMode == 'release' ? signingConfigs.release : (mrstreamerEffectiveSigningMode == 'unsigned' ? null : signingConfigs.debug)",
    );
    expect(plugin.applyReleasePackagingGradle(transformed)).toBe(transformed);

    const committed = readFileSync(resolve(APP_DIR, "android/app/build.gradle"), "utf8");
    expect(plugin.applyReleasePackagingGradle(committed)).toBe(committed);
  });

  it("parses CLI flags through the public commands and rejects unknown or empty options", () => {
    const script = resolve(APP_DIR, "scripts/release/package.ts");

    const runCli = (args: readonly string[]) =>
      spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

    const unknown = runCli(["build", "--mod", "release"]);
    expect(unknown.status).not.toBe(0);
    expect(unknown.stderr).toContain("Unknown option '--mod'");

    const emptyValue = runCli([
      "build",
      "--mode",
      "ephemeral-test",
      "--out",
      join(tmpdir(), "mrstreamer-empty-opt-unused"),
      "--version-code",
      "",
    ]);

    expect(emptyValue.status).not.toBe(0);
    expect(emptyValue.stderr).toContain("Missing value for --version-code");

    const scratch = mkdtempSync(join(tmpdir(), "mrstreamer-android-cli-test-"));

    try {
      const prevPath = join(scratch, "prev.json");
      const nextPath = join(scratch, "next.json");
      const outPath = join(scratch, "report.json");
      const receipt = makeReceipt({ versionCode: 1, versionName: "0.1.0" });
      writeFileSync(prevPath, JSON.stringify(receipt));
      writeFileSync(nextPath, JSON.stringify(receipt));

      const sameVersion = runCli([
        "check-compatibility",
        `--previous=${prevPath}`,
        "--next",
        nextPath,
        "--allow-same-version",
        `--out=${outPath}`,
      ]);

      expect(sameVersion.status).toBe(0);

      const written = JSON.parse(readFileSync(outPath, "utf8")) as {
        readonly compatible: boolean;
        readonly relation: string;
      };

      expect(written.compatible).toBe(true);
      expect(written.relation).toBe("same-version-cross-channel");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("ELF and ZIP 4 KB / 16 KB alignment auditing", () => {
  it("accepts uncompressed 16 KB aligned 64-bit native libraries in APKs and AABs", () => {
    const elf16k = makeElf64(PAGE_SIZE_16K, 0, 0);
    const elfAudit = auditElfBytes(elf16k);
    expect(elfAudit.aligned4k).toBe(true);
    expect(elfAudit.aligned16k).toBe(true);
    expect(elfAudit.machine).toBe("EM_AARCH64");

    const apk = makeZip([
      { name: "lib/arm64-v8a/libhermes.so", data: elf16k, alignDataTo: PAGE_SIZE_16K },
    ]);

    const apkAudit = auditArchiveBufferAlignment(apk, "apk");
    expect(apkAudit.passed4k).toBe(true);
    expect(apkAudit.passed16k).toBe(true);
    expect(apkAudit.issues).toEqual([]);

    const aab = makeZip([
      { name: "base/lib/arm64-v8a/libhermes.so", data: elf16k, compress: true },
    ]);

    const aabAudit = auditArchiveBufferAlignment(aab, "aab");
    expect(aabAudit.passed4k).toBe(true);
    expect(aabAudit.passed16k).toBe(true);
  });

  it("rejects 4 KB-only ELF alignment, compressed APK native libs and misaligned ZIP offsets", () => {
    const elf4k = makeElf64(PAGE_SIZE_4K, 0, 0);

    const apk4kOnly = makeZip([
      { name: "lib/arm64-v8a/liblegacy.so", data: elf4k, alignDataTo: PAGE_SIZE_16K },
    ]);

    const audit4k = auditArchiveBufferAlignment(apk4kOnly, "apk");
    expect(audit4k.passed4k).toBe(true);
    expect(audit4k.passed16k).toBe(false);

    const elf16k = makeElf64(PAGE_SIZE_16K, 0, 0);

    const compressedApk = makeZip([
      { name: "lib/arm64-v8a/libhermes.so", data: elf16k, compress: true },
    ]);

    const compressedAudit = auditArchiveBufferAlignment(compressedApk, "apk");
    expect(compressedAudit.passed4k).toBe(false);
    expect(compressedAudit.passed16k).toBe(false);

    const unalignedApk = makeZip([{ name: "lib/arm64-v8a/libhermes.so", data: elf16k }]);
    const unalignedAudit = auditArchiveBufferAlignment(unalignedApk, "apk");
    expect(unalignedAudit.passed16k).toBe(false);
  });
});

describe("manifest, signature and shipped-bytes audits", () => {
  const validBadging = [
    "package: name='app.mrstreamer.player' versionCode='1' versionName='0.1.0' platformBuildVersionName='17' compileSdkVersion='37'",
    "minSdkVersion:'26'",
    "targetSdkVersion:'36'",
    "uses-permission: name='android.permission.INTERNET'",
    "uses-permission: name='android.permission.FOREGROUND_SERVICE'",
    "uses-permission: name='android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK'",
    "uses-permission: name='android.permission.FOREGROUND_SERVICE_DATA_SYNC'",
    "uses-permission: name='android.permission.POST_NOTIFICATIONS'",
    "uses-permission: name='android.permission.SCHEDULE_EXACT_ALARM'",
    "uses-permission: name='android.permission.RECEIVE_BOOT_COMPLETED'",
  ].join("\n");

  const validXmlTree = [
    "E: manifest (line=1)",
    "  E: application (line=17)",
    "    A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=(type 0x12)0x0",
    "    A: http://schemas.android.com/apk/res/android:fullBackupContent(0x010104eb)=(type 0x12)0x0",
    "    A: http://schemas.android.com/apk/res/android:dataExtractionRules(0x0101063e)=@0x7f120001",
    "    A: http://schemas.android.com/apk/res/android:extractNativeLibs(0x010104ea)=(type 0x12)0x0",
    "    A: http://schemas.android.com/apk/res/android:usesCleartextTraffic(0x010104ec)=(type 0x12)0xffffffff",
    "    E: meta-data (line=18)",
    '      A: http://schemas.android.com/apk/res/android:name(0x01010003)="expo.modules.updates.ENABLED"',
    "      A: http://schemas.android.com/apk/res/android:value(0x01010024)=(type 0x12)0x0",
    "    E: activity (line=27)",
    '      A: http://schemas.android.com/apk/res/android:name(0x01010003)=".MainActivity"',
    "    E: service (line=22)",
    '      A: http://schemas.android.com/apk/res/android:name(0x01010003)="app.mrstreamer.player.PlayerMediaService"',
    "    E: receiver (line=35)",
    '      A: http://schemas.android.com/apk/res/android:name(0x01010003)="app.mrstreamer.reminders.ReminderAlarmReceiver"',
    "    E: receiver (line=36)",
    '      A: http://schemas.android.com/apk/res/android:name(0x01010003)="app.mrstreamer.reminders.ReminderRecoveryReceiver"',
    "    E: receiver (line=37)",
    '      A: http://schemas.android.com/apk/res/android:name(0x01010003)="app.mrstreamer.transfers.TransferAction"',
  ].join("\n");

  it("verifies required production manifest invariants and rejects debuggable or forbidden permissions", () => {
    const ok = parseAapt2ManifestAudit(validBadging, validXmlTree);
    expect(ok.issues).toEqual([]);
    expect(ok.packageId).toBe(ANDROID_PACKAGE_ID);
    expect(ok.debuggable).toBe(false);

    const badBadging = `${validBadging}\nuses-permission: name='android.permission.USE_EXACT_ALARM'`;

    const badXml = validXmlTree.replace(
      "    A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=(type 0x12)0x0",
      "    A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=(type 0x12)0xffffffff\n    A: http://schemas.android.com/apk/res/android:debuggable(0x0101000f)=(type 0x12)0xffffffff",
    );

    const bad = parseAapt2ManifestAudit(badBadging, badXml);
    expect(bad.debuggable).toBe(true);
    expect(bad.allowBackup).toBe(true);
    expect(bad.forbiddenPermissionsPresent).toContain("android.permission.USE_EXACT_ALARM");
    expect(bad.issues.length).toBeGreaterThanOrEqual(3);
  });

  it("parses apksigner and keytool certificates and detects the committed debug keystore", () => {
    const digest = createHash("sha256").update("test-cert").digest("hex");
    const sha1 = createHash("sha1").update("test-cert").digest("hex");

    const signedOut = [
      "Verifies",
      "Verified using v1 scheme (JAR signing): false",
      "Verified using v2 scheme (APK Signature Scheme v2): true",
      "Verified using v3 scheme (APK Signature Scheme v3): true",
      "Verified using v3.1 scheme (APK Signature Scheme v3.1): false",
      "Verified using v4 scheme (APK Signature Scheme v4): false",
      "Signer #1 certificate DN: CN=Mr Streamer Ephemeral Test, O=Test",
      `Signer #1 certificate SHA-256 digest: ${digest}`,
      `Signer #1 certificate SHA-1 digest: ${sha1}`,
      "Signer #1 key algorithm: RSA",
      "Signer #1 key size (bits): 3072",
    ].join("\n");

    const parsed = parseApksignerOutput(signedOut, "", 0);
    expect(parsed.verified).toBe(true);
    expect(parsed.v2).toBe(true);
    expect(parsed.v3).toBe(true);
    expect(parsed.certificates[0]?.isDebugCertificate).toBe(false);

    const v3SignedOut = signedOut.replaceAll("Signer #1", "V3.0 Signer:");
    const parsedV3 = parseApksignerOutput(v3SignedOut, "", 0);
    expect(parsedV3.verified).toBe(true);
    expect(parsedV3.certificates[0]?.sha256).toBe(digest);

    const rotatedSignedOut = signedOut.replaceAll(
      "Signer #1",
      "Signer (minSdkVersion=33, maxSdkVersion=2147483647)",
    );

    const parsedRotated = parseApksignerOutput(rotatedSignedOut, "", 0);
    expect(parsedRotated.verified).toBe(true);
    expect(parsedRotated.signed).toBe(true);
    expect(parsedRotated.certificates[0]?.sha256).toBe(digest);
    expect(parsedRotated.certificates[0]?.keyAlgorithm).toBe("RSA-3072");

    const debugOut = signedOut.replace(digest, KNOWN_DEBUG_CERT_SHA256);
    const parsedDebug = parseApksignerOutput(debugOut, "", 0);
    expect(parsedDebug.certificates[0]?.isDebugCertificate).toBe(true);

    const colonSha256 = KNOWN_DEBUG_CERT_SHA256.match(/../g)!.join(":").toUpperCase();
    const colonSha1 = sha1.match(/../g)!.join(":").toUpperCase();

    const keytoolOut = [
      "Signer #1:",
      "Owner: CN=Android Debug, O=Android",
      "Issuer: CN=Android Debug, O=Android",
      `SHA1: ${colonSha1}`,
      `SHA256: ${colonSha256}`,
      "Subject Public Key Algorithm: 2048-bit RSA key",
    ].join("\n");

    const jarCerts = parseKeytoolJarCerts(keytoolOut);
    expect(jarCerts).toHaveLength(1);
    expect(jarCerts[0]?.isDebugCertificate).toBe(true);
  });

  it("distinguishes real unsigned verdicts from apksigner, jarsigner, keytool and zipalign tool failures", () => {
    const unsigned = parseApksignerOutput(
      "",
      "DOES NOT VERIFY\nERROR: Missing META-INF/MANIFEST.MF\n",
      1,
    );

    expect(unsigned.signed).toBe(false);
    expect(unsigned.verified).toBe(false);

    const tampered = parseApksignerOutput(
      "",
      "DOES NOT VERIFY\nERROR: APK Signature Scheme v2 signer #1: digest mismatch\n",
      1,
    );

    expect(tampered.signed).toBe(true);
    expect(tampered.verified).toBe(false);

    const v1OnlySdk36 = parseApksignerOutput(
      "",
      "DOES NOT VERIFY\nERROR: Target SDK version 36 requires a minimum of signature scheme v2; the APK is not signed with this or a later signature scheme\n",
      1,
    );

    expect(v1OnlySdk36.signed).toBe(true);
    expect(v1OnlySdk36.verified).toBe(false);

    const partiallySigned = parseApksignerOutput(
      "",
      "DOES NOT VERIFY\nERROR: classes2.dex entry not signed\n",
      1,
    );

    expect(partiallySigned.signed).toBe(true);
    expect(partiallySigned.verified).toBe(false);

    expect(() =>
      parseApksignerOutput("", "DOES NOT VERIFY\nERROR: Missing META-INF/MANIFEST.MF\n", 2),
    ).toThrow(/apksigner/i);

    expect(() =>
      parseApksignerOutput(
        "",
        'DOES NOT VERIFY\nException in thread "main" java.lang.RuntimeException: Missing META-INF/MANIFEST.MF\n',
        1,
      ),
    ).toThrow(/apksigner|Exception in thread/i);

    expect(() =>
      parseApksignerOutput(
        "",
        "/opt/android/build-tools/37.0.0/apksigner: line 84: exec: java: not found\n",
        127,
      ),
    ).toThrow(/apksigner|java: not found/i);

    expect(() =>
      parseApksignerOutput("", "Error: Unable to access jarfile apksigner.jar\n", 1),
    ).toThrow(/apksigner/i);

    expect(() => parseApksignerOutput("", "", 0)).toThrow(/apksigner|Verifies/i);

    const scratch = mkdtempSync(join(tmpdir(), "mrstreamer-inspect-tool-fail-"));

    try {
      const dummyApk = join(scratch, "app.apk");
      writeFileSync(dummyApk, makeZip([]));

      const signedAab = join(scratch, "signed.aab");
      writeFileSync(
        signedAab,
        makeZip([{ name: "META-INF/CERT.RSA", data: Buffer.from("pkcs7-stub") }]),
      );

      const fail127 = join(scratch, "fail-127.sh");
      writeFileSync(fail127, "#!/usr/bin/env bash\necho 'exec: java: not found' >&2\nexit 127\n", {
        mode: 0o755,
      });

      const fail1 = join(scratch, "fail-1.sh");
      writeFileSync(fail1, "#!/usr/bin/env bash\necho 'Verification FAILED' >&2\nexit 1\n", {
        mode: 0o755,
      });

      const jvmBroken = join(scratch, "jvm-broken.sh");
      writeFileSync(
        jvmBroken,
        "#!/usr/bin/env bash\necho 'Error: could not open jvm.cfg' >&2\nexit 1\n",
        { mode: 0o755 },
      );

      const tamperedJarsigner = join(scratch, "tampered-jarsigner.sh");
      writeFileSync(
        tamperedJarsigner,
        "#!/usr/bin/env bash\necho 'jarsigner: java.lang.SecurityException: SHA-256 digest error'\nexit 1\n",
        { mode: 0o755 },
      );

      const certErrorKeytool = join(scratch, "cert-error-keytool.sh");
      writeFileSync(
        certErrorKeytool,
        "#!/usr/bin/env bash\necho 'keytool error: java.security.cert.CertificateException: invalid cert'\nexit 1\n",
        { mode: 0o755 },
      );

      const unreadableZipalign = join(scratch, "unreadable-zipalign.sh");
      writeFileSync(
        unreadableZipalign,
        "#!/usr/bin/env bash\necho \"Unable to open 'app.apk' for verification\" >&2\nexit 1\n",
        { mode: 0o755 },
      );

      const missingTools: AndroidSdkTools = {
        androidHome: scratch,
        buildToolsVersion: "37.0.0",
        aapt2: join(scratch, "missing-aapt2"),
        apksigner: join(scratch, "missing-apksigner"),
        zipalign: join(scratch, "missing-zipalign"),
        keytool: join(scratch, "missing-keytool"),
        jarsigner: join(scratch, "missing-jarsigner"),
      };

      expect(() => inspectApkSignature(dummyApk, missingTools)).toThrow(/apksigner/i);
      expect(() => inspectAabSignature(signedAab, missingTools)).toThrow(/jarsigner/i);
      expect(() => checkZipalign16k(dummyApk, missingTools)).toThrow(/zipalign/i);

      expect(() => inspectApkSignature(dummyApk, { ...missingTools, apksigner: fail127 })).toThrow(
        /apksigner|java: not found/i,
      );

      const okJarsigner = join(scratch, "ok-jarsigner.sh");
      writeFileSync(okJarsigner, "#!/usr/bin/env bash\necho 'jar verified.'\nexit 0\n", {
        mode: 0o755,
      });

      expect(() => inspectAabSignature(signedAab, { ...missingTools, jarsigner: fail127 })).toThrow(
        /jarsigner|java: not found/i,
      );

      expect(() =>
        inspectAabSignature(signedAab, {
          ...missingTools,
          jarsigner: jvmBroken,
          keytool: jvmBroken,
        }),
      ).toThrow(/jarsigner.*jvm\.cfg/i);

      expect(() =>
        inspectAabSignature(signedAab, {
          ...missingTools,
          jarsigner: tamperedJarsigner,
          keytool: jvmBroken,
        }),
      ).toThrow(/keytool.*jvm\.cfg/i);

      expect(() =>
        inspectAabSignature(signedAab, {
          ...missingTools,
          jarsigner: okJarsigner,
          keytool: fail1,
        }),
      ).toThrow(/keytool/i);

      const tamperedAab = inspectAabSignature(signedAab, {
        ...missingTools,
        jarsigner: tamperedJarsigner,
        keytool: certErrorKeytool,
      });

      expect(tamperedAab.signed).toBe(true);
      expect(tamperedAab.verified).toBe(false);

      expect(checkZipalign16k(dummyApk, { ...missingTools, zipalign: fail1 })).toBe(false);

      expect(() =>
        checkZipalign16k(dummyApk, { ...missingTools, zipalign: unreadableZipalign }),
      ).toThrow(/zipalign.*Unable to open/i);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("fails package.ts verify on an unsigned candidate when apksigner cannot run java, and passes on a genuine unsigned verdict", () => {
    const scratch = mkdtempSync(join(tmpdir(), "mrstreamer-verify-apksigner-"));

    try {
      const sdkDir = join(scratch, "sdk");
      const btDir = join(sdkDir, "build-tools", "37.0.0");
      const candidateDir = join(scratch, "candidate");
      mkdirSync(btDir, { recursive: true });
      mkdirSync(candidateDir, { recursive: true });

      const elf16k = makeElf64(PAGE_SIZE_16K, 0, 0);

      const apkBytes = makeZip([
        { name: "lib/arm64-v8a/libhermes.so", data: elf16k, alignDataTo: PAGE_SIZE_16K },
        {
          name: "assets/index.android.bundle",
          data: Buffer.from("hermes-release-bytes https://mrstreamer.app/privacy GPL-3.0-only"),
        },
        {
          name: "res/xml/data_extraction_rules.xml",
          data: Buffer.from("<data-extraction-rules/>"),
        },
      ]);

      const aabBytes = makeZip([
        { name: "base/lib/arm64-v8a/libhermes.so", data: elf16k, compress: true },
        {
          name: "base/assets/index.android.bundle",
          data: Buffer.from("hermes-release-bytes https://mrstreamer.app/privacy GPL-3.0-only"),
        },
        {
          name: "base/res/xml/data_extraction_rules.xml",
          data: Buffer.from("<data-extraction-rules/>"),
        },
      ]);

      const apksBytes = makeZip([{ name: "splits/base-arm64_v8a.apk", data: apkBytes }]);

      const apkPath = join(candidateDir, "mr-streamer.apk");
      const aabPath = join(candidateDir, "mr-streamer.aab");
      const apksPath = join(candidateDir, "mr-streamer.apks");
      writeFileSync(apkPath, apkBytes);
      writeFileSync(aabPath, aabBytes);
      writeFileSync(apksPath, apksBytes);

      const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
      const receipt = makeReceipt({ signingClass: "unsigned" });

      const unsignedReceipt = {
        ...receipt,
        toolchain: {
          ...receipt.toolchain,
          configuredAbis: ["arm64-v8a"],
        },
        artifacts: {
          ...receipt.artifacts,
          aab: {
            ...receipt.artifacts.aab,
            bytes: aabBytes.length,
            sha256: sha(aabBytes),
            abis: ["arm64-v8a"],
            libraryCount: 1,
          },
          directApk: {
            ...receipt.artifacts.directApk,
            bytes: apkBytes.length,
            sha256: sha(apkBytes),
            abis: ["arm64-v8a"],
            libraryCount: 1,
          },
          bundleSplitsArchive: {
            ...receipt.artifacts.bundleSplitsArchive,
            bytes: apksBytes.length,
            sha256: sha(apksBytes),
            splitCount: 1,
          },
        },
      };

      const receiptText = JSON.stringify(unsignedReceipt, null, 2) + "\n";
      const receiptPath = join(candidateDir, "receipt.json");
      writeFileSync(receiptPath, receiptText);

      const sums = [
        `${sha(aabBytes)}  mr-streamer.aab`,
        `${sha(apkBytes)}  mr-streamer.apk`,
        `${sha(apksBytes)}  mr-streamer.apks`,
        `${sha(Buffer.from(receiptText, "utf8"))}  receipt.json`,
      ].join("\n");

      writeFileSync(join(candidateDir, "SHA256SUMS.txt"), sums + "\n");

      const badgingFile = join(scratch, "badging.txt");
      const manifestXmlFile = join(scratch, "manifest.xmltree");
      const resourcesFile = join(scratch, "resources.txt");
      const rulesXmlFile = join(scratch, "rules.xmltree");
      writeFileSync(badgingFile, validBadging + "\n");
      writeFileSync(manifestXmlFile, validXmlTree + "\n");
      writeFileSync(
        resourcesFile,
        "resource 0x7f120001 xml/data_extraction_rules\n  () (file) res/xml/data_extraction_rules.xml\n",
      );
      writeFileSync(
        rulesXmlFile,
        "E: data-extraction-rules\n  E: cloud-backup\n  E: device-transfer\n",
      );

      writeFileSync(
        join(btDir, "aapt2"),
        `#!/usr/bin/env bash
case "$1 $2" in
  "dump badging") cat "${badgingFile}" ;;
  "dump resources") cat "${resourcesFile}" ;;
  "dump xmltree")
    if [[ "$5" == "AndroidManifest.xml" ]]; then
      cat "${manifestXmlFile}"
    else
      cat "${rulesXmlFile}"
    fi
    ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );

      writeFileSync(join(btDir, "zipalign"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });

      const apksignerPath = join(btDir, "apksigner");
      const script = resolve(APP_DIR, "scripts/release/package.ts");
      const env = { ...process.env, ANDROID_HOME: sdkDir, ANDROID_SDK_ROOT: sdkDir };

      // Tool failure (missing java on PATH): verify must fail instead of recording unsigned.
      writeFileSync(
        apksignerPath,
        "#!/usr/bin/env bash\necho 'apksigner: line 84: exec: java: not found' >&2\nexit 127\n",
        { mode: 0o755 },
      );

      const brokenRun = spawnSync(process.execPath, [script, "verify", "--dir", candidateDir], {
        encoding: "utf8",
        env,
      });

      expect(brokenRun.status).not.toBe(0);
      expect(brokenRun.stdout).not.toContain('"status": "verified"');
      expect(brokenRun.stderr).toMatch(/apksigner|java: not found/i);

      // Genuine apksigner unsigned verdict: verify succeeds.
      writeFileSync(
        apksignerPath,
        "#!/usr/bin/env bash\necho 'DOES NOT VERIFY' >&2\necho 'ERROR: Missing META-INF/MANIFEST.MF' >&2\nexit 1\n",
        { mode: 0o755 },
      );

      const unsignedRun = spawnSync(process.execPath, [script, "verify", "--dir", candidateDir], {
        encoding: "utf8",
        env,
      });

      expect(unsignedRun.status).toBe(0);
      expect(unsignedRun.stdout).toContain('"status": "verified"');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("rejects leaked fixtures, secrets, keystores and Play dependency blocks in shipped bytes", () => {
    const cleanApk = makeZip([
      {
        name: "assets/index.android.bundle",
        data: Buffer.from("hermes-release-bytes https://mrstreamer.app/privacy GPL-3.0-only"),
      },
      { name: "res/xml/data_extraction_rules.xml", data: Buffer.from("<data-extraction-rules/>") },
    ]);

    const cleanAudit = auditShippedBytesBuffer(cleanApk, "apk", APP_DIR, REPO_ROOT);
    expect(cleanAudit.issues).toEqual([]);
    expect(cleanAudit.passed).toBe(true);

    const nullRulesAudit = auditShippedBytesBuffer(cleanApk, "apk", APP_DIR, REPO_ROOT, null);
    expect(nullRulesAudit.passed).toBe(false);
    expect(nullRulesAudit.hasDataExtractionRulesXml).toBe(false);

    const missingNoticeApk = makeZip([
      { name: "assets/index.android.bundle", data: Buffer.from("hermes-release-bytes") },
      { name: "res/xml/data_extraction_rules.xml", data: Buffer.from("<data-extraction-rules/>") },
    ]);

    const missingNoticeAudit = auditShippedBytesBuffer(missingNoticeApk, "apk", APP_DIR, REPO_ROOT);
    expect(missingNoticeAudit.passed).toBe(false);

    const taintedAab = makeZip([
      {
        name: "base/assets/index.android.bundle",
        data: Buffer.from("phx_leakedpersonalkey http://127.0.0.1:8787/i/v0/e/ example.invalid"),
      },
      {
        name: "base/res/xml/data_extraction_rules.xml",
        data: Buffer.from("<data-extraction-rules/>"),
      },
      {
        name: "BUNDLE-METADATA/com.android.tools.build.libraries/dependencies.pb",
        data: Buffer.from("encrypted-deps"),
      },
      { name: "base/assets/secret.keystore", data: Buffer.from("ks") },
    ]);

    const taintedAudit = auditShippedBytesBuffer(taintedAab, "aab", APP_DIR, REPO_ROOT);
    expect(taintedAudit.passed).toBe(false);
    expect(taintedAudit.hasPlayDependenciesMetadata).toBe(true);
    expect(taintedAudit.forbiddenEntries).toContain("keystore-file:base/assets/secret.keystore");
    expect(taintedAudit.forbiddenStrings).toContain("posthog-personal-key");
    expect(taintedAudit.forbiddenStrings).toContain("loopback-analytics-url");
    expect(taintedAudit.forbiddenStrings).toContain("synthetic-invalid-host");
  });
});

describe("certificate lineage and update compatibility", () => {
  it("refuses conflicting test and production claims in a candidate receipt", () => {
    const test = makeReceipt({});
    expect(AndroidReleaseReceipt.allows({ ...test, distributionReady: true })).toBe(false);
    expect(AndroidReleaseReceipt.allows({ ...test, testOnly: false })).toBe(false);
    const unsigned = makeReceipt({ signingClass: "unsigned" });
    expect(
      AndroidReleaseReceipt.allows({
        ...unsigned,
        signing: { ...unsigned.signing, gradleMode: "release" },
      }),
    ).toBe(false);
  });

  it("keeps a release with unconfirmed distribution steps out of the eligible pair", () => {
    const previous = makeReceipt({ signingClass: "release", distributionReady: true });
    const next = makeReceipt({ signingClass: "release", versionCode: 2 });
    expect(evaluateUpdateCompatibility(previous, next)).toMatchObject({
      compatible: true,
      productionDistributionEligible: false,
    });
    expect(
      AndroidReleaseReceipt.allows({
        ...next,
        distributionReady: true,
        ownerGates: [
          { id: "public-release-authority", status: "pending-owner", summary: "Await approval" },
        ],
      }),
    ).toBe(false);
  });

  it("refuses a disposable signing key even when the receipt calls it a release", () => {
    const release = makeReceipt({ signingClass: "release" });
    const testName = "CN=Mr Streamer Ephemeral Test (aabbcc), OU=Non-Production Verification";

    for (const cert of [
      release.signing.directApk.certificates[0]!,
      release.signing.aabUpload.certificates[0]!,
      release.artifacts.bundleSplitsArchive.splits[0]!.signature.certificates[0]!,
    ]) {
      const original = cert.subjectDn;
      cert.subjectDn = testName;
      expect(AndroidReleaseReceipt.allows(release)).toBe(false);
      cert.subjectDn = original;
    }
  });

  it("accepts matching signing lineage upgrades and verified v3 key rotation", () => {
    const v1 = makeReceipt({
      versionCode: 1,
      versionName: "0.1.0",
      signingClass: "ephemeral-test",
    });

    const v2 = makeReceipt({
      versionCode: 2,
      versionName: "0.1.1",
      signingClass: "ephemeral-test",
    });

    const report = evaluateUpdateCompatibility(v1, v2);
    expect(report.compatible).toBe(true);
    expect(report.productionDistributionEligible).toBe(false);

    const rotatedKey = "c".repeat(64);

    const v2Rotated = makeReceipt({
      versionCode: 2,
      versionName: "0.1.1",
      signingClass: "release",
      distributionReady: true,
      directCert: rotatedKey,
      splitCert: rotatedKey,
      uploadCert: "d".repeat(64),
      lineage: ["a".repeat(64), rotatedKey],
    });

    const v1Release = makeReceipt({
      versionCode: 1,
      versionName: "0.1.0",
      signingClass: "release",
      distributionReady: true,
      uploadCert: "d".repeat(64),
    });

    const rotatedReport = evaluateUpdateCompatibility(v1Release, v2Rotated);
    expect(rotatedReport.compatible).toBe(true);
    expect(rotatedReport.productionDistributionEligible).toBe(true);

    const reversedLineage = makeReceipt({
      versionCode: 2,
      versionName: "0.1.1",
      signingClass: "release",
      directCert: rotatedKey,
      splitCert: rotatedKey,
      uploadCert: "d".repeat(64),
      lineage: [rotatedKey, "a".repeat(64)],
    });

    expect(evaluateUpdateCompatibility(v1Release, reversedLineage).compatible).toBe(false);
  });

  it("refuses downgrades, mismatched signing keys, Play/direct split divergence, unsigned and debug builds", () => {
    const v2 = makeReceipt({ versionCode: 2 });
    const v1 = makeReceipt({ versionCode: 1 });
    expect(evaluateUpdateCompatibility(v2, v1).compatible).toBe(false);

    const mismatchedKey = makeReceipt({
      versionCode: 2,
      directCert: "f".repeat(64),
      splitCert: "f".repeat(64),
    });

    const mismatchReport = evaluateUpdateCompatibility(v1, mismatchedKey);
    expect(mismatchReport.compatible).toBe(false);
    expect(
      mismatchReport.failures.some((line) => line.includes("INSTALL_FAILED_UPDATE_INCOMPATIBLE")),
    ).toBe(true);

    const splitDivergence = makeReceipt({
      versionCode: 2,
      directCert: "a".repeat(64),
      splitCert: "e".repeat(64),
    });

    expect(evaluateUpdateCompatibility(v1, splitDivergence).compatible).toBe(false);

    const unsignedNext = makeReceipt({ versionCode: 2, signingClass: "unsigned" });
    expect(evaluateUpdateCompatibility(v1, unsignedNext).compatible).toBe(false);

    const debugNext = makeReceipt({ versionCode: 2, isDebug: true });
    expect(evaluateUpdateCompatibility(v1, debugNext).compatible).toBe(false);
  });
});

describe("Android packaging CI workflow safety", () => {
  it("keeps android-packaging.yml strictly read-only, secretless and non-publishing", () => {
    const raw = readFileSync(resolve(REPO_ROOT, ".github/workflows/android-packaging.yml"), "utf8");

    const workflow = parse(raw) as {
      readonly permissions?: { readonly contents?: string };
      readonly jobs: Record<string, { readonly permissions?: Record<string, string> }>;
    };

    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(raw).not.toMatch(/\bsecrets\./);
    expect(raw).not.toMatch(/\bgh\s+release\b/i);
    expect(raw).not.toMatch(/play\.googleapis\.com/i);

    for (const job of Object.values(workflow.jobs)) {
      expect(job.permissions).toBeUndefined();
    }
  });
});
