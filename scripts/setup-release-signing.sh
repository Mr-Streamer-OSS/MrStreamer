#!/usr/bin/env bash
#
# A wizard — walks a human through a manual procedure step by step.
# Shared wizard UI and persistence helpers live in scripts/wizard-lib.sh.

set -euo pipefail

# shellcheck source=wizard-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/wizard-lib.sh"

# Mac release signing for GitHub Actions: `scripts/setup-release-signing.sh` from a checkout
# where `gh` is signed in with admin access. It stores the team, the notarization key and the
# Developer ID identity as repository settings; docs/maintainers/signing.md explains each one
# and how to renew it. Nothing is written to .env.

TOTAL_STAGES=4

cd "$(git rev-parse --show-toplevel)"
REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
if [[ -z "$REPO" ]]; then
  printf '%sCould not determine repository name from gh repo view.%s\n' "$RED" "$RESET" >&2
  exit 1
fi

# list_repo_secrets: prints the repository's Actions secret names, one per line.
# Fails loudly on stderr if GitHub cannot be queried.
list_repo_secrets() {
  local secrets
  if ! secrets="$(gh secret list --repo "$REPO" --json name --jq '.[].name')"; then
    printf '%sCould not read Actions secrets for %s (gh secret list failed).%s\n' "$RED" "$REPO" "$RESET" >&2
    return 1
  fi
  printf '%s\n' "$secrets"
}

banner "Mac release signing for $REPO"

stage "Apple Developer · team"
say "Releases are signed as your paid Apple Developer Program team."
open_url "https://developer.apple.com/account#MembershipDetailsCard"
step "Under Membership details, copy the Team ID: ten capital letters and digits."
ask TEAM_ID "Paste the Team ID:"
until [[ "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; do
  warn "A Team ID is ten capital letters and digits."
  ask TEAM_ID "Paste the Team ID:"
done
set_var APPLE_TEAM_ID "$TEAM_ID"
pause "Press Enter to continue."

stage "App Store Connect · notarization key"
say "GitHub Actions notarizes each Mac build with its own API key. The Developer role is enough,"
say "so this key cannot manage users, certificates or apps."
open_url "https://appstoreconnect.apple.com/access/integrations/api"
step "Open Team Keys and click Generate API Key (or +)."
step "Name it, for example \"MrStreamer releases\" (under 30 characters), choose Access: Developer, Generate."
step "Copy the Issuer ID shown above the list, and the new key's Key ID."
step "Download API Key. Apple offers the .p8 file only once; keep it open for the next stage."
ask ISSUER_ID "Paste the Issuer ID:"
until [[ "$ISSUER_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; do
  warn "An Issuer ID is a lowercase UUID."
  ask ISSUER_ID "Paste the Issuer ID:"
done
ask KEY_ID "Paste the Key ID:"
until [[ "$KEY_ID" =~ ^[A-Z0-9]{10}$ ]]; do
  warn "A Key ID is ten capital letters and digits."
  ask KEY_ID "Paste the Key ID:"
done
set_secret APPLE_API_ISSUER "$ISSUER_ID"
set_secret APPLE_API_KEY_ID "$KEY_ID"
pause "Press Enter to continue."

stage "GitHub · store the notarization key"
say "The private key goes straight from your browser into GitHub; nothing secret is typed here."
open_url "https://github.com/$REPO/settings/secrets/actions/new"
step "Name: APPLE_API_KEY_P8"
step "Secret: open AuthKey_${KEY_ID}.p8 in a text editor and paste all of it, BEGIN and END lines included."
step "Click Add secret. To replace an older key, edit APPLE_API_KEY_P8 in the list instead."
pause "Press Enter once it is saved."
while true; do
  repo_secrets="$(list_repo_secrets)"
  if grep -qx "APPLE_API_KEY_P8" <<< "$repo_secrets"; then
    break
  fi
  warn "$REPO has no APPLE_API_KEY_P8 secret yet."
  pause "Press Enter to check again."
done
note "  Delete the downloaded .p8 now. If the key is ever lost, revoke it and run this stage again."
pause "Press Enter to continue."

stage "Developer ID · signing identity"
say "GitHub Actions signs with its own Developer ID Application certificate. Its private key is"
say "generated on this machine and stored only in the repository secrets."
repo_secrets="$(list_repo_secrets)"
if grep -qx "MAC_CERTIFICATE_P12" <<< "$repo_secrets" && ! confirm "$REPO already has an identity. Replace it?"; then
  say "Keeping the current identity."
else
  node scripts/ci-signing-identity.ts request || true
  step "Only the Account Holder can create Developer ID certificates. Unless Apple issued it above:"
  open_url "https://developer.apple.com/account/resources/certificates/add"
  step "Save the request printed above as mr-streamer-ci.certSigningRequest on your computer."
  step "Choose Developer ID Application, then G2 Sub-CA, upload the request, Continue, Download."
  step "Copy the downloaded .cer to this machine."
  ask CER_PATH "Path of the .cer here (Enter to look it up with ASC_KEY_PATH instead):"
  if [[ -n "$CER_PATH" ]]; then
    node scripts/ci-signing-identity.ts finish --cer "$CER_PATH" || SKIPPED+=("Developer ID identity: node scripts/ci-signing-identity.ts finish --cer FILE")
  else
    node scripts/ci-signing-identity.ts finish || SKIPPED+=("Developer ID identity: node scripts/ci-signing-identity.ts finish")
  fi
fi
note "  Check everything with a release dry run, which signs and notarizes: label a pull request \"release dry run\"."
pause "Press Enter to finish."

finish
