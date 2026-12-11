#!/usr/bin/env node
'use strict';
// Apply / check the `main` branch-protection ruleset (.github/rulesets/main.json)
// on GitHub via the `gh` CLI (REST repository rulesets, not classic branch
// protection):
//
//   node scripts/github/ruleset.cjs apply [--repo owner/name]
//   node scripts/github/ruleset.cjs check [--repo owner/name]
//
// `apply` lists the repository's rulesets, creates the one named in the JSON
// when it is missing, updates it (PUT) when it differs, and does nothing when
// it already matches. `check` only reports drift (missing ruleset, or the
// fields that differ) and exits 1 on drift, changing nothing. Without
// --repo the repository is resolved with `gh repo view --json nameWithOwner`.
//
// Field names were verified against the GitHub REST reference "REST API
// endpoints for rules" (apiVersion 2026-03-10):
//   https://docs.github.com/en/rest/repos/rules?apiVersion=2026-03-10
// In particular: `enforcement` is `active` (not `enabled`); `bypass_actors`
// entries are `{ actor_id, actor_type, bypass_mode }`; conditions are
// `conditions.ref_name.include` / `.exclude` (accepting `~DEFAULT_BRANCH`);
// and rules are `{ type, parameters }` with types `deletion`,
// `non_fast_forward`, `required_linear_history`, `pull_request` (parameters
// `required_approving_review_count`, `dismiss_stale_reviews_on_push`,
// `require_code_owner_review`, `require_last_push_approval`,
// `required_review_thread_resolution`) and `required_status_checks`
// (parameters `strict_required_status_checks_policy` and
// `required_status_checks: [{ context }]`).
//
// Bypass actors in main.json:
//   - Renovate: actor_id 2740 with actor_type `Integration` is the Mend
//     Renovate GitHub App. For Integration actors, `actor_id` is the GitHub
//     App (integration) ID. The ID was confirmed against the documented
//     "Get an app by slug" API, `GET /apps/renovate`
//     (https://api.github.com/apps/renovate), which returns
//     `{ "id": 2740, "slug": "renovate", ... }`. It is granted
//     `bypass_mode: "always"` so Renovate's branch automerge can fast-forward
//     `main` after its branch passed CI, with no PR.
//   - Repository admins: actor_id 5 with actor_type `RepositoryRole` and
//     `bypass_mode: "always"` (admins may push to `main` directly; everyone
//     else needs a PR that passes CI). The REST reference requires an
//     `actor_id` for RepositoryRole but does not enumerate the role IDs;
//     admin -> 5 follows the Terraform GitHub provider's
//     `github_repository_ruleset` documentation ("maintain -> 2, write -> 4,
//     admin -> 5", https://registry.terraform.io/providers/integrations/github/latest/docs/resources/repository_ruleset),
//     whose acceptance tests likewise use actor_id 5 / RepositoryRole /
//     pull_request.
//
// All GitHub access goes through an injectable runner (opts.runGh, also
// accepted as opts.runner / opts.run) with the signature
// `runGh(args, { input, cwd }) -> { status, stdout, stderr, error }`, so
// tests never call the real `gh`. The default runner spawns `gh` directly
// (no shell) and passes request JSON on stdin via `--input -`.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RULESET_PATH = path.join(REPO_ROOT, '.github', 'rulesets', 'main.json');
const DEFAULT_RULESET_PATH = RULESET_PATH;

// Mend Renovate GitHub App integration (app) ID — see header comment.
const RENOVATE_APP_ID = 2740;
// RepositoryRole actor_id for the repository admin role — see header comment.
const REPOSITORY_ADMIN_ROLE_ID = 5;

const USAGE = [
  'Usage: node scripts/github/ruleset.cjs apply|check [--repo owner/name]',
  '',
  '  apply   Create or update the ruleset in .github/rulesets/main.json (idempotent)',
  '  check   Report drift without changing anything (exit 1 on drift)',
  '  --repo owner/name   Repository to use (default: `gh repo view --json nameWithOwner`)',
].join('\n');

