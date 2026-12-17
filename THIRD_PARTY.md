# Third-party plugins

This repository redistributes no plugin code: it carries no plugin
bundles (`main.js`/`manifest.json`/`styles.css` copies) and pins no
plugin version or checksum. When `mise run setup` seeds a plugin that
is missing from a vault, it downloads the latest release assets
directly from the upstream repositories listed in
`config/plugins.json` (the single source of truth for plugin ids and
repos). Plugins already present in a vault are never overwritten;
the CodeScript Toolkit startup script in `config/codescript-toolkit/`
keeps them current inside Obsidian. The startup script is not this repo's
own code: see "Startup script" below.

| Plugin id | Upstream repository | Licence |
| --------- | ------------------- | ------- |
| `obsidian-linter` | https://github.com/platers/obsidian-linter | MIT |
| `front-matter-timestamps` | https://github.com/pookhaosc1/obsidian-front-matter-timestamps | MIT |
| `obsidian-custom-attachment-location` | https://github.com/mnaoumov/obsidian-custom-attachment-location | MIT |
| `advanced-rename-and-delete-handler` | https://github.com/mnaoumov/obsidian-advanced-rename-and-delete-handler | MIT |
| `notebook-navigator` | https://github.com/johansan/notebook-navigator | GPL-3.0 |
| `omnisearch` | https://github.com/scambier/obsidian-omnisearch | GPL-3.0 |
| `text-extractor` | https://github.com/scambier/obsidian-text-extractor | GPL-3.0 |
| `ai-image-analyzer` | https://github.com/Swaggeroo/obsidian-ai-image-analyzer | GPL-3.0 |
| `ai-providers` | https://github.com/pfrankov/obsidian-ai-providers | MIT |
| `fix-require-modules` | https://github.com/mnaoumov/obsidian-codescript-toolkit | MIT |

Licences are those of the upstream repositories above. Because this
repo ships no copies of the plugins, no licence texts or source
offers are redistributed here; each GPL-3.0 plugin above (Notebook
Navigator, Omnisearch, Text Extractor, AI Image Analyzer) applies
its terms to the copy downloaded from its upstream repository on
the machine where setup seeds it.

## Startup script

`config/codescript-toolkit/update-plugins-startup.js` is a short
snippet written by Abi (Obsidian Forum user Abisheik), posted in June
2026 at
https://forum.obsidian.md/t/use-codescript-toolkit-to-automatically-update-all-plugins-and-themes-on-obsidian-startup/104113/4.
It is included unchanged apart from an attribution header. The post
states no licence, so the repository's MIT licence does not cover this
file; all credit and rights stay with its author.

## Runtime npm dependencies

`mise run setup` installs these per machine for the headless Linter
runner (`scripts/obsidian-linter/package.json`); the repo does not
redistribute them.

| Package | Licence |
| ------- | ------- |
| `entities` | BSD-2-Clause |
| `moment` | MIT |
