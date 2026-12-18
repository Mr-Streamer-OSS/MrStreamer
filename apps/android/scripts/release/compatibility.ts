// Android release receipt contracts and signing-lineage / update-compatibility evaluator.
// Keeps Play upload key identity separate from installed app-signing key identity and never marks
// unsigned or ephemeral-test artifacts as production distribution candidates.
import { type } from "arktype";

export const ANDROID_PACKAGE_ID = "app.mrstreamer.player";

export const SigningClass = type("'unsigned' | 'ephemeral-test' | 'release'");

export type SigningClass = typeof SigningClass.infer;

export const CertificateIdentity = type({
  sha256: /^[0-9a-f]{64}$/,
  sha1: /^[0-9a-f]{40}$/,
  subjectDn: "string",
  issuerDn: "string",
  keyAlgorithm: "string",
  isDebugCertificate: "boolean",
});

export type CertificateIdentity = typeof CertificateIdentity.infer;

export const ApkSignatureSummary = type({
  signed: "boolean",
  verified: "boolean",
  v1: "boolean",
  v2: "boolean",
  v3: "boolean",
  v31: "boolean",
  v4: "boolean",
  certificates: CertificateIdentity.array(),
  lineageSha256s: type(/^[0-9a-f]{64}$/).array(),
  warnings: "string[]",
});

export type ApkSignatureSummary = typeof ApkSignatureSummary.infer;

export const AabSignatureSummary = type({
  signed: "boolean",
  verified: "boolean",
  certificates: CertificateIdentity.array(),
  warnings: "string[]",
});

export type AabSignatureSummary = typeof AabSignatureSummary.infer;

export const SplitArtifactSummary = type({
  name: "string",
  bytes: "number.integer > 0",
  sha256: /^[0-9a-f]{64}$/,
  abis: "string[]",
  libraryCount: "number.integer >= 0",
  passed4k: "boolean",
  passed16k: "boolean",
  zipalign16k: "boolean | null",
  signature: ApkSignatureSummary,
  issues: "string[]",
});

export type SplitArtifactSummary = typeof SplitArtifactSummary.infer;

export const ManifestAuditSummary = type({
  packageId: "string",
  versionCode: "number.integer > 0",
  versionName: "string",
  minSdkVersion: "number.integer > 0",
  targetSdkVersion: "number.integer > 0",
  compileSdkVersion: "number.integer > 0",
  debuggable: "boolean",
  allowBackup: "boolean",
  fullBackupContentFalse: "boolean",
  hasDataExtractionRules: "boolean",
  extractNativeLibs: "boolean | null",
  usesCleartextTraffic: "boolean",
  expoUpdatesEnabled: "boolean",
  permissions: "string[]",
  forbiddenPermissionsPresent: "string[]",
  requiredComponentsPresent: "string[]",
  missingRequiredComponents: "string[]",
  issues: "string[]",
});

export type ManifestAuditSummary = typeof ManifestAuditSummary.infer;

export const ShippedBytesAuditSummary = type({
  passed: "boolean",
  bundlePath: "string",
  bundleSha256: /^[0-9a-f]{64}$/,
  bundleBytes: "number.integer > 0",
  hasDataExtractionRulesXml: "boolean",
  hasPlayDependenciesMetadata: "boolean",
  forbiddenEntries: "string[]",
  forbiddenStrings: "string[]",
  licenceComponentCount: "number.integer > 0",
  licenceNativeCount: "number.integer >= 0",
  privacyPolicyUrl: "string",
  proprietarySdkFindings: "string[]",
  issues: "string[]",
});

export type ShippedBytesAuditSummary = typeof ShippedBytesAuditSummary.infer;

export const GateItem = type({
  id: "string",
  status: "'pending-owner' | 'pending-device' | 'satisfied-ephemeral-only' | 'satisfied'",
  summary: "string",
});

export type GateItem = typeof GateItem.infer;

