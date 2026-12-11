# CodeScript Toolkit (`fix-require-modules`)

Upstream: https://github.com/mnaoumov/obsidian-codescript-toolkit. The startup script is by Abi (forum user Abisheik), from a forum post: https://forum.obsidian.md/t/use-codescript-toolkit-to-automatically-update-all-plugins-and-themes-on-obsidian-startup/104113/4

## What setup seeds

- The `fix-require-modules` plugin, only if the vault lacks it (latest upstream release; never overwritten).
- Its settings from `config/plugin-data/fix-require-modules.json`, only if the vault has no settings yet. The seeded settings include `startupScriptPath` and a mobile changes-checking interval of 300 seconds.
- The update script `update-plugins-startup.js` at the one path the vault's own toolkit settings name: `startupScriptPath` resolved under `modulesRoot`, both relative to the vault root. The seeded settings use a blank modules root and `scripts/codescript-toolkit/update-plugins-startup.js`; without a usable setting, setup falls back to that default. Setup seeds the script there only if missing, and never writes a second copy at the default path.

On Obsidian startup the script updates all plugins and themes.

## What you must do (each device)

Trust is per device and never synced. Upstream stores trust in local, never-synced storage by design, so a synced script cannot trust itself; setup cannot seed it.

On **each device, including phones**:

1. Open the vault in Obsidian.
2. Go to Settings → CodeScript Toolkit and trust the startup script once. The plugin also prompts automatically.

Until you trust it, Obsidian does not run the startup script and plugins and themes are not auto-updated on that device.

## What not to change

- Do not edit the vault copy of the startup script expecting setup to replace it; setup seeds it only if missing. Change `config/codescript-toolkit/update-plugins-startup.js` in this repository, remove the vault copy, and re-run `mise run setup` to re-seed.
- Do not expect trust to sync to a new device. Trust each device once.
