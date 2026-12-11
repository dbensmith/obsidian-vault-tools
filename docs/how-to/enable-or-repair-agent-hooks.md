# Enable or repair agent hooks

Setup installs user-level hooks for each harness it finds on the machine (Claude Code, Antigravity CLI `agy`, OpenCode). `setup:check` verifies the installed hooks and runs each one once against a scratch note in a temporary vault.

1. Run `mise run setup:check` and read the hook lines. Drift means a missing entry, a stale node or script path, or a failed scratch run.
2. Run `mise run setup` to reinstall or repair the hooks.
3. Run `mise run setup:check` again and confirm no drift.

Notes:

- Hooks are installed only for harnesses present (config directory exists or binary on `PATH`). To force one the detector missed, pass it to setup: `mise run setup -- --harness claude` (comma-separated for several). An unknown harness name selects nothing (every harness is skipped); it does not fall back to detection.
- Hook commands store absolute node and script paths, resolved at setup time. Moving this clone or upgrading Node makes paths stale; re-running `mise run setup` rewrites them.
- Do not edit the generated OpenCode plugin file; setup regenerates it on every run. Claude Code and agy settings keep your other entries; setup replaces only its own entries.
- There is no disable task. To turn hooks off, remove this tool's entries from the harness files listed in [Agent hooks](../reference/agent-hooks.md), or uninstall the harness.
