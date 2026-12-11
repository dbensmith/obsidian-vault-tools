# First machine (desktop)

Go from clone to a linted agent edit on a Windows, macOS, or GUI Linux desktop.

1. Clone this repository and enter it.
2. Sign in to 1Password: unlock the desktop app, or run `op signin`.
3. Run the bootstrap script:
   - Windows: `.\bootstrap.ps1`
   - Linux/WSL/macOS: `./bootstrap.sh`
   - Bootstrap usage errors (an unknown argument, or `--role` without `desktop` or `headless`) exit 2. `--role desktop|headless` chooses the role for that bootstrap's setup run only; it is not persisted (for example `./bootstrap.sh --role headless` on a headless machine).
4. Approve the one 1Password prompt if it appears. Setup seeds the gitignored local config, installs agent hooks for the harnesses present, seeds missing plugins and the canonical Linter rules, and verifies desktop Sync.
5. If setup reports a disconnected vault, open that vault in Obsidian and follow its printed step: Settings → Sync → Connect to remote vault. Enter the end-to-end encryption password from 1Password only if the step asks for one.
6. If setup reports the Obsidian CLI is disabled, enable Settings → General → Command line interface in Obsidian, leave the app open, and re-run `mise run setup`.
7. Run `mise run setup:check`. Success is exit 0 with no `DRIFT` or `FAILED` lines. Exit 1 means drift (when the config loads); exit 2 means a step failed — including a fresh clone with no local config yet.
8. Start your agent harness (Claude Code, OpenCode, or Antigravity CLI) from the vault folder, for example `~/Obsidian/Notes`, and ask it to create or edit a note. The hook lints the written note at once and sweeps changed notes at the end of the turn.
9. On each device, including phones, trust the CodeScript Toolkit startup script once: see [CodeScript Toolkit](../plugins/codescript-toolkit.md).

Headless differs only in the sync role: setup signs in with `ob`, still verifies (and disconnects, if needed) desktop Sync for each vault through the Obsidian app, links each vault, and installs a systemd timer — see [Run headless sync](../how-to/run-headless-sync.md).
