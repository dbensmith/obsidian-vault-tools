# Commands

Every task in `mise.toml`. Run from this repository root unless the task says the current directory.

| Task | What it does | Reads | Writes |
| --- | --- | --- | --- |
| `setup` | Per-machine setup: seed missing local config (one `op` call), git hooks path, Linter deps, agent hooks, and Sync/plugin deployment for this machine's role | `config/sync.config.json`, `config/sync.config.local.json` (or seeds it), `config/secrets.env.tpl` references via `op`, `config/plugins.json`, `config/plugin-data/`, `rules/obsidian-linter/data.json`, `config/codescript-toolkit/update-plugins-startup.js` | Local config if missing; Linter deps outside vaults; agent hook files in your home directory; vault `.obsidian/plugins/`, enforced Linter `data.json`, `community-plugins.json`, `app.json`, seeded startup script; headless: `ob` link/settings and systemd user units; this repo's `core.hooksPath` if unset |
| `config:init` | Seed gitignored local config from 1Password with exactly one `op item list` call (extra args: `--force`, `--dry-run`, `--from-json <file>`) | Tagged 1Password items via `op` (or the `--from-json` file) | `config/secrets.env.tpl`, `config/sync.config.local.json` (refuses to overwrite without `--force`) |
| `config:check` | Verify local config files exist and parse, and every secret reference resolves (one `op run`, names only, never values) | `config/secrets.env.tpl`, `config/sync.config.local.json` | Nothing |
| `check` | The CI gate: all tests, the PII guard, and `node --check` on every `.cjs` file | Tests and tracked files | Nothing in the repository |
| `setup:check` | Check per-machine setup without changing anything (exit 1 on drift); verifies hooks on a scratch note in a temporary vault | All `setup` targets: local config, hook files, vaults, Sync status, systemd units (headless) | Nothing (temporary scratch vault only, deleted after) |
| `lint` | Check notes with the Obsidian Linter without changing them (extra args: note paths relative to your current directory) | Each target vault's Linter plugin and `data.json`; the named notes | Nothing |
| `lint:fix` | Lint and fix notes in place (extra args: note paths relative to your current directory) | Same as `lint` | The named notes |
| `lint:diff` | Show what the Linter would change, without changing notes (extra args: note paths relative to your current directory) | Same as `lint` | Nothing |
| `lint:all` | Lint and fix every vault configured in `config/sync.config.local.json` | Same as `lint`, for every configured vault | Notes in every configured vault |
| `lint:rules:sync` | Push the canonical Linter rules to every configured vault | `rules/obsidian-linter/data.json` | Each vault's `.obsidian/plugins/obsidian-linter/data.json` |
| `lint:rules:check` | Check every configured vault's Linter rules against the canonical copy (exit 1 on drift) | `rules/obsidian-linter/data.json`; each vault's copy | Nothing |
| `test` | Run every `*.test.cjs` test in this repository | Test files | Nothing itself (tests use temp directories and fakes) |
| `sync:headless` | Headless only: lint changed notes, then run one Obsidian Headless sync per configured vault | Local config; vault notes changed since the last successful run; each vault's Linter plugin | Lint fixes in vault notes; per-machine sync state (outside vaults); the remote vaults via `ob` |
| `sync:headless:dry` | Headless only: lint check of changed notes, no sync (extra arg: `--dry-run` is built in) | Same as `sync:headless` | Nothing |
| `github:protect` | Apply the `main` branch ruleset (`.github/rulesets/main.json`) to this GitHub repository via `gh` | `.github/rulesets/main.json`; the live ruleset on GitHub | The GitHub ruleset (create or update; no-op if it matches) |
| `github:protect:check` | Check the GitHub `main` ruleset against `.github/rulesets/main.json` (exit 1 on drift) | `.github/rulesets/main.json`; the live ruleset on GitHub | Nothing |

Desktop lint tasks use the official Obsidian CLI through the app when available and fall back to the headless runner otherwise. Headless lint tasks always use the headless runner.

## Flags and targets

The scripts behind the tasks (except `test`) reject an unknown option, a missing value, and a value on a boolean flag: they print the usage text and exit 2. `--help` prints usage and exits 0 (for example `mise run lint:rules:sync -- --help`). `test` is plain `node --test`.

Desktop setup enforces each vault's Linter `data.json` in the `Plugins <folder>` step, which also seeds missing plugins and `app.json`; there is no separate Linter-rules step in desktop output. `lint:rules:*` remains the standalone rules tasks.

Lint tasks resolve relative targets from the current directory first, then the vault. Duplicates lint once and order is deterministic; unreadable subfolders are skipped instead of aborting the run. `--vault` and `OBSIDIAN_VAULT` expand a leading `~/`, and `OBSIDIAN_LINT_EXTRA_VAULTS` adds candidate vaults for both backends.
