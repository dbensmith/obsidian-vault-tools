# Agent hooks

Setup installs user-level hooks for each detected harness. All three run the same repository hook through the repository's mise environment (`mise -C <repo> exec -- node <repo>/scripts/hooks/agent-hook.cjs`), so tooling resolves from the repo's `mise.toml` rather than the caller's shell profile, and they work from any shell. On a write inside a configured vault, the hook lints the note. At turn end it sweeps the vault's changed notes — meaning notes listed by `git status` (porcelain) when the vault contains a `.git` directory, otherwise Markdown files modified within the last 120 seconds.

| Harness | File written | Events |
| --- | --- | --- |
| Claude Code | `~/.claude/settings.json` (`hooks.PostToolUse`, `hooks.Stop`) | After `Write`, `Edit`, and `MultiEdit`; at stop |
| Antigravity CLI (`agy`) | `~/.gemini/config/hooks.json`, group `obsidian-vault-tools` | After `write_file` and `edit_file`; at stop |
| OpenCode | `~/.config/opencode/plugins/obsidian-vault-tools.js` (generated plugin file; regenerated every setup run — do not edit) | After eligible write tools (`write`, `edit`, `patch`, `apply_patch`, `write_file`, `edit_file`); at session end |

Behaviour common to all harnesses:

- Outside a configured vault, or for a non-Markdown path, the hook is a no-op: it exits quickly and spawns nothing.
- Claude Code and agy JSON files keep all your other settings and hooks; setup replaces only its own entries and writes back only on change.
- Outcomes differ by harness contract: Claude Code reports an unlintable note on stderr and exits 2 after a write (the agent sees it), while stop never blocks; agy always prints `{}` and exits 0, with failures on stderr; the OpenCode plugin adds the hook message to the tool result only on exit 2, and it swallows all other failures.
- After a successful post-edit lint in a vault whose Linter rules delegate timestamps to Front Matter Timestamps (`date-modified: false`), the hook stamps `updated` — and `created` when missing — on edited notes whose comparable content changed since the last stamp. The comparison excludes the `updated` line and frontmatter key order, so an identical rewrite writes nothing and lint-only reformatting does not count as a change. Stop/sweep runs never stamp, because they also cover in-app edits the plugin owns. The per-machine ledger lives outside the vault; see [Front Matter Timestamps](../plugins/front-matter-timestamps.md#the-agent-stamp-ledger). Stamp failures go to stderr as `stamp: <reason>` and never block the agent or change the exit code.
- After a post-edit lint, the hook checks the edited notes against the vault framework config, if the vault has one. See [Documentation framework checks](framework.md). With `"enforce": "block"`, Claude Code gets exit code 2 for framework errors. agy shows them on stderr. The OpenCode plugin adds them to the result of the write or edit tool, so the model reads them. An invalid framework config never blocks the agent, and OpenCode does not show it.
- After the lint and framework passes (post-edit and stop), the hook regenerates the vault's folder indexes from frontmatter, if the vault has a framework config. See [Folder indexes](framework.md#folder-indexes). Success is silent. Index errors go to stderr as `index: <reason>` and never block the agent.
- `setup:check` verifies each installed hook twice — once for the post-edit event and once for stop — each time on a scratch note in its own temporary vault (outside this repository, deleted after). OpenCode's run loads and calls the generated plugin file itself, so a broken generated plugin fails too. For OpenCode, `setup:check` also runs a third scratch edit. That edit breaks a blocking framework rule, and the check fails if the plugin does not add the error to the tool result. A failed scratch run is a `FAILED` step (exit 2), not drift, and shows up before a real edit breaks.

Repair path: `mise run setup`, then `mise run setup:check` (see [Enable or repair agent hooks](../how-to/enable-or-repair-agent-hooks.md)).
