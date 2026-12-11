# obsidian-vault-tools

Cross-machine tooling for Obsidian vaults that sync through Obsidian Sync. It lints notes with each vault's own Obsidian Linter plugin so desktop, headless, and mobile see identical results; seeds mobile-safe plugins and the canonical Linter rules into every vault; syncs headless servers with Obsidian Headless; and installs agent hooks that lint every note an agent writes.

## Quick start

1. Clone this repository and enter it.
2. Sign in to 1Password (`op signin`, or unlock the desktop app). On a headless machine, use `op signin` or set `OP_SERVICE_ACCOUNT_TOKEN`.
3. Run the bootstrap script for your platform:
   - Windows: `.\bootstrap.ps1`
   - Linux/WSL: `./bootstrap.sh`
4. Bootstrap installs `mise` if missing, runs `mise trust` and `mise install`, stops before setup if `op` is missing, then runs `mise run setup`.
5. Verify the machine: `mise run setup:check` (exit 1 means drift; fix it with `mise run setup`).

Start with the [documentation index](docs/index.md).

Licence: not yet chosen.

This repository is public, but personal configuration stays on each machine: the gitignored local files hold only 1Password references, never secret values. The [privacy model](docs/explanation/privacy-model.md) explains the guards that keep personal data out of tracked files.
