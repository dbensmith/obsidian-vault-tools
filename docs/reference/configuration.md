# Configuration

## `config/sync.config.json` (tracked defaults)

| Key | Meaning |
| --- | --- |
| `role` | `auto`, `desktop`, or `headless`. `auto` resolves to desktop on Windows/macOS and on Linux with a GUI (`DISPLAY` or `WAYLAND_DISPLAY` set), otherwise headless. The `OBSIDIAN_MACHINE_ROLE` environment variable overrides this value. |
| `root` | Folder holding the vaults. A leading `~` expands to your home directory, an absolute path is used as-is, and a relative path resolves against this repository root. Default in the tracked file: `~/Obsidian`. |
| `deviceName` | Headless device name passed to `ob`. `{hostname}` is replaced with the machine hostname. Tracked default: `{hostname} (headless)`. |
| `headless.syncInterval` | systemd timer interval for headless sync, as a systemd time span. Tracked default: `3min`. |
| `defaults.mode` | Sync mode passed to `ob sync-config` (tracked default `bidirectional`; first link downloads in `pull-only`, then applies this mode). |
| `defaults.conflictStrategy` | Conflict strategy passed to `ob sync-config` (tracked default `merge`). |
| `defaults.fileTypes` | File types synced by headless sync (tracked default: `image`, `audio`, `video`, `pdf`, `unsupported`). |
| `defaults.configs` | `.obsidian` config sections that sync. Must keep `community-plugin` and `community-plugin-data` (setup re-adds them and reports drift without them), or plugins and Linter rules do not reach mobile. |
| `defaults.excludedFolders` | Folders excluded from headless sync (tracked default: empty). |
| `vaults` | Empty in the tracked file. The real list lives in the local override. |

## `config/sync.config.local.json` (gitignored local override)

Top-level keys replace the tracked values, except `defaults`, whose keys merge shallowly over the tracked `defaults`. Each `vaults` entry:

| Key | Meaning |
| --- | --- |
| `folder` | Local vault folder name under `root`. Required unless `path` is set. |
| `remoteVault` | Remote vault name in your Obsidian account. `config:init` defaults it to `folder` unless the item carries an `obsidian-vault-tools/remote/<name>` tag. |
| `path` | Optional absolute (or `~/`-prefixed) vault path; overrides `root` + `folder`. |
| `sync` | Optional per-vault overrides using the `defaults.*` keys above; merged over `defaults`. |

```json
{
  "vaults": [
    { "folder": "Notes", "remoteVault": "Notes" },
    { "folder": "Work", "remoteVault": "Work", "sync": { "mode": "pull-only" } }
  ]
}
```

Never store secrets in this file. The loader drops any `secrets` block and any per-vault `e2eePassword` key. Machine-local state (resolved role) lives outside the repository and is never synced.

## `config/plugins.json`

```json
{ "plugins": [{ "id": "<plugin-id>", "repo": "<owner>/<repo>" }] }
```

`id` must match the upstream manifest `id`. `repo` is the GitHub `owner/name`. No version or checksum is pinned. The upstream manifest's `isDesktopOnly` must be `false` for mobile (setup does not check this).

## `config/plugin-data/<id>.json`

Tracked settings for plugins other than the Linter. Setup seeds each file as the vault's plugin `data.json` only when the vault has none yet; it never overwrites existing settings. Present today: `fix-require-modules.json`, `obsidian-custom-attachment-location.json`, `advanced-rename-and-delete-handler.json`. The Linter is excluded here; its `data.json` always comes from `rules/obsidian-linter/data.json`.

## `config/secrets.env.tpl` (gitignored)

One `NAME=value` line per secret, with the 1Password vault and item name in a comment above the line (for audit). Values are `op://` references, never secret values; see `config/secrets.env.tpl.example`.

| Variable | Meaning |
| --- | --- |
| `OBSIDIAN_EMAIL` | Obsidian account username (`op://<vault-id>/<item-id>/username`) |
| `OBSIDIAN_PASSWORD` | Obsidian account password (`op://<vault-id>/<item-id>/password`) |
| `OBSIDIAN_MFA` | Account one-time password (`op://<vault-id>/<item-id>/one-time password?attribute=otp`) |
| `OBSIDIAN_E2EE_<FOLDER>` | End-to-end encryption password for one vault folder, e.g. `OBSIDIAN_E2EE_NOTES`. `<FOLDER>` is the folder name upper-cased, with every non-alphanumeric character replaced by `_` (`my-vault` → `MY_VAULT`) |

A plain (non-reference) value already set in the environment wins for that name and skips `op` entirely for it.

## Environment variables you may set

| Variable | Meaning |
| --- | --- |
| `OBSIDIAN_MACHINE_ROLE` | `desktop` or `headless`; overrides the configured `role` |
| `OBSIDIAN_JSON_PATH` | Path to Obsidian's `obsidian.json` (the open-vault registry); overrides the per-OS default read by setup and lint |
| `OP_SERVICE_ACCOUNT_TOKEN` | Headless 1Password authentication where `op signin` is not used |