export function hasDisposableSigner(
  apk: ApkSignatureSummary,
  aab: AabSignatureSummary,
  splits: readonly SplitArtifactSummary[],
): boolean {
  const disposable = (cert: CertificateIdentity) =>
    /\bCN=Mr Streamer Ephemeral Test\b/i.test(cert.subjectDn);

  return (
    apk.certificates.some(disposable) ||
    aab.certificates.some(disposable) ||
    splits.some((split) => split.signature.certificates.some(disposable))
  );
}

export const AndroidReleaseReceipt = type({
  schemaVersion: "1",
  generatedAt: "string",
  packageId: "string",
  versionCode: "number.integer > 0",
  versionName: "string",
  distributionReady: "boolean",
  testOnly: "boolean",
  source: {
    commit: /^[0-9a-f]{40}$/,
    tree: /^[0-9a-f]{40}$/,
    dirty: "boolean",
    appJsonVersion: "string",
    appJsonVersionCode: "number.integer > 0",
    versionOverrideApplied: "boolean",
  },
  toolchain: {
    node: "string",
    pnpm: "string",
    java: "string",
    gradle: "string",
    agp: "string",
    ndk: "string",
    kotlin: "string",
    buildTools: "string",
    compileSdk: "number.integer > 0",
    targetSdk: "number.integer > 0",
    minSdk: "number.integer > 0",
    expo: "string",
    reactNative: "string",
    hermesEnabled: "boolean",
    newArchEnabled: "boolean",
    minifyEnabled: "boolean",
    useLegacyPackaging: "boolean",
    configuredAbis: "string[]",
  },
  productionConfig: {
    expoNoDotenv: "boolean",
    fixtureOverridesAbsent: "boolean",
    analyticsEnabled: "boolean",
    analyticsHost: "string | null",
    inputSha256s: {
      analyticsReleaseBuild: "string | null",
      analyticsHost: "string | null",
      analyticsProjectToken: "string | null",
    },
  },
  signing: {
    signingClass: SigningClass,
    gradleMode: "'unsigned' | 'release'",
    debugCertificateRejected: "boolean",
    directApk: ApkSignatureSummary,
    aabUpload: AabSignatureSummary,
    splitApkPrimaryCertSha256: "string | null",
    directApkPrimaryCertSha256: "string | null",
    uploadCertSha256: "string | null",
    directAndSplitCertificatesMatch: "boolean",
    lineagePlan: "string",
  },
  artifacts: {
    aab: {
      fileName: "string",
      bytes: "number.integer > 0",
      sha256: /^[0-9a-f]{64}$/,
      abis: "string[]",
      libraryCount: "number.integer >= 0",
      passed4k: "boolean",
      passed16k: "boolean",
    },
    directApk: {
      fileName: "string",
      bytes: "number.integer > 0",
      sha256: /^[0-9a-f]{64}$/,
      abis: "string[]",
      libraryCount: "number.integer >= 0",
      passed4k: "boolean",
      passed16k: "boolean",
      zipalign16k: "boolean | null",
    },
    bundleSplitsArchive: {
      fileName: "string",
      bytes: "number.integer > 0",
      sha256: /^[0-9a-f]{64}$/,
      splitCount: "number.integer > 0",
      splits: SplitArtifactSummary.array(),
      allSplitsPassed4k: "boolean",
      allSplitsPassed16k: "boolean",
    },
  },
  manifest: ManifestAuditSummary,
  shippedBytes: {
    directApk: ShippedBytesAuditSummary,
    aab: ShippedBytesAuditSummary,
  },
  ownerGates: GateItem.array(),
  deviceGates: GateItem.array(),
}).narrow((receipt, ctx) => {
  const { signing, source } = receipt;
  const release = signing.signingClass === "release";

  if (
    receipt.testOnly === release ||
    (signing.gradleMode === "unsigned") !== (signing.signingClass === "unsigned")
  )
    return ctx.mustBe("consistent with the signing mode and test-only flag");

  if (release && (source.dirty || source.versionOverrideApplied))
    return ctx.mustBe("a release from clean source without a version override");

  if (
    release &&
    hasDisposableSigner(
      signing.directApk,
      signing.aabUpload,
      receipt.artifacts.bundleSplitsArchive.splits,
    )
  )
    return ctx.mustBe("a release without a disposable test certificate");

  if (
    receipt.distributionReady &&
    (!release ||
      [...receipt.ownerGates, ...receipt.deviceGates].some((gate) => gate.status !== "satisfied"))
  )
    return ctx.mustBe("a release with all distribution steps satisfied");

  return true;
});

