# Obsidian Linter (`obsidian-linter`)

Upstream: https://github.com/platers/obsidian-linter.

## What setup seeds and enforces

- The `obsidian-linter` plugin, only if the vault lacks it (latest upstream release; never overwritten).
- The rules in `rules/obsidian-linter/data.json` as the vault's plugin `data.json`. Setup enforces this canonical copy on every run, unless that run uses `--no-sync`.

## Ignored files

The canonical rules skip these files in every vault:

- `index.md` files.
- The folder `templates/` at the vault root. A template must not get `created` and `updated` values, because each new note from the template copies them. Front Matter Timestamps excludes the same folder in its seeded settings.

## Timestamps are delegated

The canonical rules turn yaml-timestamp's `date-created` and `date-modified` off, so linting never changes `created` or `updated`. [Front Matter Timestamps](front-matter-timestamps.md) owns both values for in-app edits, and the agent hook stamps agent edits after a successful post-edit lint (see [Agent hooks](../reference/agent-hooks.md)). The yaml-timestamp rule stays enabled with its keys and format, which the agent stamp reads to find the `updated` key.
- The Evernote migration template `scripts/evernote_migration/template.md`.

## What you must do

Nothing per device. The plugin and its rules reach desktop and mobile through Obsidian Sync.

To change rules, edit `rules/obsidian-linter/data.json` in this repository and run `mise run lint:rules:sync` (see [Change Linter rules](../how-to/change-linter-rules.md)).

## What not to change

Do not change rules in Obsidian's Linter settings. Setup overwrites the vault's `data.json` with the canonical copy on the next run (unless that run uses `--no-sync`), so in-app changes are lost. Change the rules in this repository instead.
