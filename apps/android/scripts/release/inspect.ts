// Shipped-bytes inspector for Android APKs, Play AABs and bundle-generated split APKs.
// Inspects merged manifests, APK/AAB signatures, 4 KB/16 KB native/ZIP alignment, notices,
// privacy/Data safety invariants and absence of proof fixtures or secret material.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANDROID_PACKAGE_ID,
  type AabSignatureSummary,
  type ApkSignatureSummary,
  type CertificateIdentity,
  type ManifestAuditSummary,
  type ShippedBytesAuditSummary,
  type SplitArtifactSummary,
} from "./compatibility.ts";
import {
  auditArchiveAlignment,
  auditArchiveBufferAlignment,
  extractZipEntry,
  readZipEntries,
} from "./elf-alignment.ts";

/** SHA-256 fingerprint of React Native's public committed `android/app/debug.keystore`. */
export const KNOWN_DEBUG_CERT_SHA256 =
  "fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c";

export const EXPECTED_PRIVACY_POLICY_URL = "https://mrstreamer.app/privacy";

export const FORBIDDEN_PERMISSIONS: readonly string[] = [
  "android.permission.USE_EXACT_ALARM",
  "android.permission.SYSTEM_ALERT_WINDOW",
  "android.permission.READ_EXTERNAL_STORAGE",
  "android.permission.WRITE_EXTERNAL_STORAGE",
  "android.permission.VIBRATE",
];

export const REQUIRED_PERMISSIONS: readonly string[] = [
  "android.permission.INTERNET",
  "android.permission.FOREGROUND_SERVICE",
  "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK",
  "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
  "android.permission.POST_NOTIFICATIONS",
  "android.permission.SCHEDULE_EXACT_ALARM",
  "android.permission.RECEIVE_BOOT_COMPLETED",
];

export const REQUIRED_COMPONENTS: readonly string[] = [
  "app.mrstreamer.player.MainActivity",
  "app.mrstreamer.player.PlayerMediaService",
  "app.mrstreamer.reminders.ReminderAlarmReceiver",
  "app.mrstreamer.reminders.ReminderRecoveryReceiver",
  "app.mrstreamer.transfers.TransferAction",
];

const FORBIDDEN_PROPRIETARY_SDKS: readonly RegExp[] = [
  /com\.google\.android\.gms:play-services-cast/i,
  /com\.google\.android\.gms:play-services-ads/i,
  /com\.google\.firebase:/i,
  /com\.crashlytics\./i,
];

const FORBIDDEN_ARCHIVE_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] =
  [
    { label: "keystore-file", pattern: /\.(keystore|jks|p12|pfx|pem|key)$/i },
    { label: "dotenv-file", pattern: /(^|\/)\.env($|\.)/i },
    { label: "local-scratch", pattern: /(^|\/)\.local\//i },
    {
      label: "test-fixture-asset",
      pattern: /(^|\/)(assets\/)?(fixtures?|__tests__|fake-provider)\//i,
    },
  ];

const FORBIDDEN_BUNDLE_STRINGS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: "private-key-pem", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "posthog-personal-key", pattern: /\bphx_[A-Za-z0-9_-]{8,}\b/ },
  { label: "loopback-analytics-url", pattern: /http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+\/i\/v0\/e\// },
  { label: "synthetic-invalid-host", pattern: /\bexample\.invalid\b/ },
  { label: "fake-provider-credential", pattern: /\bfake-password\b/ },
  { label: "keystore-password-env", pattern: /MR_STREAMER_ANDROID_KEYSTORE_PASSWORD/ },
  { label: "key-password-env", pattern: /MR_STREAMER_ANDROID_KEY_PASSWORD/ },
];

export interface AndroidSdkTools {
  readonly androidHome: string;
  readonly buildToolsVersion: string;
  readonly aapt2: string;
  readonly apksigner: string;
  readonly zipalign: string;
  readonly keytool: string;
  readonly jarsigner: string;
}

