# Agent hooks design

Hooks are global, user-level harness configuration — not files inside vaults:

- Claude Code: `~/.claude/settings.json`
- Antigravity CLI: `~/.gemini/config/hooks.json`
- OpenCode: `~/.config/opencode/plugins/obsidian-vault-tools.js`

One install per machine covers every configured vault, works whatever folder the agent starts in, and survives moving or renaming vaults. Setup writes the repository path (and, for the spawned OpenCode plugin, the absolute mise executable) because each harness runs hook commands through a different shell (for example `cmd.exe` for agy, Git Bash for Claude Code on Windows) and the plugin runs without a shell at all. The hook itself is invoked as `mise -C <repo> exec -- node <repo>/scripts/hooks/agent-hook.cjs`, so node and every other tool come from the repository's `mise.toml` rather than from shell profiles or a machine-specific node install.

Why not a vault-local `.agents/` hook directory?

- agy reads `.agents/` only from the launch folder up to the repository root, and vaults are not repositories, so a vault-local hook would not reliably load.
- Obsidian Sync skips dot-folders, so a synced `.agents/` directory would not reach other machines anyway.

Consequences:

- A hook must be cheap when nothing is in scope: outside a configured vault, or for a non-Markdown path, it exits at once and spawns nothing.
- Inside a configured vault, a post-write lint runs immediately, and a stop-time sweep lints the vault's changed notes, catching anything the write hook missed.
- The framework check runs in the hook process after the Linter. It does not start a process. A vault without `scripts/framework.config.json` costs one file-existence check. The config is JSON data, so a hook never runs code from a vault. An invalid config is reported and never blocks, because a broken vault config is the same as a broken hook for the agent.
- A broken hook must never break an agent turn. Claude Code surfaces unlintable notes after a write; agy swallows hook failures. OpenCode shows only content violations (exit 2), appended to the tool result, because its `execute.after` hook cannot fail a tool call; it swallows every other failure. `setup:check` proves each installed hook twice (post-edit and stop), each time on a scratch note in its own temporary vault; OpenCode's run loads the generated plugin file itself, so a broken generated plugin fails that check too — as a `FAILED` step, not drift. A third OpenCode scratch run proves that a blocking framework error reaches the tool result.
