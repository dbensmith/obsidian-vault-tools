# Plugin policy

This repository carries no plugin bundles and pins no plugin version or checksum. `config/plugins.json` names each plugin's upstream repository; `THIRD_PARTY.md` lists its licence.

## Seed-if-missing, never update

Setup downloads a plugin's latest upstream release assets (`main.js`, `manifest.json`, optional `styles.css`) only when a vault lacks that plugin's `manifest.json`. A plugin already present is never overwritten, downgraded, or repaired by setup, and check mode never downloads anything or reports a version difference. The same seed-if-missing rule applies to tracked plugin settings in `config/plugin-data/` and to the CodeScript Toolkit startup script.

The one exception is the Obsidian Linter's `data.json`: the canonical rules in `rules/obsidian-linter/data.json` are enforced on every setup run, unless that run uses `--no-sync`, which skips Sync and plugin deployment. Rules are this repository's own configuration, not upstream plugin code.

One seeded plugin is desktop-only by deliberate exception: `ai-image-analyzer` (its upstream manifest sets `isDesktopOnly: true`), seeded so Omnisearch can offer AI image indexing on desktop. It seeds and syncs like every other plugin; Obsidian mobile does not load it, and its analysis cache syncs with the vault. Every other default plugin is mobile-safe. See [Omnisearch](../plugins/omnisearch.md).

## Why the in-Obsidian updater owns versions

The CodeScript Toolkit startup script runs inside Obsidian at every startup and updates all plugins and themes. Giving version ownership to that single in-app updater avoids two writers racing (setup overwriting a newer plugin with an older download, or Obsidian updating one setup keeps reverting), works identically on mobile, and removes any need to vendor, pin, or checksum plugin binaries here. Plugin trust for the startup script is per device and never synced; see [CodeScript Toolkit](../plugins/codescript-toolkit.md).

## Licensing consequence

Because no plugin code is redistributed, no upstream licence texts or source offers ship in this repository. Each upstream licence applies to the copy downloaded from its repository on the machine where setup seeds it (for example, Notebook Navigator's GPL-3.0 applies to its seeded copy). Licences are listed in `THIRD_PARTY.md` and `docs/plugins/index.md`.