export function sha256Buffer(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256File(filePath: string): string {
  return sha256Buffer(readFileSync(filePath));
}

/** Discovers installed Android build-tools and JDK signing verification utilities. */
export function findAndroidSdkTools(): AndroidSdkTools {
  const androidHome = process.env["ANDROID_HOME"] || process.env["ANDROID_SDK_ROOT"] || "";

  if (!androidHome || !existsSync(androidHome)) {
    throw new Error("ANDROID_HOME (or ANDROID_SDK_ROOT) is not set to an existing Android SDK.");
  }

  const buildToolsRoot = join(androidHome, "build-tools");

  if (!existsSync(buildToolsRoot)) {
    throw new Error(`Android build-tools directory not found under ${androidHome}.`);
  }

  const versions = readdirSync(buildToolsRoot)
    .filter((entry) => /^\d/.test(entry) && existsSync(join(buildToolsRoot, entry, "apksigner")))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));

  const buildToolsVersion = versions.at(-1);

  if (!buildToolsVersion) {
    throw new Error(`No Android build-tools with apksigner found under ${buildToolsRoot}.`);
  }

  const btDir = join(buildToolsRoot, buildToolsVersion);
  const javaHome = process.env["JAVA_HOME"] || "";

  const keytool =
    javaHome && existsSync(join(javaHome, "bin/keytool"))
      ? join(javaHome, "bin/keytool")
      : "keytool";

  const jarsigner =
    javaHome && existsSync(join(javaHome, "bin/jarsigner"))
      ? join(javaHome, "bin/jarsigner")
      : "jarsigner";

  return {
    androidHome,
    buildToolsVersion,
    aapt2: join(btDir, "aapt2"),
    apksigner: join(btDir, "apksigner"),
    zipalign: join(btDir, "zipalign"),
    keytool,
    jarsigner,
  };
}

export function isDebugCertificate(sha256: string, subjectDn: string): boolean {
  return (
    sha256.toLowerCase() === KNOWN_DEBUG_CERT_SHA256 || /\bCN=Android Debug\b/i.test(subjectDn)
  );
}

interface XmlTreeNode {
  readonly tag: string;
  readonly attrs: Map<string, string>;
}

/** Parses `aapt2 dump xmltree` line-by-line so attributes remain scoped to their owning element. */
function parseXmlTreeElements(xmlTree: string): XmlTreeNode[] {
  const nodes: XmlTreeNode[] = [];

  let current: {
    readonly tag: string;
    readonly indent: number;
    readonly attrs: Map<string, string>;
  } | null = null;

  for (const line of xmlTree.split("\n")) {
    const elemMatch = /^(\s*)E:\s+([A-Za-z0-9_.:-]+)\b/.exec(line);

    if (elemMatch) {
      current = {
        tag: elemMatch[2] ?? "",
        indent: (elemMatch[1] ?? "").length,
        attrs: new Map<string, string>(),
      };

      nodes.push({ tag: current.tag, attrs: current.attrs });
      continue;
    }

    if (!current) continue;

    const attrMatch =
      /^(\s*)A:\s+(?:http:\/\/schemas\.android\.com\/apk\/res\/android:)?([A-Za-z0-9_.:-]+)(?:\([^)]+\))?=(.+)$/.exec(
        line,
      );

    if (attrMatch && (attrMatch[1] ?? "").length > current.indent) {
      const name = attrMatch[2];
      const rawValue = (attrMatch[3] ?? "").trim();

      if (name) current.attrs.set(name, rawValue);
    }
  }

  return nodes;
}

function unquoteXmlAttr(raw: string | undefined): string | null {
  if (!raw) return null;
  const quoted = /^"([^"]*)"/.exec(raw);

  return quoted ? (quoted[1] ?? "") : raw;
}

