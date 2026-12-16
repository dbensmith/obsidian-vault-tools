# obsidian-vault-tools

Cross-machine tooling for Obsidian vaults that sync through Obsidian Sync. It lints notes with each vault's own Obsidian Linter plugin so desktop, headless, and mobile see identical results; seeds the default plugins (mobile-safe, plus the documented desktop-only AI Image Analyzer for Omnisearch) and the canonical Linter rules into every vault; syncs headless servers with Obsidian Headless; and installs agent hooks that lint every note an agent writes.

## Quick start

1. Clone this repository and enter it.
2. Sign in to 1Password (`op signin`, or unlock the desktop app). On a headless machine, use `op signin` or set `OP_SERVICE_ACCOUNT_TOKEN`.
3. Run the bootstrap script for your platform:
   - Windows: `.\bootstrap.ps1`
   - Linux/WSL/macOS: `./bootstrap.sh`
   To force the role for that bootstrap's setup run, pass `--role`: `./bootstrap.sh --role headless` (Windows: `.\bootstrap.ps1 --role headless`). The role is not persisted; later runs resolve it again.
4. Bootstrap installs `mise` if missing, runs `mise trust` and `mise install`, stops before setup if `op` is missing, then runs `mise run setup`.
5. Verify the machine: `mise run setup:check` (exit 0 means it matches; exit 1 means drift when the config loads; exit 2 means a step failed, including a fresh clone with no local config yet. Fix drift with `mise run setup`).

Start with the [documentation index](docs/index.md).

Licence: [MIT](LICENSE). Third-party code and plugins: [THIRD_PARTY.md](THIRD_PARTY.md).

This repository is public, but personal configuration stays on each machine: the gitignored local files hold only 1Password references, never secret values. The [privacy model](docs/explanation/privacy-model.md) explains the guards that keep personal data out of tracked files.
