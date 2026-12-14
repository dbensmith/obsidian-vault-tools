# Enable or repair agent hooks

Setup installs user-level hooks for each harness it finds on the machine (Claude Code, Antigravity CLI `agy`, OpenCode). `setup:check` verifies the installed hooks and runs each one twice — once for the post-edit event and once for stop — against a scratch note in its own temporary vault each time. OpenCode's run loads the generated plugin file itself, so a broken generated plugin fails that check too.

1. Run `mise run setup:check` and read the hook lines. Drift means a missing entry or a stale node or script path. A failed scratch run is reported as `FAILED` (exit 2), not drift.
2. Run `mise run setup` to reinstall or repair the hooks.
3. Run `mise run setup:check` again and confirm no drift.

Notes:

- Hooks are installed only for harnesses present (config directory exists or binary on `PATH`). To force one the detector missed, pass it to setup: `mise run setup -- --harness claude` (comma-separated for several, `--harness` may be repeated to accumulate, and `antigravity`/`gemini` are aliases for `agy`; canonical names are `claude`, `agy`, `opencode`). An unknown harness name selects nothing (every harness is skipped); it does not fall back to detection.
- Hook commands store the repository clone path (and, for the generated OpenCode plugin, the absolute mise executable), resolved at setup time. Moving this clone or mise makes paths stale; re-running `mise run setup` rewrites them. Node itself is not baked in: the hook runs through `mise -C <repo> exec`, so it comes from the repo's `mise.toml`.
- Do not edit the generated OpenCode plugin file; setup regenerates it on every run. Claude Code and agy settings keep your other entries; setup replaces only its own entries.
- There is no disable task. To turn hooks off, remove this tool's entries from the harness files listed in [Agent hooks](../reference/agent-hooks.md), or uninstall the harness.
