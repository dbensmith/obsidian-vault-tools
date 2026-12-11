#!/usr/bin/env bash
# Bootstrap a machine without mise (Linux, WSL, macOS): install mise with its
# official installer, `mise trust`, `mise install`, then `mise run setup`.
# Idempotent; safe to re-run.
#
# Usage: ./bootstrap.sh [--role desktop|headless]
#
# The 1Password CLI is NOT installed or logged into by this script. If `op`
# is missing, the official install link is printed and the script stops
# before setup. On headless machines `op` uses `op signin` or a service
# account token (OP_SERVICE_ACCOUNT_TOKEN).
set -euo pipefail

ROLE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --role)
      [ $# -ge 2 ] || { echo "bootstrap: --role requires desktop|headless" >&2; exit 2; }
      ROLE="$2"; shift 2 ;;
    --role=*)
      ROLE="${1#--role=}"; shift ;;
    -h|--help)
      echo "Usage: $0 [--role desktop|headless]"
      echo "Install mise if missing, then mise trust && mise install && mise run setup."
      exit 0 ;;
    *)
      echo "bootstrap: unknown argument: $1 (try --help)" >&2; exit 2 ;;
  esac
done
if [ -n "$ROLE" ] && [ "$ROLE" != "desktop" ] && [ "$ROLE" != "headless" ]; then
  echo "bootstrap: --role must be desktop|headless (got: $ROLE)" >&2
  exit 2
fi

# Run everything from the repo root (this script's directory).
cd "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"

# --- mise (official installer only; no package-manager-specific paths) ---
if ! command -v mise >/dev/null 2>&1; then
  if [ -x "$HOME/.local/bin/mise" ]; then
    # Installed by a previous run but not on this shell's PATH yet.
    export PATH="$HOME/.local/bin:$PATH"
  else
    echo "==> mise not found; installing with the official installer (https://mise.run)"
    if ! command -v curl >/dev/null 2>&1; then
      echo "bootstrap: curl is required for the mise installer; install curl and re-run." >&2
      exit 1
    fi
    curl -fsSL https://mise.run | sh
    export PATH="$HOME/.local/bin:$PATH"
  fi
fi
command -v mise >/dev/null 2>&1 || { echo "bootstrap: mise still not on PATH after install (~/.local/bin/mise)." >&2; exit 1; }

echo "==> mise trust"
mise trust
echo "==> mise install"
mise install

# --- 1Password CLI: never installed/logged into here; stop before setup ---
if ! command -v op >/dev/null 2>&1; then
  echo "bootstrap: the 1Password CLI (\`op\`) is not installed; setup needs it to seed local config." >&2
  echo "Install it from the official instructions: https://developer.1password.com/docs/cli/get-started/" >&2
  echo "On a headless machine, sign in with \`op signin\` or set OP_SERVICE_ACCOUNT_TOKEN." >&2
  exit 1
fi

echo "==> mise run setup${ROLE:+ --role $ROLE}"
if [ -n "$ROLE" ]; then
  mise run setup -- --role "$ROLE"
else
  mise run setup
fi
echo "==> bootstrap complete"
