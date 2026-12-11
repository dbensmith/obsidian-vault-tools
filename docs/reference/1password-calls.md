# 1Password calls

Batching rule: at most one `op` process per batch of secrets. Each `op` process can trigger its own desktop-app approval prompt, so tools never resolve secrets one at a time. A name whose value is already a plain value in the environment or in the template is excluded from the batch and skips `op` entirely; if every name in a batch is already plain, no `op` process spawns at all. Resolved values are never cached; the one-time password is re-resolved immediately before use because it expires in about 30 seconds.

| Task | `op` use |
| --- | --- |
| `config:init` | Exactly one `op item list` process for the whole seeding (one possible prompt; zero with `--from-json`, and zero when both files exist and it refuses before calling `op`) |
| `config:check` | Exactly one `op run` process; prints variable names only, never values |
| `setup` | Seeds missing local config with the `config:init` one-call logic. Headless only: the account batch (`OBSIDIAN_EMAIL`, `OBSIDIAN_PASSWORD`, `OBSIDIAN_MFA`) resolves in one `op run` immediately before `ob login`, with one fresh-batch retry on an MFA error; the end-to-end passwords for all vaults needing a link resolve in one batch before linking. Desktop checks read references only and spawn no `op` process |
| `setup:check` | No `op` process. Missing local config is reported as drift, and headless check mode resolves no secrets |
| `lint`, `lint:fix`, `lint:diff`, `lint:all` | No `op` process; lint reads each vault's plugin files |
| `lint:rules:sync`, `lint:rules:check` | No `op` process |
| `sync:headless`, `sync:headless:dry` | No `op` process; `ob` uses its existing signed-in session from setup |
| `github:protect`, `github:protect:check` | No `op` process; these use `gh` |
| `check`, `test` | No `op` process |

On headless machines there is no desktop app to approve prompts: `op` uses `op signin` or `OP_SERVICE_ACCOUNT_TOKEN`. The one-process-per-batch rule still applies.
