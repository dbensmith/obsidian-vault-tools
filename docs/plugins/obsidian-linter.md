# Obsidian Linter (`obsidian-linter`)

Upstream: https://github.com/platers/obsidian-linter.

## What setup seeds and enforces

- The `obsidian-linter` plugin, only if the vault lacks it (latest upstream release; never overwritten).
- The rules in `rules/obsidian-linter/data.json` as the vault's plugin `data.json`. Setup enforces this canonical copy on every run, unless that run uses `--no-sync`.

## What you must do

Nothing per device. The plugin and its rules reach desktop and mobile through Obsidian Sync.

To change rules, edit `rules/obsidian-linter/data.json` in this repository and run `mise run lint:rules:sync` (see [Change Linter rules](../how-to/change-linter-rules.md)).

## What not to change

Do not change rules in Obsidian's Linter settings. Setup overwrites the vault's `data.json` with the canonical copy on the next run (unless that run uses `--no-sync`), so in-app changes are lost. Change the rules in this repository instead.
