import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const WIZARD = resolve("scripts/setup-release-signing.sh");

interface WizardRunOptions {
  /** Shell snippet executed on `gh repo view` (defaults to `echo "example/repo"`). */
  readonly repoViewBody?: string;
  /** Shell snippet executed on `gh secret list` (call count in `$count`). */
  readonly secretListBody: string;
  /** Lines sent to the wizard's stdin. */
  readonly input: string;
}

interface WizardOutcome {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly ciIdentityCalls: string[];
}

function runSigningWizard(options: WizardRunOptions): WizardOutcome {
  const folder = mkdtempSync(join(tmpdir(), "mr-streamer-release-signing-"));
  const binDir = join(folder, "bin");
  const checkout = join(folder, "checkout");
  const counterFile = join(folder, "secret-list-count");
  const identityCallsFile = join(folder, "ci-identity-calls");

  const env = {
    PATH: `${binDir}:${process.env["PATH"]}`,
    TERM: "dumb",
    SHELL: "/bin/bash",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    SECRET_LIST_COUNT: counterFile,
    CI_IDENTITY_CALLS: identityCallsFile,
  };

  try {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: checkout, env });

    const repoViewBody = options.repoViewBody ?? '    echo "example/repo"';

    writeFileSync(
      join(binDir, "gh"),
      `#!/usr/bin/env bash
case "$1 $2" in
  "repo view")
${repoViewBody}
    ;;
  "auth status") exit 0 ;;
  "variable set") exit 0 ;;
  "secret set") cat >/dev/null ;;
  "secret list")
    count=0
    [[ -f "$SECRET_LIST_COUNT" ]] && count=$(cat "$SECRET_LIST_COUNT")
    count=$((count + 1))
    printf '%s' "$count" > "$SECRET_LIST_COUNT"
${options.secretListBody}
    ;;
  *) exit 0 ;;
esac
`,
      { mode: 0o755 },
    );

    // Intercept browser opening without launching a real browser.
    writeFileSync(join(binDir, "wslview"), "#!/bin/sh\n", { mode: 0o755 });

    // Stub scripts/ci-signing-identity.ts inside the isolated checkout so no key/CSR is generated.
    writeFileSync(
      join(checkout, "scripts", "ci-signing-identity.ts"),
      `import { appendFileSync } from "node:fs";
appendFileSync(process.env["CI_IDENTITY_CALLS"]!, process.argv.slice(2).join(" ") + "\\n");
`,
    );

    const result = spawnSync("bash", [WIZARD], {
      cwd: checkout,
      env,
      input: options.input,
      encoding: "utf8",
      timeout: 5_000,
    });

    const ciIdentityCalls = existsSync(identityCallsFile)
      ? readFileSync(identityCallsFile, "utf8").split("\n").filter(Boolean)
      : [];

    return {
      status: result.status,
      signal: result.signal,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      ciIdentityCalls,
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const STAGE_1_TO_3_INPUT =
  [
    "", // banner pause
    "ABCDE12345", // Team ID
    "", // stage 1 pause
    "11111111-2222-3333-4444-555555555555", // Issuer ID
    "12345ABCDE", // Key ID
    "", // stage 2 pause
    "", // stage 3 "Press Enter once it is saved."
    "", // stage 3 "Press Enter to continue."
  ].join("\n") + "\n";

describe("scripts/setup-release-signing.sh", () => {
  it("exits non-zero with an error when gh secret list fails at the Developer ID stage instead of generating a new key", () => {
    const outcome = runSigningWizard({
      secretListBody: `    if [[ "$count" -eq 1 ]]; then
      printf 'APPLE_API_KEY_P8\\nMAC_CERTIFICATE_P12\\n'
      exit 0
    fi
    echo "HTTP 429: API rate limit exceeded" >&2
    exit 1`,
      input: STAGE_1_TO_3_INPUT + "n\n\n",
    });

    expect(outcome.signal).toBeNull();
    expect(outcome.status).not.toBe(0);
    expect(outcome.stderr).toMatch(/API rate limit exceeded|gh secret list/i);
    expect(outcome.ciIdentityCalls).toEqual([]);
    expect(outcome.stdout).not.toContain("Setup complete");
  });

  it("exits non-zero with an error when gh repo view fails or returns an empty repository name", () => {
    const failed = runSigningWizard({
      repoViewBody: `    echo "error: not logged into any GitHub hosts" >&2
    exit 1`,
      secretListBody: "    exit 0",
      input: STAGE_1_TO_3_INPUT,
    });

    expect(failed.signal).toBeNull();
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toMatch(/not logged into any GitHub hosts/i);
    expect(failed.stdout).not.toContain("Mac release signing");
    expect(failed.ciIdentityCalls).toEqual([]);

    const empty = runSigningWizard({
      repoViewBody: "    exit 0",
      secretListBody: "    exit 0",
      input: STAGE_1_TO_3_INPUT,
    });

    expect(empty.signal).toBeNull();
    expect(empty.status).not.toBe(0);
    expect(empty.stderr).toMatch(/Could not determine repository name/i);
    expect(empty.stdout).not.toContain("Mac release signing");
    expect(empty.ciIdentityCalls).toEqual([]);
  });

  it("exits non-zero with an error when gh secret list fails at the notarization key check stage", () => {
    const outcome = runSigningWizard({
      secretListBody: `    echo "error connecting to api.github.com" >&2
    exit 1`,
      input: STAGE_1_TO_3_INPUT,
    });

    expect(outcome.signal).toBeNull();
    expect(outcome.status).not.toBe(0);
    expect(outcome.stderr).toMatch(/error connecting to api\.github\.com|gh secret list/i);
    expect(outcome.stdout).not.toContain("has no APPLE_API_KEY_P8 secret yet");
    expect(outcome.ciIdentityCalls).toEqual([]);
  });

  it("keeps the existing Developer ID identity when gh secret list succeeds and the user declines replacement", () => {
    const outcome = runSigningWizard({
      secretListBody: `    printf 'APPLE_API_KEY_P8\\nMAC_CERTIFICATE_P12\\n'
    exit 0`,
      input: STAGE_1_TO_3_INPUT + "n\n\n",
    });

    expect(outcome.status).toBe(0);
    expect(outcome.stdout).toContain("already has an identity. Replace it?");
    expect(outcome.stdout).toContain("Keeping the current identity.");
    expect(outcome.ciIdentityCalls).toEqual([]);
  });

  it("requests a new Developer ID identity when gh secret list succeeds without MAC_CERTIFICATE_P12", () => {
    const outcome = runSigningWizard({
      secretListBody: `    printf 'APPLE_API_KEY_P8\\n'
    exit 0`,
      input: STAGE_1_TO_3_INPUT + "\n\n",
    });

    expect(outcome.status).toBe(0);
    expect(outcome.stdout).not.toContain("already has an identity. Replace it?");
    expect(outcome.ciIdentityCalls).toEqual(["request", "finish"]);
  });
});
