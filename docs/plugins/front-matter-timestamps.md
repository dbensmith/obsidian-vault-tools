# Front Matter Timestamps (`front-matter-timestamps`)

Upstream: https://github.com/pookhaosc1/obsidian-front-matter-timestamps. This plugin owns the `created` and `updated` frontmatter values for edits made inside Obsidian. The Linter's yaml-timestamp dates stay off in the canonical rules, so the two never both write them (see [Obsidian Linter](obsidian-linter.md)).

## What setup seeds

- The `front-matter-timestamps` plugin, only if the vault lacks it (latest upstream release; never overwritten).
- Settings from `config/plugin-data/front-matter-timestamps.json`, only if the vault has no Front Matter Timestamps settings yet. The seeded settings name the properties `created` and `updated`, use the format `YYYY-MM-DDTHH:mm:ssZ` (the same timestamp core as the Linter rules, without the Linter's surrounding quotes: this plugin passes the string straight to Moment, so quotes would become part of the stamped value), stamp new notes including ones created with content already in them (for example by a template), and exclude the `templates` folder, matching the Linter's ignored folder. The delays keep the upstream defaults of one second.

## Who stamps what

- **In Obsidian (this plugin):** a new note gets `created` and `updated`. Later edits bump `updated` only when the editable content, excluding the `updated` value itself, differs from the content at the last stamp, so opening a note, browsing it, or typing and undoing back to the same content does not move `updated`. `created` is filled only when missing and is never rewritten.
- **Agent edits on disk (the agent hook):** after a successful post-edit lint, the hook stamps notes whose comparable content changed since the last stamp (see [the ledger](#the-agent-stamp-ledger)). Identical rewrites write nothing, and Stop/sweep runs never stamp, because they also cover in-app edits this plugin owns.
- **Lint runs:** never stamp. The canonical Linter rules set yaml-timestamp `date-created` and `date-modified` to false. Linting can still reorder frontmatter keys or reformat values; reordering alone does not count as a content change for either stamper.

## The agent stamp ledger

Filesystem edits made by an agent never pass through Obsidian, so the hook needs its own record of what was last stamped. It keeps one JSON ledger per machine, outside every vault, at `obsidian-vault-tools/frontmatter-stamp-ledger.json` under the machine's state directory (`%LOCALAPPDATA%` on Windows, `$XDG_STATE_HOME` or `~/.local/state` elsewhere — the same per-machine base the sync state uses). The ledger is local state: it is never committed or synced, and losing it only costs one stamp per note on its next agent touch.

Each entry is keyed by the note's absolute path (case-folded on Windows) and stores the comparable-content hash of the stamped file plus the stamped value. Comparable content is the whole file minus the `updated` line, with frontmatter grouped by top-level key so key order does not matter. A note stamps when that hash differs from the ledger entry; the stored hash is taken from the stamped file, so inserting a missing `created` does not stamp twice. With no entry there is no baseline, so the first agent touch of a note always stamps. Only the canonical `YYYY-MM-DDTHH:mm:ssZ` format stamps — a vault using any other Linter timestamp format is skipped — and a missing `created` is inserted with the same value as `updated`. Notes without frontmatter are skipped. Stamp failures are reported as `stamp: <reason>` on stderr and never block the agent or change the hook's exit code.

## What you must do

Nothing per device. The plugin and its settings reach desktop and mobile through Obsidian Sync, and the plugin is not desktop-only upstream.

Setup seeds settings only into a vault that has none yet, so changed seeded settings do not reach a vault that already has Front Matter Timestamps settings. To adopt new seeded settings in such a vault, close Obsidian, delete the vault's `.obsidian/plugins/front-matter-timestamps/data.json`, run `mise run setup`, and reopen Obsidian — or make the equivalent edits in the plugin's settings UI.

## What not to change

- Do not turn the Linter's yaml-timestamp dates back on in a vault. Setup enforces the canonical rules (dates off) on every run, and two owners writing `updated` would fight: the Linter stamps on lint passes and saves, this plugin only on real content changes.
- Keep the property names and format aligned across this plugin's seeded settings, the canonical Linter keys and format in `rules/obsidian-linter/data.json`, and the agent stamp, which reads the Linter settings to find the `updated` key and render the canonical format. Renaming `created`/`updated` means changing all three.
- Keep `templates` timestamp-free. A template's `created` would be copied into each new note from it and never rewritten, because stamps only fill missing values.
