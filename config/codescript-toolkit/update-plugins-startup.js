// Updates all community plugins and themes on Obsidian startup (CodeScript Toolkit).
// Written by Abi (forum user Abisheik), Obsidian Forum, June 2026:
// https://forum.obsidian.md/t/use-codescript-toolkit-to-automatically-update-all-plugins-and-themes-on-obsidian-startup/104113/4
// Included with attribution; the post states no licence.
exports.invoke = async (app) => {
	await app.plugins.checkForUpdates();
	const pendingPluginUpdates = Object.values(app.plugins.updates);
	for (const pluginData of pendingPluginUpdates) {
			await app.plugins.installPlugin(pluginData.repo, pluginData.version, pluginData.manifest);
	}

	await app.customCss.checkForUpdates();
	const pendingThemeUpdates = Object.values(app.customCss.updates);
	for (const themeData of pendingThemeUpdates) {
			await app.customCss.installTheme(themeData.themeInfo, themeData.version);
	}
};