/** Parses `aapt2 dump badging` and `aapt2 dump xmltree --file AndroidManifest.xml` output. */
export function parseAapt2ManifestAudit(badging: string, xmlTree: string): ManifestAuditSummary {
  const pkgMatch = /package:\s+name='([^']+)'\s+versionCode='(\d+)'\s+versionName='([^']*)'/.exec(
    badging,
  );

  if (!pkgMatch) {
    throw new Error("Could not parse package identity from aapt2 dump badging.");
  }

  const packageId = pkgMatch[1] ?? "";
  const versionCode = Number.parseInt(pkgMatch[2] ?? "0", 10);
  const versionName = pkgMatch[3] ?? "";

  const compileMatch = /compileSdkVersion='(\d+)'/.exec(badging);
  const minMatch = /(?:minSdkVersion|sdkVersion):'(\d+)'/.exec(badging);
  const targetMatch = /targetSdkVersion:'(\d+)'/.exec(badging);

  const minSdkVersion = Number.parseInt(minMatch?.[1] ?? "0", 10);
  const targetSdkVersion = Number.parseInt(targetMatch?.[1] ?? "0", 10);
  const compileSdkVersion = Number.parseInt(compileMatch?.[1] ?? "0", 10);

  const nodes = parseXmlTreeElements(xmlTree);
  const permissionSet = new Set<string>();

  for (const match of badging.matchAll(/uses-permission:\s+name='([^']+)'/g)) {
    const name = match[1];

    if (name) permissionSet.add(name);
  }

  for (const node of nodes) {
    if (node.tag === "uses-permission") {
      const name = unquoteXmlAttr(node.attrs.get("name"));

      if (name) permissionSet.add(name);
    }
  }

  const permissions = [...permissionSet].sort();
  const applicationNode = nodes.find((node) => node.tag === "application");

  const applicationAttr = (attrName: string): string | null =>
    applicationNode?.attrs.get(attrName) ?? null;

  const parseBoolAttr = (raw: string | null, fallback: boolean): boolean => {
    if (raw === null) return fallback;

    return /(?:^|\))0xffffffff\b|\btrue\b/i.test(raw);
  };

  const debuggable = parseBoolAttr(applicationAttr("debuggable"), false);
  const allowBackup = parseBoolAttr(applicationAttr("allowBackup"), true);
  const fullBackupRaw = applicationAttr("fullBackupContent");
  const fullBackupContentFalse = fullBackupRaw !== null && !parseBoolAttr(fullBackupRaw, true);
  const hasDataExtractionRules = applicationAttr("dataExtractionRules") !== null;
  const extractNativeRaw = applicationAttr("extractNativeLibs");

  const extractNativeLibs =
    extractNativeRaw === null ? null : parseBoolAttr(extractNativeRaw, true);

  const usesCleartextTraffic = parseBoolAttr(applicationAttr("usesCleartextTraffic"), false);

  const updatesMeta = nodes.find(
    (node) =>
      node.tag === "meta-data" &&
      unquoteXmlAttr(node.attrs.get("name")) === "expo.modules.updates.ENABLED",
  );

  const expoUpdatesEnabled = updatesMeta
    ? parseBoolAttr(updatesMeta.attrs.get("value") ?? null, false)
    : false;

  const declaredComponents = new Set<string>();

  for (const node of nodes) {
    if (node.tag === "activity" || node.tag === "service" || node.tag === "receiver") {
      const name = unquoteXmlAttr(node.attrs.get("name"));

      if (name) {
        declaredComponents.add(name.startsWith(".") ? `${packageId}${name}` : name);
      }
    }
  }

  const forbiddenPermissionsPresent = FORBIDDEN_PERMISSIONS.filter((perm) =>
    permissionSet.has(perm),
  );

  const requiredComponentsPresent = REQUIRED_COMPONENTS.filter((component) =>
    declaredComponents.has(component),
  );

  const missingRequiredComponents = REQUIRED_COMPONENTS.filter(
    (component) => !declaredComponents.has(component),
  );

  const missingPermissions = REQUIRED_PERMISSIONS.filter((perm) => !permissionSet.has(perm));

  const issues: string[] = [];

  if (packageId !== ANDROID_PACKAGE_ID) {
    issues.push(`Expected packageId ${ANDROID_PACKAGE_ID}, found ${packageId}.`);
  }

  if (debuggable) {
    issues.push("Merged manifest marks android:debuggable=true in release build.");
  }

  if (allowBackup) {
    issues.push("Merged manifest allows Android backup (expected android:allowBackup=false).");
  }

  if (!fullBackupContentFalse) {
    issues.push("Merged manifest does not set android:fullBackupContent=false.");
  }

  if (!hasDataExtractionRules) {
    issues.push("Merged manifest is missing android:dataExtractionRules.");
  }

  if (extractNativeLibs === true) {
    issues.push(
      "Merged manifest sets android:extractNativeLibs=true; expected uncompressed 16 KB libs.",
    );
  }

  if (expoUpdatesEnabled) {
    issues.push("Merged manifest enables expo.modules.updates; expected disabled.");
  }

  if (forbiddenPermissionsPresent.length > 0) {
    issues.push(`Forbidden permissions present: ${forbiddenPermissionsPresent.join(", ")}.`);
  }

  if (missingPermissions.length > 0) {
    issues.push(`Required permissions missing: ${missingPermissions.join(", ")}.`);
  }

  if (missingRequiredComponents.length > 0) {
    issues.push(`Required components missing: ${missingRequiredComponents.join(", ")}.`);
  }

  return {
    packageId,
    versionCode,
    versionName,
    minSdkVersion,
    targetSdkVersion,
    compileSdkVersion,
    debuggable,
    allowBackup,
    fullBackupContentFalse,
    hasDataExtractionRules,
    extractNativeLibs,
    usesCleartextTraffic,
    expoUpdatesEnabled,
    permissions,
    forbiddenPermissionsPresent,
    requiredComponentsPresent,
    missingRequiredComponents,
    issues,
  };
}

