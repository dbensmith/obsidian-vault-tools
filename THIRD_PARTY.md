# Third-party plugin bundles

The pinned plugin bundles in `scripts/obsidian-plugins/<id>/` are copied
from their upstream releases and deployed into each vault's `.obsidian/`
by `mise run setup` (via `scripts/obsidian-plugins/deploy.cjs`), which
verifies every file against `scripts/obsidian-plugins/checksums.json`
before copying. Obsidian Sync then carries them to mobile devices, so
every bundled plugin is mobile-safe (`isDesktopOnly: false` in its
`manifest.json`).

| Plugin | Version | Upstream | Licence |
| ------ | ------- | -------- | ------- |
| Custom Attachment Location (`obsidian-custom-attachment-location`) | 17.4.1 | https://github.com/mnaoumov/obsidian-custom-attachment-location | MIT |
| Advanced Rename and Delete Handler (`advanced-rename-and-delete-handler`) | 3.5.2 | https://github.com/mnaoumov/obsidian-advanced-rename-and-delete-handler | MIT |
| Notebook Navigator (`notebook-navigator`) | 3.5.1 | https://github.com/johansan/notebook-navigator | GPL-3.0 — see flag below |
| CodeScript Toolkit startup script (`obsidian-codescript-toolkit`, not a plugin bundle) | n/a | https://github.com/mnaoumov/obsidian-codescript-toolkit | MIT (upstream plugin); script copied from a forum post — see below |

Versions and authors are taken from each bundle's `manifest.json`
(Custom Attachment Location: mnaoumov, created by RainCat1998;
Advanced Rename and Delete Handler: mnaoumov; Notebook Navigator:
Johan Sanneblad). Licences were read from the upstream repositories
above.

## Per-plugin notes

### obsidian-custom-attachment-location 17.4.1 — MIT

Why it is bundled: attachment-folder behaviour for the whole vault
stack (see `B1_SAFE_APP_SETTINGS` in `scripts/obsidian-plugins/deploy.cjs`).
Mobile-safe; deployed by setup; checksummed.

### advanced-rename-and-delete-handler 3.5.2 — MIT

Why it is bundled: keeps links and attachment files consistent when
notes or folders are renamed or deleted, on desktop and mobile.
Mobile-safe; deployed by setup; checksummed.

### notebook-navigator 3.5.1 — GPL-3.0 ⚠ flagged

Why it is bundled: two-pane file explorer used on desktop and mobile.
Mobile-safe; deployed by setup; checksummed.

Licence flag: Notebook Navigator is GPL-3.0. That licence **allows
redistribution**, but only with conditions — notably keeping the
licence text with the copies and making the corresponding source
available (the upstream repository above is the source location for
the version pinned here). This file is the redistribution notice for
keeping the upstream link attached to the bundle in this public repo;
reviewers changing how the bundle is mirrored should re-check the
GPL-3.0 conditions. The bundle is not deleted or altered: it is the
exact upstream release, verified by checksum.

### obsidian-codescript-toolkit — startup script, MIT upstream

This directory is not a plugin bundle deployed by `deploy.cjs` (it has
no `manifest.json`/`main.js` and is not in `checksums.json`).
`update-plugins-startup.js` is a small startup script, an exact copy
of a forum post (linked in its `README.txt`), for use with the
upstream CodeScript Toolkit plugin (MIT,
https://github.com/mnaoumov/obsidian-codescript-toolkit) when that
plugin is installed in a vault: it updates plugins and themes on app
startup. It is kept here as reference configuration for that plugin,
not copied into vaults by setup.

## Not bundled here

The Obsidian Linter plugin itself is **not** in this repo: Obsidian
installs it in each vault, and this repo deploys only the canonical
rules (`rules/obsidian-linter/data.json`). The fake Linter under
`scripts/obsidian-linter/fixtures/` is a test fixture, not a shipped
bundle.