export type AndroidReleaseReceipt = typeof AndroidReleaseReceipt.infer;

export interface CompatibilityCheck {
  readonly id: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface UpdateCompatibilityReport {
  readonly schemaVersion: 1;
  readonly compatible: boolean;
  readonly productionDistributionEligible: boolean;
  readonly relation: "upgrade" | "same-version-cross-channel";
  readonly previous: {
    readonly packageId: string;
    readonly versionCode: number;
    readonly versionName: string;
    readonly signingClass: SigningClass;
    readonly directApkCertSha256: string | null;
    readonly splitApkCertSha256: string | null;
    readonly uploadCertSha256: string | null;
    readonly sourceCommit: string;
  };
  readonly next: {
    readonly packageId: string;
    readonly versionCode: number;
    readonly versionName: string;
    readonly signingClass: SigningClass;
    readonly directApkCertSha256: string | null;
    readonly splitApkCertSha256: string | null;
    readonly uploadCertSha256: string | null;
    readonly sourceCommit: string;
  };
  readonly checks: readonly CompatibilityCheck[];
  readonly failures: readonly string[];
  readonly limits: readonly string[];
}

function sharesInstalledLineage(
  previousCert: string,
  nextCert: string,
  nextLineage: readonly string[],
): { readonly compatible: boolean; readonly detail: string } {
  if (previousCert === nextCert) {
    return {
      compatible: true,
      detail: `Installed signing certificate matches (${nextCert.slice(0, 16)}…).`,
    };
  }

  const prevIdx = nextLineage.indexOf(previousCert);
  const nextIdx = nextLineage.indexOf(nextCert);

  if (prevIdx !== -1 && nextIdx !== -1 && prevIdx < nextIdx) {
    return {
      compatible: true,
      detail: `Installed certificate rotated via verified APK Signature Scheme v3 lineage (${previousCert.slice(0, 16)}… -> ${nextCert.slice(0, 16)}…; API 28+ rotation — Android 8.0-8.1 / API 26-27 still requires the original v2 signer).`,
    };
  }

  return {
    compatible: false,
    detail: `Installed signing certificate mismatch: previous ${previousCert.slice(0, 16)}… vs next ${nextCert.slice(0, 16)}… with no shared v3 rotation lineage (Android PackageManager rejects in-place update with INSTALL_FAILED_UPDATE_INCOMPATIBLE).`,
  };
}

/**
 * Evaluates whether two Android release candidates support compatible in-place Android updates
 * across direct APK and Play bundle-generated splits.
 */
export function evaluateUpdateCompatibility(
  previous: AndroidReleaseReceipt,
  next: AndroidReleaseReceipt,
  options: { readonly allowSameVersionCrossChannel?: boolean } = {},
): UpdateCompatibilityReport {
  const checks: CompatibilityCheck[] = [];
  const failures: string[] = [];

  const record = (id: string, passed: boolean, detail: string) => {
    checks.push({ id, passed, detail });

    if (!passed) failures.push(`${id}: ${detail}`);
  };

  const samePackage =
    previous.packageId === ANDROID_PACKAGE_ID && next.packageId === ANDROID_PACKAGE_ID;

  record(
    "package-id",
    samePackage,
    samePackage
      ? `Both candidates share applicationId ${ANDROID_PACKAGE_ID}.`
      : `Package ID mismatch: previous=${previous.packageId}, next=${next.packageId}.`,
  );

  const relation: "upgrade" | "same-version-cross-channel" =
    next.versionCode === previous.versionCode && options.allowSameVersionCrossChannel
      ? "same-version-cross-channel"
      : "upgrade";

  const versionOk =
    relation === "same-version-cross-channel"
      ? next.versionCode === previous.versionCode
      : next.versionCode > previous.versionCode;

  record(
    "version-code",
    versionOk,
    versionOk
      ? `versionCode progression valid (${previous.versionCode} -> ${next.versionCode}, ${relation}).`
      : `Invalid versionCode progression (${previous.versionCode} -> ${next.versionCode}); Android refuses downgrades and same-version updates unless cross-channel equivalence is explicitly requested.`,
  );

  const notDebug =
    previous.signing.debugCertificateRejected &&
    next.signing.debugCertificateRejected &&
    !previous.signing.directApk.certificates.some((cert) => cert.isDebugCertificate) &&
    !next.signing.directApk.certificates.some((cert) => cert.isDebugCertificate) &&
    !previous.signing.aabUpload.certificates.some((cert) => cert.isDebugCertificate) &&
    !next.signing.aabUpload.certificates.some((cert) => cert.isDebugCertificate);

  record(
    "no-debug-key",
    notDebug,
    notDebug
      ? "Neither candidate uses the committed Android debug keystore."
      : "A candidate carries the debug signing certificate; debug keys are invalid for update lineage.",
  );

  const allSplitsVerified =
    previous.artifacts.bundleSplitsArchive.splits.every(
      (split) => split.signature.verified && (split.signature.v2 || split.signature.v3),
    ) &&
    next.artifacts.bundleSplitsArchive.splits.every(
      (split) => split.signature.verified && (split.signature.v2 || split.signature.v3),
    );

  const bothSigned =
    previous.signing.signingClass !== "unsigned" &&
    next.signing.signingClass !== "unsigned" &&
    previous.signing.directApk.verified &&
    next.signing.directApk.verified &&
    previous.signing.aabUpload.verified &&
    next.signing.aabUpload.verified &&
    allSplitsVerified;

  record(
    "signed-candidates",
    bothSigned,
    bothSigned
      ? `Both candidates have verified direct APK, AAB and split APK signatures (${previous.signing.signingClass} -> ${next.signing.signingClass}).`
      : `Unsigned or unverified direct APK, AAB or split signature cannot prove installed update compatibility (${previous.signing.signingClass} -> ${next.signing.signingClass}).`,
  );

  const v2v3Ok =
    previous.signing.directApk.v2 &&
    next.signing.directApk.v2 &&
    previous.signing.directApk.v3 &&
    next.signing.directApk.v3;

  record(
    "apk-signature-schemes",
    v2v3Ok,
    v2v3Ok
      ? "Both direct APKs carry verified APK Signature Scheme v2 and v3 signatures."
      : "Direct APK signing requires verified v2 and v3 schemes for minSdk 26+ and future key-rotation support.",
  );

  const prevDirectCert = previous.signing.directApkPrimaryCertSha256;
  const nextDirectCert = next.signing.directApkPrimaryCertSha256;

  if (prevDirectCert && nextDirectCert) {
    const lineage = sharesInstalledLineage(
      prevDirectCert,
      nextDirectCert,
      next.signing.directApk.lineageSha256s,
    );

    record("direct-apk-lineage", lineage.compatible, lineage.detail);
  } else {
    record(
      "direct-apk-lineage",
      false,
      "Missing direct APK certificate fingerprint on one or both candidates.",
    );
  }

  const prevSplitCert = previous.signing.splitApkPrimaryCertSha256;
  const nextSplitCert = next.signing.splitApkPrimaryCertSha256;

  if (prevSplitCert && nextSplitCert && prevDirectCert && nextDirectCert) {
    const directMatchesSplit =
      previous.signing.directAndSplitCertificatesMatch &&
      next.signing.directAndSplitCertificatesMatch &&
      prevSplitCert === prevDirectCert &&
      nextSplitCert === nextDirectCert;

    const splitLineagesCompatible = next.artifacts.bundleSplitsArchive.splits.every(
      (split) =>
        sharesInstalledLineage(prevSplitCert, nextSplitCert, split.signature.lineageSha256s)
          .compatible,
    );

    const crossChannelOk = directMatchesSplit && splitLineagesCompatible;

    record(
      "play-split-direct-apk-parity",
      crossChannelOk,
      crossChannelOk
        ? "Direct APK and bundle-generated split APKs share one compatible installed app-signing certificate lineage."
        : "Direct APK and bundle-generated split APKs diverge in signing certificate or v3 rotation lineage; Play and direct APK installs would fail cross-channel updates.",
    );
  } else {
    record(
      "play-split-direct-apk-parity",
      false,
      "Missing split APK or direct APK certificate fingerprint to confirm Play/direct cross-channel parity.",
    );
  }

  const backupPolicyPreserved =
    !previous.manifest.allowBackup &&
    !next.manifest.allowBackup &&
    previous.manifest.hasDataExtractionRules &&
    next.manifest.hasDataExtractionRules;

  record(
    "backup-and-storage-policy",
    backupPolicyPreserved,
    backupPolicyPreserved
      ? "Both candidates disable Android backup/device transfer while preserving in-place local app storage across updates."
      : "Backup or data-extraction rules drifted between candidates.",
  );

  const alignmentPreserved =
    previous.artifacts.directApk.passed16k &&
    next.artifacts.directApk.passed16k &&
    previous.artifacts.bundleSplitsArchive.allSplitsPassed16k &&
    next.artifacts.bundleSplitsArchive.allSplitsPassed16k;

  record(
    "page-alignment-16k",
    alignmentPreserved,
    alignmentPreserved
      ? "Both candidates pass 4 KB and 16 KB alignment across direct APK and all bundle-generated splits."
      : "One or both candidates failed 16 KB native/ZIP alignment.",
  );

  const productionDistributionEligible =
    failures.length === 0 &&
    previous.distributionReady &&
    next.distributionReady &&
    previous.signing.signingClass === "release" &&
    next.signing.signingClass === "release" &&
    !previous.source.dirty &&
    !next.source.dirty &&
    !previous.source.versionOverrideApplied &&
    !next.source.versionOverrideApplied;

  const limits = [
    "Offline compatibility checks verify package ID, versionCode order, manifest backup rules, 4 KB/16 KB alignment and APK/split signing certificates; they do not execute Android PackageManager installation.",
    "Actual installed preservation of sealed credentials, settings, viewing progress, downloads, reminders and clean uninstall requires an isolated Android emulator or physical-device upgrade run.",
    "In Google Play App Signing, Google Play re-signs delivered splits with the Play App Signing key (distinct from the upload key that signs the AAB). Cross-channel Play <-> direct APK update compatibility is only established once the owner imports/aligns the real App Signing key and verifies a Play-delivered APK fingerprint against the direct APK fingerprint.",
  ];

  return {
    schemaVersion: 1,
    compatible: failures.length === 0,
    productionDistributionEligible,
    relation,
    previous: {
      packageId: previous.packageId,
      versionCode: previous.versionCode,
      versionName: previous.versionName,
      signingClass: previous.signing.signingClass,
      directApkCertSha256: previous.signing.directApkPrimaryCertSha256,
      splitApkCertSha256: previous.signing.splitApkPrimaryCertSha256,
      uploadCertSha256: previous.signing.uploadCertSha256,
      sourceCommit: previous.source.commit,
    },
    next: {
      packageId: next.packageId,
      versionCode: next.versionCode,
      versionName: next.versionName,
      signingClass: next.signing.signingClass,
      directApkCertSha256: next.signing.directApkPrimaryCertSha256,
      splitApkCertSha256: next.signing.splitApkPrimaryCertSha256,
      uploadCertSha256: next.signing.uploadCertSha256,
      sourceCommit: next.source.commit,
    },
    checks,
    failures,
    limits,
  };
}