export function inspectApkManifest(apkPath: string, tools: AndroidSdkTools): ManifestAuditSummary {
  const badging = execFileSync(tools.aapt2, ["dump", "badging", apkPath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  const xmlTree = execFileSync(
    tools.aapt2,
    ["dump", "xmltree", apkPath, "--file", "AndroidManifest.xml"],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );

  return parseAapt2ManifestAudit(badging, xmlTree);
}

function assertToolSpawned(
  toolName: string,
  executable: string,
  result: SpawnSyncReturns<string>,
  target: string,
): number {
  if (result.error) {
    throw new Error(`Failed to execute ${toolName} (${executable}): ${result.error.message}`, {
      cause: result.error,
    });
  }

  if (result.signal) {
    throw new Error(
      `${toolName} terminated by signal ${result.signal} while inspecting ${target}.`,
    );
  }

  if (result.status === null) {
    throw new Error(`${toolName} exited without a status code while inspecting ${target}.`);
  }

  if (result.status === 126 || result.status === 127) {
    const detail = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim() || "(no output)";

    throw new Error(
      `${toolName} failed to execute (exit ${result.status}) while inspecting ${target}: ${detail}`,
    );
  }

  return result.status;
}

/** Parses `apksigner verify --verbose --print-certs` output into structured certificate identity. */
export function parseApksignerOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
): ApkSignatureSummary {
  const combined = `${stdout}\n${stderr}`;

  if (exitCode !== 0) {
    if (
      exitCode === 1 &&
      !/Exception in thread/i.test(combined) &&
      /^DOES NOT VERIFY\b/m.test(combined)
    ) {
      const hasWholeApkUnsignedDiagnostic =
        /\b(?:Missing META-INF\/MANIFEST\.MF|No JAR signatures)\b/i.test(combined);

      const hasSignerEvidence =
        /(?:^|\n)(?:(?:V\d+(?:\.\d+)?\s+)?Signer\b|ERROR:\s*(?:JAR signer|APK Signature Scheme v\d+(?:\.\d+)? signer)\b)/im.test(
          combined,
        );

      const unsigned = hasWholeApkUnsignedDiagnostic && !hasSignerEvidence;

      return {
        signed: !unsigned,
        verified: false,
        v1: false,
        v2: false,
        v3: false,
        v31: false,
        v4: false,
        certificates: [],
        lineageSha256s: [],
        warnings: combined
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .slice(0, 10),
      };
    }

    const detail = combined.trim() || "(no output)";
    throw new Error(`apksigner verify failed to run (exit ${exitCode}): ${detail}`);
  }

  if (!/^Verifies\b/m.test(stdout)) {
    const detail = combined.trim() || "(no output)";
    throw new Error(`apksigner verify exited 0 with unexpected output: ${detail}`);
  }

  const schemeFlag = (label: string) =>
    new RegExp(`Verified using ${label}:\\s*true`, "i").test(stdout);

  const certificates: CertificateIdentity[] = [];
  const seenCerts = new Set<string>();
  const prefixes = new Set<string>();

  for (const match of stdout.matchAll(
    /^((?:V\d+(?:\.\d+)?\s+)?Signer(?:\s+#\d+|\s+\([^)]+\)|:))\s+certificate DN:/gm,
  )) {
    const prefix = match[1];

    if (prefix) prefixes.add(prefix);
  }

  for (const prefix of prefixes) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const dn =
      new RegExp(`^${escaped}\\s+certificate DN:\\s*(.+)`, "m").exec(stdout)?.[1]?.trim() ?? "";

    const sha256 =
      new RegExp(`^${escaped}\\s+certificate SHA-256 digest:\\s*([0-9a-fA-F]{64})`, "m")
        .exec(stdout)?.[1]
        ?.toLowerCase() ?? "";

    const sha1 =
      new RegExp(`^${escaped}\\s+certificate SHA-1 digest:\\s*([0-9a-fA-F]{40})`, "m")
        .exec(stdout)?.[1]
        ?.toLowerCase() ?? "";

    const keyAlg =
      new RegExp(`^${escaped}\\s+key algorithm:\\s*(.+)`, "m").exec(stdout)?.[1]?.trim() ??
      "unknown";

    const keySize =
      new RegExp(`^${escaped}\\s+key size \\(bits\\):\\s*(\\d+)`, "m").exec(stdout)?.[1]?.trim() ??
      "";

    if (sha256 && sha1 && !seenCerts.has(sha256)) {
      seenCerts.add(sha256);
      certificates.push({
        sha256,
        sha1,
        subjectDn: dn,
        issuerDn: dn,
        keyAlgorithm: keySize ? `${keyAlg}-${keySize}` : keyAlg,
        isDebugCertificate: isDebugCertificate(sha256, dn),
      });
    }
  }

  const lineageSet = new Set<string>(certificates.map((cert) => cert.sha256));

  for (const match of stdout.matchAll(
    /Signer #\d+ in lineage certificate SHA-256 digest:\s*([0-9a-fA-F]{64})/g,
  )) {
    const digest = match[1]?.toLowerCase();

    if (digest) lineageSet.add(digest);
  }

  const warnings = combined
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^WARNING:/i.test(line));

  if (certificates.length === 0) {
    const detail = combined.trim() || "(no output)";
    throw new Error(`apksigner verify reported Verifies without signer certificates: ${detail}`);
  }

  return {
    signed: true,
    verified: true,
    v1: schemeFlag("v1 scheme \\(JAR signing\\)"),
    v2: schemeFlag("v2 scheme \\(APK Signature Scheme v2\\)"),
    v3: schemeFlag("v3 scheme \\(APK Signature Scheme v3\\)"),
    v31: schemeFlag("v3\\.1 scheme \\(APK Signature Scheme v3\\.1\\)"),
    v4: schemeFlag("v4 scheme \\(APK Signature Scheme v4\\)"),
    certificates,
    lineageSha256s: [...lineageSet],
    warnings,
  };
}

export function inspectApkSignature(apkPath: string, tools: AndroidSdkTools): ApkSignatureSummary {
  const result = spawnSync(tools.apksigner, ["verify", "--verbose", "--print-certs", apkPath], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });

  const exitCode = assertToolSpawned("apksigner", tools.apksigner, result, apkPath);

  return parseApksignerOutput(result.stdout ?? "", result.stderr ?? "", exitCode);
}

