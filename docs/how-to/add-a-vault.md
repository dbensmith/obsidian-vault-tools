# Add a vault

A vault entry names a local folder and the remote vault it syncs with.

1. Create the remote vault in your Obsidian Sync account, if it does not exist yet.
2. Make sure the local folder exists under the configured root (default `~/Obsidian/<folder>`), or set the vault's `path` in the local config.
3. Give the vault an end-to-end encryption item in 1Password, tagged `obsidian-vault-tools/e2ee`, with the vault name in either `obsidian-vault-tools/vault/<folder>` or the item's `username` field. Add `obsidian-vault-tools/remote/<name>` only if the remote name differs from `<folder>`.
4. Seed or edit the local config:
   - Fastest: `mise run config:init -- --force`, then `mise run config:check`.
   - By hand: add `{ "folder": "<folder>", "remoteVault": "<remote>" }` to `vaults` in `config/sync.config.local.json`, and add one `OBSIDIAN_E2EE_<FOLDER>=op://<vault-id>/<item-id>/password` line to `config/secrets.env.tpl`, where `<FOLDER>` is the folder name upper-cased with every non-alphanumeric character replaced by `_`.
5. Run `mise run setup`.
   - Desktop: setup verifies Sync only. If the vault is not connected, follow its printed step in Obsidian (Settings → Sync → Connect to remote vault), then re-run.
   - Headless: setup links the vault, downloads first in pull-only mode, then applies the configured sync mode.
6. Run `mise run setup:check` and confirm there is no drift for the new vault.

Optional per-vault sync overrides go in the entry's `sync` object (same keys as `defaults` in `config/sync.config.json`; see [Configuration](../reference/configuration.md)). Keep `community-plugin` and `community-plugin-data` in the effective `configs` list, because plugins and Linter rules reach mobile through Sync: `setup:check` reports drift when this repository config's effective list omits either one (both roles), and applying headless sync settings re-adds them, but desktop setup never repairs synced configs, so the configured list itself must be correct.
