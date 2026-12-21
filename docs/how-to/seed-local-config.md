# Seed local config from 1Password

Local config is personal and gitignored. Seeding creates it from tagged 1Password items with one `op` process and one possible prompt.

## Tag items once in 1Password

| Item | Tags |
| --- | --- |
| Obsidian account | `obsidian-vault-tools/account` (exactly one item) |
| Each vault's end-to-end encryption password | `obsidian-vault-tools/e2ee` and either `obsidian-vault-tools/vault/<folder>` or the item's `username` field (exactly one per folder) |
| Remote vault name differs from the folder (optional) | `obsidian-vault-tools/remote/<name>` (`<name>` replaces `<folder>` as the remote vault name) |

`<folder>` is the local vault folder name, for example `Notes`.

## Seed the files

1. Sign in to 1Password. Unlock the desktop app, or run `op signin`. On a headless machine, use `op signin` or set `OP_SERVICE_ACCOUNT_TOKEN`.
2. Run `mise run config:init`. It runs one `op item list` call and writes:
   - `config/secrets.env.tpl`: `op://` references only, never secret values, with the vault and item name in a comment above each line.
   - `config/sync.config.local.json`: one `vaults` entry per tagged E2EE item.
3. Run `mise run config:check`. It verifies both files exist and parse, then resolves every reference in one `op run` process. It prints variable names and presence only, never values. The one-time password is checked for presence only; its 30-second window applies when it is used.

If both files already exist, `config:init` refuses to overwrite them — and checks that before calling `op`, so a refused run spends no 1Password prompt. If exactly one file exists, it seeds only the missing one and leaves the other untouched, with no `--force` needed. Re-run it with `--force` to re-seed both:

```text
mise run config:init -- --force
```

To seed by hand instead, copy `config/secrets.env.tpl.example` and `config/sync.config.local.example.json` to the local filenames and replace the placeholders. See [Configuration](../reference/configuration.md).