/** Parses `keytool -printcert -jarfile` output for signed AAB bundles. */
export function parseKeytoolJarCerts(output: string): CertificateIdentity[] {
  const blocks = output.split(/\n(?=Signer #\d+:)/);
  const certs: CertificateIdentity[] = [];

  for (const block of blocks) {
    const owner = /Owner:\s*(.+)/.exec(block)?.[1]?.trim() ?? "";
    const issuer = /Issuer:\s*(.+)/.exec(block)?.[1]?.trim() ?? owner;
    const sha256Raw = /SHA256:\s*([0-9A-Fa-f:]+)/.exec(block)?.[1] ?? "";
    const sha1Raw = /SHA1:\s*([0-9A-Fa-f:]+)/.exec(block)?.[1] ?? "";

    const keyAlg =
      /Subject Public Key Algorithm:\s*(.+)/.exec(block)?.[1]?.trim() ??
      /Signature algorithm name:\s*(.+)/.exec(block)?.[1]?.trim() ??
      "unknown";

    const sha256 = sha256Raw.replaceAll(":", "").toLowerCase();
    const sha1 = sha1Raw.replaceAll(":", "").toLowerCase();

    if (/^[0-9a-f]{64}$/.test(sha256) && /^[0-9a-f]{40}$/.test(sha1)) {
      certs.push({
        sha256,
        sha1,
        subjectDn: owner,
        issuerDn: issuer,
        keyAlgorithm: keyAlg,
        isDebugCertificate: isDebugCertificate(sha256, owner),
      });
    }
  }

  return certs;
}

export function inspectAabSignature(aabPath: string, tools: AndroidSdkTools): AabSignatureSummary {
  const entries = readZipEntries(readFileSync(aabPath));

  const hasSigBlock = entries.some((entry) => /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(entry.name));

  if (!hasSigBlock) {
    return {
      signed: false,
      verified: false,
      certificates: [],
      warnings: ["AAB contains no META-INF signature block (unsigned)."],
    };
  }

  const verifyRun = spawnSync(
    tools.jarsigner,
    ["-J-Duser.language=en", "-J-Duser.country=US", "-verify", aabPath],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );

  const verifyStatus = assertToolSpawned("jarsigner", tools.jarsigner, verifyRun, aabPath);

  const verifyStdout = verifyRun.stdout ?? "";
  const verifyCombined = `${verifyStdout}\n${verifyRun.stderr ?? ""}`;

  if (
    verifyStatus !== 0 &&
    !(
      verifyStatus === 1 &&
      /(?:java\.lang\.SecurityException|jarsigner:\s*java\.security\.|jar is unsigned|contains unsigned entries|no manifest\.|SignatureException|Invalid signature)/i.test(
        verifyCombined,
      )
    )
  ) {
    const detail = verifyCombined.trim() || "(no output)";

    throw new Error(
      `jarsigner -verify failed (exit ${verifyStatus}) while inspecting ${aabPath}: ${detail}`,
    );
  }

  const certRun = spawnSync(
    tools.keytool,
    ["-J-Duser.language=en", "-J-Duser.country=US", "-printcert", "-jarfile", aabPath],
    {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    },
  );

  const certStatus = assertToolSpawned("keytool", tools.keytool, certRun, aabPath);
  const certCombined = `${certRun.stdout ?? ""}\n${certRun.stderr ?? ""}`;

  if (
    certStatus !== 0 &&
    (verifyStatus === 0 ||
      !(certStatus === 1 && /keytool error:\s*java\.(?:security|util\.zip)\./i.test(certCombined)))
  ) {
    const detail = certCombined.trim() || "(no output)";

    throw new Error(
      `keytool -printcert failed (exit ${certStatus}) while inspecting ${aabPath}: ${detail}`,
    );
  }

  const certificates = parseKeytoolJarCerts(certRun.stdout ?? "");

  const verified =
    verifyStatus === 0 &&
    /^jar verified\.$/m.test(verifyStdout) &&
    !/contains unsigned entries/i.test(verifyStdout) &&
    certificates.length > 0;

  const warnings = `${verifyStdout}\n${verifyRun.stderr ?? ""}`
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith("- Entry ") &&
        /warning|unsigned|error|self-signed|inconsistencies/i.test(line),
    )
    .slice(0, 10);

  return {
    signed: true,
    verified,
    certificates,
    warnings,
  };
}

export function checkZipalign16k(apkPath: string, tools: AndroidSdkTools): boolean {
  const result = spawnSync(tools.zipalign, ["-c", "-P", "16", "-v", "4", apkPath], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });

  const exitCode = assertToolSpawned("zipalign", tools.zipalign, result, apkPath);

  if (exitCode === 0) {
    return true;
  }

  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;

  if (exitCode === 1 && /^Verification FAILED\b/m.test(combined)) {
    return false;
  }

  const detail = combined.trim() || "(no output)";
  throw new Error(`zipalign failed (exit ${exitCode}) while inspecting ${apkPath}: ${detail}`);
}

