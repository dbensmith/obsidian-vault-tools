# Protect the GitHub `main` branch

Apply the ruleset in `.github/rulesets/main.json` after this repository exists on GitHub and `main` is pushed.

1. Sign in to the GitHub CLI with an account that has repository admin access: `gh auth login`.
2. Apply the ruleset:

   ```text
   mise run github:protect
   ```

   This creates the ruleset if missing, updates it if it differs, and does nothing if it already matches. It reads `.github/rulesets/main.json` and writes only to GitHub. Both tasks accept `--repo owner/name` to target another repository (for example `mise run github:protect -- --repo owner/name`); without it, the repository is resolved from the current clone.
3. Verify at any time:

   ```text
   mise run github:protect:check
   ```

   Exit 1 means drift; re-run `mise run github:protect`.

Effect on `main`: the branch cannot be deleted or force-pushed, history must stay linear, changes need a pull request, and the `check` and `gitleaks` status checks must pass (with the branch up to date) before merge. Repository admins may push to `main` directly; everyone else needs a pull request passing CI. Renovate also bypasses the ruleset so its branch automerge can fast-forward `main` after CI passes. See [Renovate and CI](../reference/renovate-and-ci.md).