// ---------------------------------------------------------------------------
// Small helpers

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value
      .map(canonicalize)
      .sort((a, b) => {
        const sa = JSON.stringify(a);
        const sb = JSON.stringify(b);
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      });
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function canonicalString(value) {
  return JSON.stringify(canonicalize(value));
}

function deepEqual(a, b) {
  return canonicalString(a) === canonicalString(b);
}

function validateRepo(repo) {
  const value = String(repo || '').trim();
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error(`--repo must be in owner/name form (got "${String(repo || '').slice(0, 100)}")`);
  }
  return value;
}

function validateRuleset(desired, source = 'ruleset JSON') {
  if (!isPlainObject(desired)) {
    throw new Error(`${source} must be a JSON object`);
  }
  if (typeof desired.name !== 'string' || !desired.name.trim()) {
    throw new Error(`${source} must set a non-empty "name"`);
  }
  if (!Array.isArray(desired.rules)) {
    throw new Error(`${source} must set a "rules" array`);
  }
  return desired;
}

function loadRuleset(rulesetPath = RULESET_PATH) {
  let text;
  try {
    text = fs.readFileSync(rulesetPath, 'utf8');
  } catch (err) {
    throw new Error(`could not read ruleset JSON at ${rulesetPath}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`could not parse ruleset JSON at ${rulesetPath}: ${err.message}`);
  }
  return validateRuleset(parsed, `ruleset JSON at ${rulesetPath}`);
}

// ---------------------------------------------------------------------------
// Comparison: only fields we set, ignoring server-added fields.
//
// The API returns extra fields everywhere (id, node_id, _links, timestamps,
// source/source_type, current_user_can_bypass, defaulted rule parameters
// such as allowed_merge_methods, integration_id on status checks, ...).
// diffRuleset therefore walks the *desired* shape and compares each desired
// field against the matching field of the actual ruleset; anything present
// only on the server side is ignored. Arrays we set (rules, bypass_actors,
// required_status_checks, ref_name patterns) are compared as sets matched by
// identity (rule type / actor type+id / check context), so server-side
// reordering does not count as drift.

// Identity used to match an element of a desired array to the same element
// of the actual array, regardless of order.
function elementIdentity(el) {
  if (!isPlainObject(el)) return null;
  if (typeof el.type === 'string') return `type:${el.type}`;
  if (typeof el.actor_type === 'string') return `actor:${el.actor_type}:${el.actor_id ?? ''}`;
  if (typeof el.context === 'string') return `context:${el.context}`;
  return null;
}

function elementLabel(el) {
  if (!isPlainObject(el)) return null;
  if (typeof el.type === 'string') return el.type;
  if (typeof el.actor_type === 'string') return `${el.actor_type}:${el.actor_id ?? ''}`;
  if (typeof el.context === 'string') return el.context;
  return null;
}

function projectOntoDesired(desired, actual) {
  if (Array.isArray(desired)) {
    if (!Array.isArray(actual)) return actual;
    const used = new Set();
    const out = [];
    for (const el of desired) {
      const identity = elementIdentity(el);
      let idx = -1;
      if (identity) {
        idx = actual.findIndex((a, i) => !used.has(i) && elementIdentity(a) === identity);
      }
      if (idx === -1) {
        idx = actual.findIndex(
          (a, i) => !used.has(i) && deepEqual(projectOntoDesired(el, a), el),
        );
      }
      if (idx === -1) {
        out.push({ __rulesetMissingElement: true });
      } else {
        used.add(idx);
        out.push(projectOntoDesired(el, actual[idx]));
      }
    }
    return out;
  }
  if (isPlainObject(desired)) {
    if (!isPlainObject(actual)) return actual;
    const out = {};
    for (const key of Object.keys(desired)) {
      let value = actual[key];
      if (value === undefined) {
        // Documented server-side defaults / omissions that must not read
        // as drift: bypass_mode defaults to "always", and an empty
        // ref_name pattern list may be omitted entirely.
        if (key === 'bypass_mode') value = 'always';
        else if (Array.isArray(desired[key]) && desired[key].length === 0) value = [];
      }
      out[key] = projectOntoDesired(desired[key], value);
    }
    return out;
  }
  return actual;
}

function normalizeRuleset(desired, actual) {
  return projectOntoDesired(desired, actual);
}

function collectDiffs(desired, actual, at, diffs) {
  if (deepEqual(projectOntoDesired(desired, actual), desired)) return;

  if (isPlainObject(desired) && isPlainObject(actual)) {
    for (const key of Object.keys(desired)) {
      let value = actual[key];
      if (value === undefined) {
        if (key === 'bypass_mode') value = 'always';
        else if (Array.isArray(desired[key]) && desired[key].length === 0) value = [];
      }
      collectDiffs(desired[key], value, at ? `${at}.${key}` : key, diffs);
    }
    return;
  }

  if (Array.isArray(desired) && Array.isArray(actual)) {
    const allPrimitive = desired.every((el) => !isPlainObject(el) && !Array.isArray(el));
    if (allPrimitive) {
      const sortStrings = (arr) => arr.map((v) => JSON.stringify(v)).sort();
      if (!deepEqual(sortStrings(desired), sortStrings(actual))) diffs.push(at || '(root)');
      return;
    }
    const used = new Set();
    desired.forEach((el, i) => {
      const label = elementLabel(el);
      const elemPath = label ? `${at}[${label}]` : `${at}[${i}]`;
      const identity = elementIdentity(el);
      let idx = -1;
      if (identity) {
        idx = actual.findIndex((a, j) => !used.has(j) && elementIdentity(a) === identity);
      }
      if (idx === -1) {
        idx = actual.findIndex(
          (a, j) => !used.has(j) && deepEqual(projectOntoDesired(el, a), el),
        );
      }
      if (idx === -1) {
        diffs.push(`${elemPath} (missing)`);
        return;
      }
      used.add(idx);
      collectDiffs(el, actual[idx], elemPath, diffs);
    });
    if (actual.length !== desired.length) {
      diffs.push(`${at} (unexpected extra entries)`);
    }
    return;
  }

  diffs.push(at || '(root)');
}

// Returns a list of dotted field paths that differ ([] when in sync).
function diffRuleset(desired, actual) {
  if (!isPlainObject(actual)) {
    return [`missing ruleset${desired && desired.name ? ` "${desired.name}"` : ''}`];
  }
  const diffs = [];
  collectDiffs(desired, actual, '', diffs);
  return diffs;
}

function rulesetsEqual(desired, actual) {
  return diffRuleset(desired, actual).length === 0;
}

// ---------------------------------------------------------------------------
// gh runner (injectable; no shell, JSON in/out via stdin/stdout)

function normalizeGhResult(raw) {
  const r = raw || {};
  const stdout = r.stdout != null ? String(r.stdout) : r.out != null ? String(r.out) : '';
  const stderr = r.stderr != null ? String(r.stderr) : '';
  return {
    status: typeof r.status === 'number' ? r.status : r.error ? -1 : 1,
    stdout,
    stderr,
    out: `${stdout}${stderr}`.trim(),
    error: r.error || null,
  };
}

function createGhRunner() {
  return function runGh(args, opts = {}) {
    const r = spawnSync('gh', args, {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      input: opts.input,
      cwd: opts.cwd,
      env: opts.env || process.env,
      timeout: opts.timeout ?? 120000,
    });
    return normalizeGhResult({
      status: r.error ? -1 : r.status,
      stdout: r.stdout || '',
      stderr: r.stderr || '',
      error: r.error || null,
    });
  };
}

const defaultRunner = createGhRunner();

function resolveRunner(opts = {}) {
  const runner = opts.runGh || opts.runner || opts.run;
  if (runner !== undefined && typeof runner !== 'function') {
    throw new Error('runGh/runner option must be a function');
  }
  return runner || defaultRunner;
}

const AUTH_PATTERN = /not logged into|gh auth login|bad credentials|requires authentication|authentication failed|unauthorized|\b401\b/i;
const NOT_FOUND_PATTERN = /\b404\b|not found/i;

function ghDetail(res) {
  const text = res.out || `${res.stdout || ''}${res.stderr || ''}`.trim();
  return text.replace(/\s+/g, ' ').trim().slice(0, 500);
}

function throwForGhFailure(res, context, opts = {}) {
  if (res.error && res.error.code === 'ENOENT') {
    throw new Error(
      '`gh` CLI not found on PATH: install the GitHub CLI (https://cli.github.com/) '
      + `and re-run. Original error: ${res.error.message}`,
    );
  }
  if (res.error) {
    throw new Error(`failed to run \`gh\` (${context}): ${res.error.message}`);
  }
  // Real `gh` exits 0 on any 2xx (including 201 Created); tolerate runners
  // that report the HTTP status instead of the process exit code.
  if (res.status === 0 || (res.status >= 200 && res.status < 300)) return;
  const detail = ghDetail(res);
  if (AUTH_PATTERN.test(detail) || res.status === 4) {
    throw new Error(
      '`gh` is not authenticated (or its credentials are invalid): run `gh auth login`, '
      + `then re-run (${context}${detail ? `: ${detail}` : ''})`,
    );
  }
  if (opts.repoNotFound && NOT_FOUND_PATTERN.test(detail)) {
    throw new Error(
      `GitHub repository "${opts.repoNotFound}" does not exist yet (or is not accessible `
      + `with the current credentials): create the repository on GitHub first, then re-run (${context}: ${detail})`,
    );
  }
  if (/\b403\b|forbidden|permission/i.test(detail)) {
    throw new Error(
      '`gh` is authenticated but lacks permission for this operation '
      + `(needs repository Administration write access) (${context}: ${detail})`,
    );
  }
  throw new Error(`\`gh\` failed (${context}, exit ${res.status})${detail ? `: ${detail}` : ''}`);
}