export interface LicenceInventoryAudit {
  readonly componentCount: number;
  readonly nativeCount: number;
  readonly privacyPolicyUrl: string;
  readonly proprietarySdkFindings: readonly string[];
  readonly issues: readonly string[];
}

/** Verifies committed Android licence inventory, privacy policy reference and open-sender SDK purity. */
export function auditLicenceInventory(appDir: string, repoRoot: string): LicenceInventoryAudit {
  const issues: string[] = [];
  const licensesDir = join(appDir, "licenses");

  const appJson = JSON.parse(readFileSync(join(appDir, "app.json"), "utf8")) as {
    readonly expo: { readonly version: string };
  };

  const manifest = JSON.parse(readFileSync(join(licensesDir, "manifest.json"), "utf8")) as {
    readonly name: string;
    readonly version: string;
    readonly licence: string;
    readonly source: string;
    readonly notice: string;
  }[];

  const summary = JSON.parse(readFileSync(join(licensesDir, "summary.json"), "utf8")) as {
    readonly count: number;
    readonly native: number;
  };

  const bundleSources = JSON.parse(
    readFileSync(join(licensesDir, "bundle-sources.json"), "utf8"),
  ) as string[];

  const classpathReport = readFileSync(join(licensesDir, "releaseRuntimeClasspath.txt"), "utf8");

  if (summary.count !== manifest.length) {
    issues.push(
      `licenses/summary.json count (${summary.count}) does not match licenses/manifest.json length (${manifest.length}).`,
    );
  }

  const selfEntry = manifest.find((item) => item.name === "mrstreamer-android");

  if (!selfEntry) {
    issues.push("licenses/manifest.json is missing the mrstreamer-android self notice.");
  } else {
    if (selfEntry.version !== appJson.expo.version) {
      issues.push(
        `mrstreamer-android notice version (${selfEntry.version}) does not match app.json (${appJson.expo.version}).`,
      );
    }

    if (selfEntry.licence !== "GPL-3.0-only") {
      issues.push(`Expected GPL-3.0-only self licence, found ${selfEntry.licence}.`);
    }
  }

  for (const item of manifest) {
    if (!item.name || !item.version || !item.licence || !item.source || item.notice.length < 50) {
      issues.push(`Incomplete licence notice entry: ${item.name || "<unnamed>"}@${item.version}.`);
      break;
    }
  }

  for (const source of bundleSources) {
    if (/\/(?:test|fixtures|\.local)\//.test(source)) {
      issues.push(`Proof or test source entered licenses/bundle-sources.json: ${source}.`);
    }
  }

  const proprietarySdkFindings: string[] = [];

  for (const pattern of FORBIDDEN_PROPRIETARY_SDKS) {
    const match = pattern.exec(classpathReport);

    if (match) {
      proprietarySdkFindings.push(match[0]);
      issues.push(
        `Disallowed proprietary SDK coordinate in releaseRuntimeClasspath.txt: ${match[0]}.`,
      );
    }
  }

  const privacyDocPath = join(repoRoot, "docs/privacy.md");
  const settingsScreenPath = join(appDir, "src/settings/settings-screen.tsx");

  if (!existsSync(privacyDocPath)) {
    issues.push("Repository privacy policy docs/privacy.md is missing.");
  }

  if (!existsSync(settingsScreenPath)) {
    issues.push("Android Settings screen src/settings/settings-screen.tsx is missing.");
  } else {
    const settingsSource = readFileSync(settingsScreenPath, "utf8");

    if (!settingsSource.includes(EXPECTED_PRIVACY_POLICY_URL)) {
      issues.push(
        `Android Settings does not reference canonical privacy policy URL ${EXPECTED_PRIVACY_POLICY_URL}.`,
      );
    }
  }

  return {
    componentCount: summary.count,
    nativeCount: summary.native,
    privacyPolicyUrl: EXPECTED_PRIVACY_POLICY_URL,
    proprietarySdkFindings,
    issues,
  };
}

