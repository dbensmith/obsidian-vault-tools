# Renovate and CI

## Renovate (`renovate.json`)

- Extends a shared preset hosted on GitHub (see the file for the exact preset) and runs on a daily schedule before 6am.
- Non-major updates (minor, patch, digest, pin, lock-file maintenance) automerge directly to `main` by branch, with no PR, once CI passes. If CI fails, Renovate opens a PR instead.
- Major updates require Dependency Dashboard approval and do not automerge.
- Releases must be at least 24 hours old, except security vulnerability alerts, which run at any time with no minimum release age.
- `mise` itself is not pinned: bootstrap installs the latest `mise`, and `mise.toml` keeps only `min_version`.

## CI (`.github/workflows/ci.yml`)

Triggers on pushes to `main` and `renovate/**`, and on pull requests. Permissions are read-only (`contents: read`).

| Job | Runs |
| --- | --- |
| `check` | Checkout, then the mise action, then `mise trust`, then `mise run check` (all tests, the PII guard, and `node --check` on every `.cjs` file) |
| `gitleaks` | Secret scan over the full history (`fetch-depth: 0`) |

## Branch ruleset (`.github/rulesets/main.json`)

Applied by `mise run github:protect`; see [Protect the GitHub branch](../how-to/protect-the-github-branch.md).

- Targets the default branch (`main`), enforcement active.
- No branch deletion, no force-push (`non_fast_forward`), linear history required.
- Pull request required before merge, with zero required approvals and no code-owner, stale-review-dismissal, last-push-approval, or review-thread-resolution requirements.
- Required status checks: `check` and `gitleaks`, with the strict (branch up to date) policy.
- Bypass actors: repository admins always, and the Renovate GitHub app always (so branch automerge can fast-forward `main` after CI passes).
