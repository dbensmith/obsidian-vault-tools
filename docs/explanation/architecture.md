# Architecture

One vault has one sync client at a time. The machine role decides which.

## Desktop role

- The Obsidian app's built-in Sync moves vault content, continuously, from the app.
- Setup verifies only: it cannot connect a remote vault non-interactively when an end-to-end password is required, so it prints the one-time in-app step instead.
- Lint runs through the official Obsidian CLI inside the running app, using the vault's own Linter plugin. In the default (`auto`) backend, if the CLI, app, or vault registration is unavailable, lint falls back to the headless runner.
- Setup refuses to proceed while Obsidian Headless (`ob`) is linked for any vault on a desktop machine.

## Headless role

- A Linux/WSL server with no GUI. The `ob` CLI (npm package `obsidian-headless`, pinned by `mise`) syncs each vault.
- Setup signs in from 1Password, ensures desktop Sync is disconnected for the vault, links it, downloads first in pull-only mode, then applies the configured sync settings.
- A systemd user timer repeats lint-then-sync (see [Why lint before sync](why-lint-before-sync.md)).

## One linter, two backends

Both backends run the vault's own Obsidian Linter plugin code (`main.js`) with that vault's `data.json`:

- Desktop backend: the plugin inside the Obsidian app, reached through the Obsidian CLI.
- Headless backend: the same plugin bundle loaded in Node with a minimal stub, outside the app.

Setup enforces the canonical rules from `rules/obsidian-linter/data.json` into every vault, so both backends lint with identical rules and produce identical results. A note an agent lints headlessly is not rewritten when opened in Obsidian on desktop or mobile.

## How plugins and rules reach mobile

Setup seeds missing plugins, their settings, and the canonical Linter rules into each vault's `.obsidian/`. Plugins and plugin data reach mobile only while `community-plugin` and `community-plugin-data` stay in the synced configs: `setup:check` (both roles) reports drift when this repository config's effective list omits either one, and applying headless sync settings re-adds them, but desktop setup never applies or repairs synced configs, so the configured list itself must be correct on desktop. Setup also maintains `community-plugins.json` and safe `app.json` settings in every vault, through one managed-JSON merge: it changes only the keys it owns (deep-merging the `app.json` settings, unioning the configured plugin ids into `community-plugins.json`), keeps every other key in its original order, preserves the file's indent and trailing-newline style, and leaves a value-equal file's bytes untouched. Only the Linter `data.json` is replaced wholesale, with the canonical file's bytes, and even it is compared by value first, so formatting alone is never drift.

Agents never run on mobile. Hooks are installed per machine on desktop and headless machines only; phones receive lint-clean notes, plugins, and rules through Sync.