/** Resolves the shipped file path of `xml/data_extraction_rules` (which AGP resource optimization may shorten). */
export function resolveDataExtractionRulesPath(
  apkPath: string,
  tools: AndroidSdkTools,
): string | null {
  const resources = execFileSync(tools.aapt2, ["dump", "resources", apkPath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  const match =
    /resource\s+0x[0-9a-f]+\s+xml\/data_extraction_rules\s*\n\s*\([^)]*\)\s*\(file\)\s*(\S+)/.exec(
      resources,
    );

  const filePath = match?.[1] ?? null;

  if (!filePath) return null;

  const xmlTree = execFileSync(tools.aapt2, ["dump", "xmltree", apkPath, "--file", filePath], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });

  if (
    !xmlTree.includes("E: data-extraction-rules") ||
    !xmlTree.includes("E: cloud-backup") ||
    !xmlTree.includes("E: device-transfer")
  ) {
    return null;
  }

  return filePath;
}

/** Audits the shipped bytes of an APK or AAB for bundle presence, secret/fixture absence and metadata hygiene. */
export function auditShippedBytesBuffer(
  buffer: Buffer,
  kind: "apk" | "aab",
  appDir: string,
  repoRoot: string,
  resolvedDataExtractionPath?: string | null,
): ShippedBytesAuditSummary {
  const entries = readZipEntries(buffer);
  const issues: string[] = [];

  const bundlePath =
    kind === "aab" ? "base/assets/index.android.bundle" : "assets/index.android.bundle";

  const bundleEntry = entries.find((entry) => entry.name === bundlePath);

  const dataExtractionPath =
    resolvedDataExtractionPath === undefined
      ? kind === "aab"
        ? "base/res/xml/data_extraction_rules.xml"
        : "res/xml/data_extraction_rules.xml"
      : resolvedDataExtractionPath;

  const hasDataExtractionRulesXml =
    dataExtractionPath !== null && entries.some((entry) => entry.name === dataExtractionPath);

  const hasPlayDependenciesMetadata = entries.some(
    (entry) => entry.name === "BUNDLE-METADATA/com.android.tools.build.libraries/dependencies.pb",
  );

  if (hasPlayDependenciesMetadata) {
    issues.push("Archive contains encrypted Google Play dependencies metadata block.");
  }

  if (!hasDataExtractionRulesXml) {
    issues.push(
      `Missing or invalid ${dataExtractionPath ?? "xml/data_extraction_rules"} in ${kind.toUpperCase()}.`,
    );
  }

  const forbiddenEntries: string[] = [];

  for (const entry of entries) {
    for (const rule of FORBIDDEN_ARCHIVE_PATTERNS) {
      if (rule.pattern.test(entry.name)) {
        forbiddenEntries.push(`${rule.label}:${entry.name}`);
      }
    }
  }

  if (forbiddenEntries.length > 0) {
    issues.push(
      `Forbidden entries shipped in ${kind.toUpperCase()}: ${forbiddenEntries.join(", ")}.`,
    );
  }

  let bundleSha256 = "0".repeat(64);
  let bundleBytes = 0;
  const forbiddenStrings: string[] = [];

  if (!bundleEntry) {
    issues.push(`Missing embedded JS/Hermes bundle at ${bundlePath}.`);
  } else {
    const bundleContent = extractZipEntry(buffer, bundleEntry);
    bundleSha256 = sha256Buffer(bundleContent);
    bundleBytes = bundleContent.length;

    if (bundleBytes === 0) {
      issues.push(`Embedded bundle ${bundlePath} is empty.`);
    }

    const bundleLatin1 = bundleContent.toString("latin1");

    for (const rule of FORBIDDEN_BUNDLE_STRINGS) {
      if (rule.pattern.test(bundleLatin1)) {
        forbiddenStrings.push(rule.label);
      }
    }

    if (forbiddenStrings.length > 0) {
      issues.push(
        `Forbidden fixture or secret strings found in ${bundlePath}: ${forbiddenStrings.join(", ")}.`,
      );
    }

    if (!bundleLatin1.includes(EXPECTED_PRIVACY_POLICY_URL)) {
      issues.push(
        `Shipped ${bundlePath} is missing privacy policy URL ${EXPECTED_PRIVACY_POLICY_URL}.`,
      );
    }

    if (!bundleLatin1.includes("GPL-3.0-only")) {
      issues.push(`Shipped ${bundlePath} is missing the GPL-3.0-only licence notice.`);
    }
  }

  const licenceAudit = auditLicenceInventory(appDir, repoRoot);

  for (const issue of licenceAudit.issues) {
    issues.push(issue);
  }

  return {
    passed: issues.length === 0,
    bundlePath,
    bundleSha256,
    bundleBytes,
    hasDataExtractionRulesXml,
    hasPlayDependenciesMetadata,
    forbiddenEntries,
    forbiddenStrings,
    licenceComponentCount: licenceAudit.componentCount,
    licenceNativeCount: licenceAudit.nativeCount,
    privacyPolicyUrl: licenceAudit.privacyPolicyUrl,
    proprietarySdkFindings: [...licenceAudit.proprietarySdkFindings],
    issues,
  };
}

