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
