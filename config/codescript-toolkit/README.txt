# Obsidian CodeScript Toolkit

## Update Plugins on Obsidian Startup
`update-plugins-startup.js` uses Obsidian CodeScript Toolkit to automatically update all plugins and themes on startup, working around a longstanding Obsidian limitation of requiring users to manually update plugins themselves.

The script is an exact copy of:
https://forum.obsidian.md/t/use-codescript-toolkit-to-automatically-update-all-plugins-and-themes-on-obsidian-startup/104113/4

Obsidian CodeScript Toolkit:
https://github.com/mnaoumov/obsidian-codescript-toolkit

Setup seeds this script into each vault at
`scripts/codescript-toolkit/update-plugins-startup.js` (never overwriting
an existing copy) and, when the vault has no CodeScript Toolkit settings
yet, seeds `config/plugin-data/fix-require-modules.json` as the plugin's
`data.json`. Those seeded settings are:

* Startup script path (`startupScriptPath`): `scripts/codescript-toolkit/update-plugins-startup.js`
  (relative to the script modules root; the seeded settings leave the
  modules root blank, so it resolves relative to the vault root)
* Mobile: Changes checking interval (`mobileChangesCheckingIntervalInSeconds`): 300 (in seconds, default 30)

Trust cannot be seeded through `data.json`: upstream stores trusted
startup scripts per device in local (never synced) storage, outside the
plugin settings. On each device, open the vault once, go to
Settings -> CodeScript Toolkit and choose "Trust this script" (the
plugin also prompts automatically). Until then Obsidian will not run
the startup script.