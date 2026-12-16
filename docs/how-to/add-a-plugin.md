# Add a plugin

Setup seeds plugins from `config/plugins.json`. A plugin works on mobile only if its upstream manifest is not desktop-only.

1. Check the upstream release manifest (`manifest.json`):
   - `id` is the plugin id you will configure.
   - `isDesktopOnly` is `false`. Setup does not check this; a desktop-only plugin will not run on mobile. The one deliberate exception is `ai-image-analyzer` (desktop-only upstream, seeded for Omnisearch AI image indexing; see [Omnisearch](../plugins/omnisearch.md)).
2. Add one entry to `config/plugins.json`:

   ```json
   { "id": "<plugin-id>", "repo": "<owner>/<repo>" }
   ```

3. Add the plugin's licence to the table in `THIRD_PARTY.md`.
4. Optional: seed settings for a new vault by adding `config/plugin-data/<plugin-id>.json`. Setup copies it to the vault's plugin `data.json` only when the vault has none yet; it never overwrites existing settings.
5. Optional: if the plugin needs a human step or a rule a human must know, add a page under `docs/plugins/` and link it from `docs/plugins/index.md`.
6. Run `mise run setup`, then `mise run setup:check`.

Policy: setup installs a plugin's latest release only when a vault lacks it. It never updates or overwrites an installed plugin. The CodeScript Toolkit startup script keeps plugins current inside Obsidian (see [Plugin policy](../explanation/plugin-policy.md)).
