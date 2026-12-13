# Documentation framework checks

The framework checker examines the metadata and structure of notes. It does not change notes. The Obsidian Linter stays the only formatter. One companion tool does write files: the folder index generator regenerates the marked `## Files` list in each configured folder's `index.md` from frontmatter (see [Folder indexes](#folder-indexes)). It writes nothing else, and no other part of `index.md`.

A vault uses the checker only when it contains `scripts/framework.config.json`. Without that file, the checker, the agent hooks, and headless sync skip the vault. The config is JSON data only. The tools never run code from a vault.

`config/framework.config.example.json` is a complete example. It encodes a note lifecycle: notes start in `investigations/` and the durable parts move into the Diátaxis folders when the investigation closes.

## Where the checks run

| Where | Notes checked | Effect of errors |
| --- | --- | --- |
| `mise run framework:check` | The named notes, or the full vault | Exit code 1 |
| `mise run framework:report` | The full vault | Exit code 0. Use it for an audit. |
| Agent hook, post-edit | The edited notes, after the Linter | With `"enforce": "block"`, Claude Code gets exit code 2 and the agent sees the findings. With `"report"`, the findings go to stderr and the hook exits 0. |
| Agent hook, stop | None | None |
| `sync:headless` | The notes that changed since the last sync, after the Linter | Logged only. The sync always runs. |
| `mise run index:generate` | All notes in the configured folders | Rewrites the generated region of each folder `index.md`. Exit 2 on an invalid config or malformed markers. |
| `mise run index:check` | All notes in the configured folders | Nothing. Exit 1 when any folder `index.md` is stale. |
| Agent hook, post-edit and stop | All notes in the configured folders of the edited note's vault | Regenerates the folder indexes. Silent on success, never blocks. Runs after the Linter so it reads final frontmatter. |

An invalid config never blocks an agent or a sync. The hook writes `framework: <reason>` to stderr and exits 0. Headless sync logs `framework check skipped: <reason>`. `framework:check` and `framework:report` exit 2.

Antigravity CLI (`agy`) always exits 0 and shows findings on stderr. In block mode, the OpenCode plugin adds the findings to the result of the write or edit tool, so OpenCode agents see them. In report mode, OpenCode agents do not see findings. Hook errors and an invalid config are never shown to OpenCode.

## Scope

A note is in scope when all of these conditions are true:

- It is a Markdown file in one of the `folders`. A note in a subfolder belongs to the deepest configured folder that contains it.
- It does not match an `ignore` pattern.
- No part of its path starts with `.`.

The checker skips all other files.

## Config keys