export function auditShippedBytes(
  archivePath: string,
  kind: "apk" | "aab",
  appDir: string,
  repoRoot: string,
  tools?: AndroidSdkTools,
): ShippedBytesAuditSummary {
  const resolvedDataExtractionPath =
    kind === "apk" && tools ? resolveDataExtractionRulesPath(archivePath, tools) : undefined;

  return auditShippedBytesBuffer(
    readFileSync(archivePath),
    kind,
    appDir,
    repoRoot,
    resolvedDataExtractionPath,
  );
}

/** Unpacks a bundle-generated `.apks` archive into a temporary folder and audits every split APK. */
export function inspectApksBundleSplits(
  apksPath: string,
  tools: AndroidSdkTools,
  expectSigned: boolean,
): SplitArtifactSummary[] {
  const archive = readFileSync(apksPath);

  const entries = readZipEntries(archive).filter(
    (entry) => entry.name.startsWith("splits/") && entry.name.endsWith(".apk"),
  );

  if (entries.length === 0) {
    throw new Error(`No split APKs found inside ${apksPath}.`);
  }

  const scratch = mkdtempSync(join(tmpdir(), "mrstreamer-android-splits-"));

  try {
    const summaries: SplitArtifactSummary[] = [];

    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const splitBytes = extractZipEntry(archive, entry);
      const splitName = entry.name.slice("splits/".length);

      if (
        !splitName ||
        splitName.includes("/") ||
        splitName.includes("\\") ||
        splitName.includes("..")
      ) {
        throw new Error(`Unsafe split entry path in ${apksPath}: ${entry.name}.`);
      }

      const splitPath = join(scratch, splitName);
      writeFileSync(splitPath, splitBytes);

      const alignment = auditArchiveBufferAlignment(splitBytes, "split-apk");
      const signature = inspectApkSignature(splitPath, tools);
      const zipalign16k = checkZipalign16k(splitPath, tools);
      const issues: string[] = [...alignment.issues];

      if (!zipalign16k) {
        issues.push(`${splitName} failed zipalign -c -P 16 -v 4.`);
      }

      if (expectSigned) {
        if (!signature.verified) {
          issues.push(`${splitName} signature did not verify.`);
        }

        if (signature.certificates.some((cert) => cert.isDebugCertificate)) {
          issues.push(`${splitName} is signed with the debug certificate.`);
        }
      }

      summaries.push({
        name: splitName,
        bytes: splitBytes.length,
        sha256: sha256Buffer(splitBytes),
        abis: [...alignment.abis],
        libraryCount: alignment.libraries.length,
        passed4k: alignment.passed4k,
        passed16k: alignment.passed16k && zipalign16k,
        zipalign16k,
        signature,
        issues,
      });
    }

    return summaries;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function auditDirectApk(apkPath: string, tools: AndroidSdkTools) {
  return {
    alignment: auditArchiveAlignment(apkPath, "apk"),
    zipalign16k: checkZipalign16k(apkPath, tools),
    manifest: inspectApkManifest(apkPath, tools),
    signature: inspectApkSignature(apkPath, tools),
  };
}
