# Privacy model

This repository is public. Personal data stays out by construction, not by redaction after the fact:

- Tracked files contain only generic placeholders: vaults named `Notes` and `Work`, paths such as `~/Obsidian/Notes`, and 1Password references such as `op://<vault-id>/<item-id>/password`. Apart from the one exception below, no real usernames, home paths, email addresses, domains, hostnames, IP addresses, or 1Password vault or item names or IDs.
- The only account name in tracked files is the repository owner's own GitHub namespace, used by `renovate.json` to extend a shared preset; it is public anyway as the repository's own URL.
- Personal configuration is gitignored and generated per machine: `config/secrets.env.tpl`, `config/sync.config.local.json`, `config/pii-guard.local.txt`, `mise.local.toml`, and `.env` files never enter git. Tracked `.example` files show the shapes with placeholders.
- The secrets file holds references, not values. A comment above each line records the 1Password vault and item name, so the owner can audit what a reference points at without resolving it.
- Values resolve just in time, in batches of at most one `op` process per batch (one possible prompt), are never cached (the one-time password expires in about 30 seconds), and are redacted from errors and logs. Per-machine state (sync timestamps, locks) lives outside every vault and is never synced; the machine role is resolved fresh on each run and stored nowhere.
- Two automated guards check tracked files: the PII guard (in `mise run check` and as a pre-commit hook on staged blobs, enabled by setup) flags home paths, emails, real `op://` segments and 1Password-style IDs, non-documentation IPv4 addresses, and literals from the gitignored deny-list file; the `gitleaks` CI job scans the full history for secrets.
