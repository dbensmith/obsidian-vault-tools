# Documentation

## Tutorials

- [First machine](tutorials/first-machine.md): clone to a linted agent edit on a desktop machine.

## How-to guides

- [Seed local config](how-to/seed-local-config.md): tag 1Password items, then seed and check the gitignored local files.
- [Add a vault](how-to/add-a-vault.md): configure a new vault folder and remote vault.
- [Change Linter rules](how-to/change-linter-rules.md): edit the canonical rules and push them to every vault.
- [Add a plugin](how-to/add-a-plugin.md): add a mobile-safe plugin to `config/plugins.json`.
- [Run headless sync](how-to/run-headless-sync.md): run and inspect the systemd lint-then-sync timer.
- [Enable or repair agent hooks](how-to/enable-or-repair-agent-hooks.md): reinstall hooks and verify them with `setup:check`.
- [Protect the GitHub branch](how-to/protect-the-github-branch.md): apply the `main` ruleset after the repo exists on GitHub.
- [Troubleshoot](how-to/troubleshoot.md): symptom, cause, and fix table.

## Reference

- [Commands](reference/commands.md): every `mise run` task, what it reads, and what it writes.
- [Configuration](reference/configuration.md): every key in the sync, plugin, and secret files.
- [Agent hooks](reference/agent-hooks.md): file written, events, and no-op behaviour per harness.
- [Documentation framework checks](reference/framework.md): the per-vault note lifecycle config, its checks, and where they run.
- [1Password calls](reference/1password-calls.md): the one-process-per-batch rule and which tasks call `op`.
- [Renovate and CI](reference/renovate-and-ci.md): update automation, CI jobs, and the branch ruleset.

## Explanation

- [Architecture](explanation/architecture.md): desktop versus headless, one linter with two backends.
- [Why lint before sync](explanation/why-lint-before-sync.md): why headless sync lints first, then runs one sync.
- [Agent hooks design](explanation/agent-hooks-design.md): why hooks are global user-level files, not vault files.
- [Privacy model](explanation/privacy-model.md): how personal data stays out of this public repository.
- [Plugin policy](explanation/plugin-policy.md): why setup seeds missing plugins only and never updates them.

## Plugins

- [Plugin pages](plugins/index.md): every plugin, its upstream repo and licence, and its manual steps.
