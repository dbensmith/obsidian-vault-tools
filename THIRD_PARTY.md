# Third-party plugins

This repository redistributes no plugin code: it carries no plugin
bundles (`main.js`/`manifest.json`/`styles.css` copies) and pins no
plugin version or checksum. When `mise run setup` seeds a plugin that
is missing from a vault, it downloads the latest release assets
directly from the upstream repositories listed in
`config/plugins.json` (the single source of truth for plugin ids and
repos). Plugins already present in a vault are never overwritten;
the CodeScript Toolkit startup script in `config/codescript-toolkit/`
keeps them current inside Obsidian. The startup script itself is this
repo's own file (origin linked in its `README.txt`), not upstream
plugin code.

| Plugin id | Upstream repository | Licence |
| --------- | ------------------- | ------- |
| `obsidian-linter` | https://github.com/platers/obsidian-linter | MIT |
| `obsidian-custom-attachment-location` | https://github.com/mnaoumov/obsidian-custom-attachment-location | MIT |
| `advanced-rename-and-delete-handler` | https://github.com/mnaoumov/obsidian-advanced-rename-and-delete-handler | MIT |
| `notebook-navigator` | https://github.com/johansan/notebook-navigator | GPL-3.0 |
| `fix-require-modules` | https://github.com/mnaoumov/obsidian-codescript-toolkit | MIT |

Licences are those of the upstream repositories above. Because this
repo ships no copies of the plugins, no licence texts or source
offers are redistributed here; Notebook Navigator's GPL-3.0 terms
apply to the copy downloaded from its upstream repository on the
machine where setup seeds it.