| Key | Required | Value |
| --- | --- | --- |
| `version` | Yes | `1` |
| `enforce` | No | `"report"` (default) or `"block"`. Controls only the agent hook. |
| `statusField` | No | The frontmatter field that holds the status. Default `"status"`. |
| `statuses` | Yes | Every status that a note can have. |
| `folders` | Yes | An object. Each key is a vault-relative folder. Each value has `statuses` (the statuses allowed in that folder) and, optionally, `type` (the frontmatter `type` that each note in the folder must have) and `description` (a one-line summary of the folder, shown in the root index's generated subdirectory list). |
| `ignore` | No | Glob patterns of vault-relative paths to skip. `**` matches across folders. `*` matches in one folder. |
| `fields` | No | An object. Each key is a frontmatter field. Each value has one or more of `values` (the allowed values), `"format": "date"` (`YYYY-MM-DD`, an ISO timestamp is also correct), and `"link": true` (the value must point to a note in the vault). |
| `rules` | No | A list. Each rule has `when` and one or both of `requireFields` and `requireSections`. |
| `stale` | No | A list. Each entry has `when`, `field` (a date field), and `days`. |

`when` selects notes by `folder` and `status`. Each one is a string or a list of strings. A missing key matches all notes. A rule applies to a note when both keys match.

The loader rejects unknown keys, a status that `statuses` does not list, and a `when.folder` that `folders` does not list. This makes a typing error fail at once. A typing error does not disable a check silently.

## Checks

| Rule ID | Severity | Finding |
| --- | --- | --- |
| `frontmatter` | Error | The note has no frontmatter, or the checker cannot read the frontmatter. |
| `type` | Error | `type` is not the `type` of the folder. |
| `status` | Error | The status is missing, is not in `statuses`, or is not allowed in the folder. |
| `field-value` | Error | A field has a value that its `values` list does not contain. |
| `field-format` | Error | A `date` field does not hold a correct date. |
| `link` | Error | A `link` field does not point to a note in the vault. |
| `required-field` | Error | A field from `requireFields` is missing or empty. |
| `required-section` | Error | No heading has the text of a `requireSections` entry. The comparison ignores case and heading level. |
| `stale` | Warning | The date in `field` is older than `days`. A stale note is never an error. |

Link values can be `[[Note name]]`, `[[folder/Note|alias]]`, `[text](relative/path.md)`, a note name, or a vault-relative path.

The frontmatter reader accepts the YAML that the Obsidian Linter writes. This is `key: value` pairs with plain or quoted values, inline lists (`[a, b]`), block lists (`  - item`), and block text (`|` or `>`). The reader keeps a nested mapping as one value and does not check its keys. The reader reports all other YAML as a `frontmatter` error.

## Folder indexes

Each configured folder may carry an `index.md` whose `## Files` list is generated, never hand-maintained. The generator owns one region, delimited by marker comments:

```markdown
<!-- generated-index:start -->
- [Some Note](202601010000-some-note.md) (unproven) - What the note covers.
<!-- generated-index:end -->
```

Everything outside the markers (the folder definition, any Bases status views, trailing prose) is preserved verbatim. Do not hand-edit between the markers: the next generation overwrites it.

- **Source of each bullet.** Title, status, `outcome`, and description come from the note's frontmatter: `- [title](relative/path.md) (status, outcome) - description`. The parenthetical and description are omitted when the note has no such values. A note whose frontmatter cannot be read still gets a bullet: its title falls back to its first H1 heading, then to its file name.
- **Scope.** The same scope as the checker: Markdown notes in the configured folders, honoring `ignore` globs, never dot-paths, never an `index.md`. Each index lists its *immediate* notes plus one entry per immediate subfolder that holds in-scope notes, linked as `name/` with the recursive note count (`- [sub/](sub/) - 3 notes`). Every such subfolder gets its own generated `index.md`, recursively, so notes are listed once, in their own folder's index, and drill-down navigation mirrors the tree. Subfolders with no in-scope notes (empty, media-only like an attachments folder, or matched by `ignore`) get no entry and no index. Sorted by title, case-insensitively, then by path. A folder with neither notes nor qualifying subfolders lists `None yet.`
- **First run (bootstrap).** An `index.md` without markers has its content after the `## Files` heading replaced by the marked region (that content was the legacy hand-maintained list; the Files section is conventionally last). Without a `## Files` heading, the section is appended. A missing `index.md` is created as a minimal skeleton: a heading from the folder name, then the marked `## Files` section.
- **Malformed markers fail loudly.** A start marker without its end (or duplicates) makes `index:generate`/`index:check` exit 2. Folders already processed in that vault keep their updates; later folders are skipped this run. Fix the markers by hand, then re-run. The agent hook catches the same error, reports `index: <reason>` on stderr, and never blocks.
- **When it runs.** After every agent note edit (post-edit, following the Linter and framework pass) and at agent stop, for the edited note's vault only when the vault has a framework config. By hand after edits made directly in Obsidian: `mise run index:generate -- --vault <name>`. `index:check` reports drift (exit 1) without writing, for audits and CI.

The root `index.md` gets the same treatment for its folders. Its `## Subdirectories` list is generated between the same markers: one bullet per configured folder, alphabetical, as `- [Folder](folder/) - description` using the folder's config `description` (omitted when a folder has none). Bootstrap replaces the legacy list under that heading up to the next `## ` heading, preserving the rest of the root index (Bases views, operations links); a missing root index is created as a minimal OKF skeleton (`okf_version` frontmatter, a heading from the vault directory name, then the marked list). The hook and the `index:*` tasks maintain it together with the folder indexes, and `index:check` counts it as one of the indexes it verifies.

## Output

Each finding is one line:

```text
<vault-relative path>: <error|warning> [<rule ID>] <message>
```

A summary line follows: `framework: <n> note(s) checked, <n> error(s), <n> warning(s)`. With `--all`, each line starts with `[<vault folder>]`. With `--json`, each vault gives one JSON object with `vault`, `configured`, `enforce`, `checked`, `errors`, `warnings`, and `findings`.