function parseJsonOutput(res, context) {
  const text = (res.stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`unexpected non-JSON output from \`gh\` (${context}): ${err.message}`);
  }
}

function resolveRepo(opts = {}, runner = resolveRunner(opts)) {
  if (opts.repo) return validateRepo(opts.repo);
  const res = normalizeGhResult(runner(['repo', 'view', '--json', 'nameWithOwner'], {
    cwd: opts.cwd || REPO_ROOT,
  }));
  if (res.status !== 0) {
    if (res.error && res.error.code === 'ENOENT') {
      throwForGhFailure(res, 'gh repo view');
    }
    if (AUTH_PATTERN.test(res.out) || res.status === 4) {
      throwForGhFailure(res, 'gh repo view');
    }
    const detail = ghDetail(res);
    throw new Error(
      'could not determine the GitHub repository from this checkout (the repository may '
      + 'not exist on GitHub yet, or this directory is not a checkout of it); '
      + `pass --repo owner/name explicitly${detail ? ` (gh repo view: ${detail})` : ''}`,
    );
  }
  const parsed = parseJsonOutput(res, 'gh repo view');
  if (!parsed || !parsed.nameWithOwner) {
    throw new Error('unexpected output from `gh repo view --json nameWithOwner` (no nameWithOwner); pass --repo owner/name explicitly');
  }
  return validateRepo(parsed.nameWithOwner);
}

