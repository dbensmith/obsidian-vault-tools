# Configuration

## `config/sync.config.json` (tracked defaults)

| Key | Meaning |
| --- | --- |
| `role` | `auto`, `desktop`, or `headless`. Resolution order: explicit `--role` → `OBSIDIAN_MACHINE_ROLE` → this configured `role` → auto-detect. Auto-detect means desktop on Windows/macOS and on Linux with a GUI (`DISPLAY` or `WAYLAND_DISPLAY` set), otherwise headless. An invalid `--role` value, or a non-blank invalid `OBSIDIAN_MACHINE_ROLE`, is a usage error (exit 2); a blank `OBSIDIAN_MACHINE_ROLE` counts as unset, and an unrecognised configured value (including `auto`) falls through to auto-detect. `--role` applies to that one setup run only and is never persisted. |
| `root` | Folder holding the vaults. A leading `~` expands to your home directory, an absolute path is used as-is, and a relative path resolves against this repository root. Default in the tracked file: `~/Obsidian`. |
| `deviceName` | Headless device name passed to `ob`. `{hostname}` is replaced with the machine hostname. Tracked default: `{hostname} (headless)`. |
| `headless.syncInterval` | systemd timer interval for headless sync, as a systemd time span (`3min`, `90s`, `1h 30min`, or a bare number of seconds). Tracked default: `3min`. An invalid value makes setup fail. |
| `defaults.mode` | Sync mode passed to `ob sync-config` (tracked default `bidirectional`; first link downloads in `pull-only`, then applies this mode). |
| `defaults.conflictStrategy` | Conflict strategy passed to `ob sync-config` (tracked default `merge`). |
| `defaults.fileTypes` | File types synced by headless sync (tracked default: `image`, `audio`, `video`, `pdf`, `unsupported`). |
| `defaults.configs` | `.obsidian` config sections that sync. Must keep `community-plugin` and `community-plugin-data`, or plugins and Linter rules do not reach mobile. `setup:check` (both roles) reports drift when this repository config's effective list omits either one; applying headless sync settings re-adds them. Desktop setup never applies or repairs synced configs, so on desktop the configured list itself must be correct. |
| `defaults.excludedFolders` | Folders excluded from headless sync (tracked default: empty). |
| `vaults` | Empty in the tracked file. The real list lives in the local override. |

## `config/sync.config.local.json` (gitignored local override)

Top-level keys replace the tracked values, except `defaults`, whose keys merge shallowly over the tracked `defaults`. Each `vaults` entry:

| Key | Meaning |
| --- | --- |
| `folder` | Local vault folder name under `root`. Required unless `path` is set. |
| `remoteVault` | Remote vault name in your Obsidian account. `config:init` defaults it to `folder` unless the item carries an `obsidian-vault-tools/remote/<name>` tag. |
| `path` | Optional vault path; overrides `root` + `folder`. An absolute path is used as-is, a leading `~/` expands to your home directory, and a relative path resolves under the configured `root`. |
| `sync` | Optional per-vault overrides using the `defaults.*` keys above; merged over `defaults`. |

```json
{
  "vaults": [
    { "folder": "Notes", "remoteVault": "Notes" },
    { "folder": "Work", "remoteVault": "Work", "sync": { "mode": "pull-only" } }
  ]
}
```

A plain string entry such as `"Notes"` in `vaults` is shorthand for `{ "folder": "Notes" }`.

Never store secrets in this file. The loader drops any `secrets` block and any per-vault `e2eePassword` key. The machine role is resolved fresh on each run (see `role` above) and is not stored in this repository or in a vault.

## `config/plugins.json`

```json
{ "plugins": [{ "id": "<plugin-id>", "repo": "<owner>/<repo>" }] }
```

`id` must match the upstream manifest `id`. `repo` is the GitHub `owner/name`. No version or checksum is pinned. The upstream manifest's `isDesktopOnly` must be `false` for mobile (setup does not check this).

## `config/plugin-data/<id>.json`

Tracked settings for plugins other than the Linter. Setup seeds each file as the vault's plugin `data.json` only when the vault has none yet; it never overwrites existing settings. Present today: `fix-require-modules.json`, `obsidian-custom-attachment-location.json`, `advanced-rename-and-delete-handler.json`. The Linter is excluded here; its `data.json` always comes from `rules/obsidian-linter/data.json`.

## `config/framework.config.example.json`

An example of the per-vault framework config. To use it, copy it to `scripts/framework.config.json` in a vault and change it for that vault. The config lives in the vault, not in this repository, so Obsidian Sync carries it to every machine. See [Documentation framework checks](framework.md) for the keys.

## `config/secrets.env.tpl` (gitignored)

One `NAME=value` line per secret, with the 1Password vault and item name in a comment above the line (for audit). Values are `op://` references, never secret values; see `config/secrets.env.tpl.example`.

| Variable | Meaning |
| --- | --- |
| `OBSIDIAN_EMAIL` | Obsidian account username (`op://<vault-id>/<item-id>/username`) |
| `OBSIDIAN_PASSWORD` | Obsidian account password (`op://<vault-id>/<item-id>/password`) |
| `OBSIDIAN_MFA` | Account one-time password (`op://<vault-id>/<item-id>/one-time password?attribute=otp`) |
| `OBSIDIAN_E2EE_<FOLDER>` | End-to-end encryption password for one vault folder, e.g. `OBSIDIAN_E2EE_NOTES`. `<FOLDER>` is the folder name upper-cased, with every non-alphanumeric character replaced by `_` (`my-vault` → `MY_VAULT`) |

A plain (non-reference) value in the environment or in the template is used directly for that name and skips `op` entirely for it (the environment wins over the template; if every name in a batch is already plain, no `op` process spawns at all).

## Environment variables you may set

Blank (whitespace-only) `OBSIDIAN_*` values count as unset.

| Variable | Meaning |
| --- | --- |
| `OBSIDIAN_MACHINE_ROLE` | `desktop` or `headless`; overrides the configured `role` but not an explicit `--role`. A non-blank invalid value is a usage error (exit 2) |
| `OBSIDIAN_VAULT` | Single-vault override for lint tasks (behind `--vault`); a leading `~/` expands. Agent hooks also treat it as an extra vault |
| `OBSIDIAN_LINT_EXTRA_VAULTS` | Extra candidate vaults for lint, separated by your platform's path separator; entries are trimmed and a leading `~/` expands |
| `OBSIDIAN_LINT_BACKEND` | `auto`, `cli`, or `headless` lint backend; the `--backend` flag wins over this variable |
| `OBSIDIAN_JSON_PATH` | Path to Obsidian's `obsidian.json` (the open-vault registry); overrides the per-OS default read by setup and lint |
| `OBSIDIAN_CLI` | Path to the Obsidian CLI binary; used only when that path exists, otherwise ignored |
| `OBSIDIAN_EXE` | Path to the Obsidian app executable; used only when that path exists, otherwise ignored |
| `OBSIDIAN_LINTER_DEPS` | Where the headless Linter dependencies live (outside every vault); defaults to the per-machine cache directory, or the gitignored repo-local `.cache/obsidian-linter-deps` installed by `mise run check` when present and current |
| `OBSIDIAN_VAULT_TOOLS_CONFIG_FILE` | Hook-only: which tracked config file the agent hook reads |
| `OBSIDIAN_VAULT_TOOLS_LOCAL_CONFIG_FILE` | Hook-only: which local config file the agent hook reads |
| `OP_SERVICE_ACCOUNT_TOKEN` | Headless 1Password authentication where `op signin` is not used |
