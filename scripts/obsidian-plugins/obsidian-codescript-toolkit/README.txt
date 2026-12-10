# Obsidian CodeScript Toolkit

## Update Plugins on Obsidian Startup
`update-plugins-startup.js` uses Obsidian CodeScript Toolkit to automatically update all plugins and themes on startup, working around a longstanding Obsidian limitation of requiring users to manually update plugins themselves.

The script is an exact copy of:
https://forum.obsidian.md/t/use-codescript-toolkit-to-automatically-update-all-plugins-and-themes-on-obsidian-startup/104113/4

Obsidian CodeScript Toolkit:
https://github.com/mnaoumov/obsidian-codescript-toolkit

The settings configured in the CodeScript Toolkit plugin are:

* Startup script path: `scripts/obsidian-plugins/obsidian-codescript-toolkit/update-plugins-startup.js` (relative to script root)
* Trust startup script: Selected
* Mobile: Changes checking interval: 300 (in seconds, default 30)