function listRulesets(repo, runner) {
  const res = normalizeGhResult(runner(['api', `repos/${repo}/rulesets?per_page=100`]));
  throwForGhFailure(res, `list rulesets for ${repo}`, { repoNotFound: repo });
  const parsed = parseJsonOutput(res, `list rulesets for ${repo}`);
  if (!Array.isArray(parsed)) {
    throw new Error(`unexpected response listing rulesets for ${repo} (expected a JSON array)`);
  }
  return parsed;
}

function getRuleset(repo, id, runner) {
  const res = normalizeGhResult(runner(['api', `repos/${repo}/rulesets/${id}`]));
  throwForGhFailure(res, `get ruleset ${id} in ${repo}`);
  const parsed = parseJsonOutput(res, `get ruleset ${id} in ${repo}`);
  if (!isPlainObject(parsed)) {
    throw new Error(`unexpected response getting ruleset ${id} in ${repo} (expected a JSON object)`);
  }
  return parsed;
}

function writeRuleset(repo, method, id, desired, runner) {
  const endpoint = id === null || id === undefined
    ? `repos/${repo}/rulesets`
    : `repos/${repo}/rulesets/${id}`;
  const res = normalizeGhResult(runner(
    ['api', '--method', method, endpoint, '--input', '-'],
    { input: `${JSON.stringify(desired, null, 2)}\n` },
  ));
  throwForGhFailure(res, `${method} ruleset in ${repo}`, { repoNotFound: repo });
  try {
    return parseJsonOutput(res, `${method} ruleset in ${repo}`) || {};
  } catch {
    // A successful write with an unparseable/empty body still counts.
    return {};
  }
}

