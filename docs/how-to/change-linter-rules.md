# Change the Linter rules

The canonical rules live in one tracked file: `rules/obsidian-linter/data.json`. Every vault gets this exact copy.

1. Edit `rules/obsidian-linter/data.json` in this repository. Do not edit a vault's Linter settings in Obsidian; setup overwrites them on the next run (unless that run uses `--no-sync`) (see [Obsidian Linter](../plugins/obsidian-linter.md)).
2. Push the rules to every configured vault:

   ```text
   mise run lint:rules:sync
   ```

3. Optionally relint all vaults with the new rules. Either add `--relint` to the push in step 2 (`mise run lint:rules:sync -- --relint`, which relints only when a change was actually pushed), or run the relint separately:

   ```text
   mise run lint:all
   ```

4. Confirm no drift:

   ```text
   mise run lint:rules:check
   mise run setup:check
   ```

Rules reach mobile through Obsidian Sync: the Obsidian Linter `data.json` is plugin data, so `community-plugin-data` must stay in the synced configs (`setup:check` reports drift when this repository config's effective list omits it; applying headless sync settings re-adds it, while desktop setup never repairs synced configs). Mobile devices pick the rules up on their next sync; no action is needed on the phone.
