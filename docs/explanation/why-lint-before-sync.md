# Why lint before sync

Obsidian Headless (`ob`) has no pre-upload hook, and continuous sync would upload a note the moment it changes — before anything lints it. An unlinted note would then spread to every device, and the next lint (or opening it in Obsidian) would rewrite it, creating churn and possible conflicts.

So headless sync is a loop with an explicit gate:

1. Take a per-vault lock in the per-machine state directory (never inside a vault), so overlapping runs cannot race.
2. Lint the notes changed since the last successful run (on the first run, with no recorded timestamp, the whole vault), using the vault's own Linter plugin and rules — the same code and settings the desktop app uses.
3. Run one-shot `ob sync` for that vault (never continuous).
4. On success, record the run start time in per-machine state. Notes changed during lint/sync have later timestamps and are linted again next run.

Limits, by design:

- A note that cannot be linted is logged with its vault-relative path and never blocks sync. The gate keeps lintable notes clean before they propagate; it does not hold the vault hostage to one broken note.
- Lint failures never change the exit code. A failed sync exits 1, so systemd shows real sync failures without masking them as lint failures; usage and config errors (an unknown option, no vaults configured, an unknown `--vault`) exit 2.
- On desktop, the app syncs continuously and cannot be gated the same way. Agent hooks lint each written note immediately and sweep changed notes at turn end (see [Agent hooks](../reference/agent-hooks.md) for what "changed" means there), which covers agent edits before the turn ends.