// List rulesets, find ours by the name in the JSON, and fetch the full
// ruleset when the list entry is a summary without rules/conditions.
function findCurrentRuleset(repo, desired, runner) {
  const list = listRulesets(repo, runner);
  const summary = list.find((r) => r && r.name === desired.name) || null;
  if (!summary) return { summary: null, current: null };
  const current = Array.isArray(summary.rules) && isPlainObject(summary.conditions)
    ? summary
    : (summary.id !== undefined && summary.id !== null
      ? getRuleset(repo, summary.id, runner)
      : summary);
  return { summary, current };
}

function desiredFromOpts(opts) {
  if (opts.desired) return validateRuleset(opts.desired, 'ruleset');
  return loadRuleset(opts.rulesetPath || opts.path || RULESET_PATH);
}

// ---------------------------------------------------------------------------
// apply / check

function applyRuleset(opts = {}) {
  const desired = desiredFromOpts(opts);
  const runner = resolveRunner(opts);
  const repo = resolveRepo(opts, runner);
  const { summary, current } = findCurrentRuleset(repo, desired, runner);

  if (!summary) {
    const created = writeRuleset(repo, 'POST', null, desired, runner);
    return {
      status: 'created',
      changed: true,
      repo,
      name: desired.name,
      id: created && created.id !== undefined ? created.id : null,
      differences: [],
      ruleset: created,
    };
  }

  const differences = diffRuleset(desired, current);
  const id = summary.id !== undefined ? summary.id : (current && current.id);
  if (differences.length === 0) {
    return {
      status: 'unchanged',
      changed: false,
      repo,
      name: desired.name,
      id: id !== undefined ? id : null,
      differences: [],
      ruleset: current,
    };
  }

  const updated = writeRuleset(repo, 'PUT', id, desired, runner);
  return {
    status: 'updated',
    changed: true,
    repo,
    name: desired.name,
    id: id !== undefined ? id : null,
    differences,
    ruleset: updated,
  };
}

function checkRuleset(opts = {}) {
  const desired = desiredFromOpts(opts);
  const runner = resolveRunner(opts);
  const repo = resolveRepo(opts, runner);
  const { summary, current } = findCurrentRuleset(repo, desired, runner);

  if (!summary) {
    return {
      status: 'missing',
      changed: false,
      repo,
      name: desired.name,
      id: null,
      differences: [`missing ruleset "${desired.name}"`],
      ruleset: null,
    };
  }

  const differences = diffRuleset(desired, current);
  return {
    status: differences.length ? 'drift' : 'ok',
    changed: false,
    repo,
    name: desired.name,
    id: summary.id !== undefined ? summary.id : null,
    differences,
    ruleset: current,
  };
}

// ---------------------------------------------------------------------------
// CLI

function parseArgs(argv = []) {
  const parsed = { command: null, repo: null, help: false };
  const usageError = (message) => {
    const err = new Error(message);
    err.isUsageError = true;
    return err;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else if (arg === '--repo') {
      if (!argv[i + 1]) throw usageError('--repo requires a value in owner/name form');
      parsed.repo = argv[++i];
    } else if (String(arg).startsWith('--repo=')) {
      parsed.repo = String(arg).slice('--repo='.length);
      if (!parsed.repo) throw usageError('--repo requires a value in owner/name form');
    } else if (String(arg).startsWith('-')) {
      throw usageError(`unknown option "${arg}"`);
    } else if (!parsed.command) {
      parsed.command = arg;
    } else {
      throw usageError(`unexpected argument "${arg}" (expected a single command: apply or check)`);
    }
  }
  if (parsed.command && parsed.command !== 'apply' && parsed.command !== 'check') {
    throw usageError(`unknown command "${parsed.command}" (expected apply or check)`);
  }
  if (parsed.repo) {
    try {
      parsed.repo = validateRepo(parsed.repo);
    } catch (err) {
      throw usageError(err.message);
    }
  }
  return parsed;
}

function main(argv = process.argv.slice(2), opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : (s) => console.log(s);
  const errorLog = typeof opts.errorLog === 'function'
    ? opts.errorLog
    : (s) => console.error(s);

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    errorLog(err && err.message ? err.message : String(err));
    errorLog(USAGE);
    return 2;
  }
  if (parsed.help) {
    log(USAGE);
    return 0;
  }
  if (!parsed.command) {
    errorLog('missing command (expected apply or check)');
    errorLog(USAGE);
    return 2;
  }

  try {
    const effective = { ...opts, repo: parsed.repo || opts.repo };
    if (parsed.command === 'apply') {
      const res = applyRuleset(effective);
      if (res.status === 'unchanged') {
        log(`[ok     ] ruleset "${res.name}" in ${res.repo} — already up to date`);
      } else if (res.status === 'created') {
        log(`[changed] ruleset "${res.name}" in ${res.repo} — created`);
      } else {
        log(`[changed] ruleset "${res.name}" in ${res.repo} — updated`);
        for (const d of res.differences) log(`[DRIFT  ] ${d}`);
      }
      return 0;
    }
    const res = checkRuleset(effective);
    if (res.status === 'ok') {
      log(`[ok     ] ruleset "${res.name}" in ${res.repo} — matches .github/rulesets/main.json`);
      return 0;
    }
    log(`[DRIFT  ] ruleset "${res.name}" in ${res.repo} — ${res.status === 'missing' ? 'missing (run: mise run github:protect)' : 'differs from .github/rulesets/main.json'}`);
    for (const d of res.differences) log(`[DRIFT  ] ${d}`);
    return 1;
  } catch (err) {
    errorLog(err && err.message ? err.message : String(err));
    return 2;
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  REPO_ROOT,
  RULESET_PATH,
  DEFAULT_RULESET_PATH,
  RENOVATE_APP_ID,
  REPOSITORY_ADMIN_ROLE_ID,
  USAGE,
  validateRepo,
  validateRuleset,
  loadRuleset,
  projectOntoDesired,
  normalizeRuleset,
  diffRuleset,
  rulesetsEqual,
  createGhRunner,
  runGh: defaultRunner,
  resolveRepo,
  listRulesets,
  getRuleset,
  applyRuleset,
  checkRuleset,
  parseArgs,
  main,
};
