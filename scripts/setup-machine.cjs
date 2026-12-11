#!/usr/bin/env node
'use strict';
// Idempotent per-machine setup (`mise run setup`), run from this repo's root.
// Supports two machine roles (resolved via --role, OBSIDIAN_MACHINE_ROLE, local.json,
// sync.config.json, or platform/GUI auto-detection):
//
//   - desktop  (default on Windows/macOS/Linux with GUI):
//       1. Linter fallback deps  npm ci into per-machine folder outside every vault
//       2. Agent hooks           install/verify marker-based hooks for Claude Code
//                                (~/.claude/settings.json), Antigravity CLI
//                                (~/.gemini/config/hooks.json) and OpenCode
//                                (~/.config/opencode/plugins/obsidian-vault-tools.js),
//                                all funnelling into scripts/hooks/agent-hook.cjs with
//                                absolute paths; --check also runs each installed hook
//                                once on a scratch note in a temporary vault
//       3. Desktop Sync (CLI)    refuse if `ob` is linked; verify Obsidian CLI + desktop Sync status
//                                per vault (printing exact one-time in-app connect steps if disconnected);
//                                seed missing plugins & sync canonical Linter rules
//
//   - headless (explicit opt-in / servers without GUI):
//       1. Linter fallback deps
//       2. Agent hooks install/check (only for harnesses present, unless --harness forces them)
//       3. Headless Sync (`ob`): sign in from 1Password, disconnect/assert desktop Sync disconnected,
//                                link + pull-only first sync, apply settings, deploy plugins
//       4. Sync timer (systemd user units): lint-then-sync every
//                                headless.syncInterval (default 3min). Skipped with a
//                                message when systemd is not running; warns (never
//                                sudo) when user lingering is off
//
// Before the role steps: seed missing local config (config/secrets.env.tpl +
// config/sync.config.local.json) via scripts/config-init.cjs with exactly one
// `op item list` call (--check only reports it as drift), and point this
// repo's core.hooksPath at .githooks when unset (reported, never overwritten).
//
// Flags: --role desktop|headless   override auto-detected machine role
//        --harness claude,agy,opencode
//                                 only install hooks for these harnesses (forces them
//                                 even when no config dir/binary is present)
//        --no-sync                 skip Sync & plugin deployment steps
//        --check                   report what would change; change nothing (exit 1 on drift)

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const configLib = require('./lib/config.cjs');
const secretsLib = require('./lib/secrets.cjs');
const cliLib = require('./lib/cli.cjs');
const fsLib = require('./lib/fs.cjs');
const processLib = require('./lib/process.cjs');
const harnessesLib = require('./lib/harnesses.cjs');
const { parseEvalOutput } = require('./lib/obsidian-eval.cjs');
const hooksLib = require('./hooks/writers.cjs');
const obsidianApp = require('./obsidian-app.cjs');
const REPO_ROOT = configLib.REPO_ROOT;

// Step reporting with scoped counters (lib/cli createReporter): `main`
// resets the reporter before a run so exit codes derive from this run
// only. The reporter is exported for tests.
const reporter = cliLib.createReporter();
const step = (name, status, detail = '') => reporter.step(name, status, detail);

// TODO(lib): lib/fs.cjs has no sha256Hex helper. This null-safe local hash
// is only for the linter-deps lockfile stamp; an unreadable lockfile must
// fail the stamp comparison closed instead of throwing (the old `sha`
// crashed linterDeps on a null read).
function sha256Hex(data) {
  if (data === null || data === undefined) return null;
  return crypto.createHash('sha256').update(data).digest('hex');
}

// The one check-mode option name and precedence: `check` (default false).
// Module-load argv is never consulted; `main` parses argv once and passes
// {check} explicitly to every step.
function isCheck(opts = {}) {
  return opts.check ?? false;
}

function parseRoleFlag(argv = process.argv.slice(2)) {
  // First --role wins (the historical scan; lib/cli parseArgs values are
  // last-wins, so main validates with parseArgs but reads the role here).
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--role' && argv[i + 1]) return argv[i + 1];
    if (String(argv[i]).startsWith('--role=')) return String(argv[i]).slice('--role='.length);
  }
  return null;
}

function parseHarnessFlag(argv = process.argv.slice(2)) {
  // lib/cli parseArgs has no multi-value accumulation, so repeated
  // --harness occurrences are collected here; the list parsing itself
  // (aliases, order, dedupe, unknown dropped) is harnesses.parseHarnessList.
  const values = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--harness' && argv[i + 1]) values.push(argv[++i]);
    else if (String(argv[i]).startsWith('--harness=')) values.push(String(argv[i]).slice('--harness='.length));
  }
  return values.length ? harnessesLib.parseHarnessList(values.join(',')) : null;
}

// 0a. Local personal config (gitignored): config/secrets.env.tpl and
// config/sync.config.local.json. On a freshly cloned machine both are
// missing; `setup` (not --check) seeds them first via the config:init logic
// in scripts/config-init.cjs (exactly one `op item list` process).
// `setup:check` reports missing files as drift and never creates them.
function ensureLocalConfig(opts = {}) {
  const check = isCheck(opts);
  const exists = opts.existsSync || fs.existsSync;
  const secretsFile = opts.secretsPath || configLib.SECRETS_TEMPLATE_FILE;
  const localFile = opts.localConfigPath || configLib.LOCAL_CONFIG_FILE;
  const missing = [];
  if (!exists(secretsFile)) missing.push(configLib.toPosixPath(path.relative(REPO_ROOT, secretsFile)));
  if (!exists(localFile)) missing.push(configLib.toPosixPath(path.relative(REPO_ROOT, localFile)));
  if (missing.length === 0) {
    step('Local config', 'ok', 'config/secrets.env.tpl and config/sync.config.local.json present');
    return { status: 'ok', missing };
  }
  if (check) {
    step('Local config', 'drift', `missing ${missing.join(', ')} — run \`mise run config:init\` (setup --check never creates local config)`);
    return { status: 'drift', missing };
  }
  const runInit = typeof opts.configInit === 'function'
    ? opts.configInit
    : () => {
        const { checkOnly: _ignored, configInit: _ignoredInit, ...initOpts } = opts;
        return require('./config-init.cjs').runConfigInit({
          ...initOpts,
          secretsPath: secretsFile,
          syncConfigPath: localFile,
          check: false,
        });
      };
  try {
    const result = runInit();
    step('Local config', 'changed', `seeded missing ${missing.join(', ')} from 1Password (one \`op item list\` call)`);
    return { status: 'changed', missing, result };
  } catch (err) {
    step('Local config', 'fail', cliLib.errorText(err));
    throw err;
  }
}

// 0b. Repo-local pre-commit hook (.githooks/pre-commit runs the PII guard on
// staged blobs). Point core.hooksPath at .githooks for THIS repo only, and
// only when it is not already set — an existing value is reported and left
// unchanged. --check reports drift instead of writing.
function ensureGitHooksPath(opts = {}) {
  const check = isCheck(opts);
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const runFn = typeof opts.runGit === 'function'
    ? opts.runGit
    : (args) => processLib.runSync('git', args, { cwd: repoRoot, timeout: 60000 });
  const get = runFn(['config', '--get', 'core.hooksPath']) || {};
  if (get.error) {
    step('Git pre-commit hook', 'fail', `could not read core.hooksPath: ${cliLib.errorText(get.error)}`);
    return { status: 'fail', hooksPath: '', changed: false };
  }
  const current = get.status === 0 ? String(get.out || '').trim().split(/\r?\n/)[0].trim() : '';
  if (current) {
    step('Git pre-commit hook', 'ok', `core.hooksPath already set to ${current} (left unchanged)`);
    return { status: 'ok', hooksPath: current, changed: false };
  }
  if (check) {
    step('Git pre-commit hook', 'drift', 'core.hooksPath is not set — run `mise run setup` to point it at .githooks');
    return { status: 'drift', hooksPath: '', changed: false };
  }
  const set = runFn(['config', 'core.hooksPath', '.githooks']) || {};
  if (set.status !== 0) {
    step('Git pre-commit hook', 'fail', `could not set core.hooksPath: ${String(set.out || '').trim().slice(0, 200) || 'git config failed'}`);
    return { status: 'fail', hooksPath: '', changed: false };
  }
  step('Git pre-commit hook', 'changed', 'set core.hooksPath to .githooks for this repo');
  return { status: 'changed', hooksPath: '.githooks', changed: true };
}

// 1. Linter fallback deps ------------------------------------------------------------------------
function linterDeps(opts = {}) {
  const check = isCheck(opts);
  const { run } = require('./obsidian-sync/common.cjs');
  const src = path.join(__dirname, 'obsidian-linter');
  const deps = require('./obsidian-linter/deps-dir.cjs');
  const lock = fsLib.readText(path.join(src, 'package-lock.json'));
  const lockHash = sha256Hex(lock);
  const stamp = path.join(deps, '.installed-lock-sha256');
  if (lockHash !== null && fsLib.readText(stamp) === lockHash && fs.existsSync(path.join(deps, 'node_modules', 'moment'))) return step('Linter deps', 'ok', deps);
  if (check) return step('Linter deps', 'drift', `not installed in ${deps}`);
  if (lockHash === null) {
    return step('Linter deps', 'fail', `could not read ${path.join(src, 'package-lock.json')}`);
  }
  fs.mkdirSync(deps, { recursive: true });
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(src, f), path.join(deps, f));
  const r = run('npm', ['ci', '--no-fund', '--no-audit', '--loglevel=error'], { cwd: deps, timeout: 300000 });
  if (r.status !== 0) return step('Linter deps', 'fail', r.out.slice(0, 300));
  fs.writeFileSync(stamp, lockHash);
  return step('Linter deps', 'changed', deps);
}

// 2. Agent hooks (writers in scripts/hooks/writers.cjs; absolute paths,
//    scratch-note verified in --check). The scratch-note verification lives
//    once in scripts/hooks/writers.cjs (`verifyInstalledHookOnScratch`,
//    run by `installAgentHooks` in check mode); setup's weaker copy was
//    the SETUP-6 duplicate and is deleted — this wrapper is the only
//    setup entry point, and it delegates to the hooks export directly.
function verifyAgentHooks(opts = {}) {
  const { checkOnly: _ignored, ...rest } = opts;
  const harnesses = opts.harnesses !== undefined ? opts.harnesses : null;
  return hooksLib.installAgentHooks({
    ...rest,
    check: isCheck(opts),
    harnesses,
    onResult: (res) => {
      const status = res.status === 'skipped' ? 'skip' : res.status;
      const detail = res.reasons && res.reasons.length ? res.reasons.join('; ') : (res.file || '');
      const label = harnessesLib.HARNESSES[res.harness] ? harnessesLib.HARNESSES[res.harness].label : res.harness;
      const kind = res.harness === 'opencode' ? 'plugin' : 'hooks';
      step(`${label} ${kind} (${res.harness})`, status, detail);
    },
  });
}

// 3. Obsidian Desktop App + CLI helpers ----------------------------------------------------------
// Open-vault discovery lives in obsidian-app.cjs (obsidianApp.openVaultPaths),
// which honours OBSIDIAN_JSON_PATH and the per-OS app config dir; the old
// setup-local copy got macOS and a missing APPDATA wrong (SETUP-4).
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function obsidianCliCommand() {
  return obsidianApp.findObsidianCli() || (process.platform === 'win32' ? 'Obsidian.com' : 'obsidian');
}

// CLI eval invocation shape is owned by obsidian-app.evalInVault; the
// transport stays the injected `c.run` so tests record calls on their fake
// common object exactly as before.
function evalDesktopSyncCode(c, v, code, cliCmd = obsidianCliCommand()) {
  return obsidianApp.evalInVault(cliCmd, v.folder, code, {
    runCli: (cmd, args) => {
      const r = c.run(cmd, args);
      const out = (r && r.out) || '';
      return { status: r ? r.status : -1, stdout: out, stderr: '', out, error: (r && r.error) || null };
    },
  });
}

function openVaultInApp(c, v, opts = {}) {
  const cliPath = opts.cliCmd || obsidianCliCommand();
  return obsidianApp.openVaultMinimized(v.path, {
    ...opts,
    cliPath,
    vaultName: v.folder,
    runCli: opts.runCli || ((cmd, args) => {
      const r = c.run(cmd, args);
      return { status: r.status, stdout: r.out || '', stderr: '', out: r.out || '' };
    }),
  });
}

// TODO(lib): lib/process.pollUntil is sync-only; this async probe-first
// loop stays local (owner's choice in wave 1) until the library grows an
// async poll. Eval output parsing is the shared last-match parser.
async function waitForVaultReady(c, v, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 45000;
  const pollMs = opts.pollMs ?? 500;
  const wait = opts.sleep || sleep;
  const cliCmd = opts.cliCmd || obsidianCliCommand();
  const readyCode = 'JSON.stringify({init:!!app.metadataCache.initialized,syncInit:!app.internalPlugins.plugins.sync?.enabled||!!app.internalPlugins.plugins.sync?.instance?.initialized})';
  const start = Date.now();
  let lastReason = 'timed out';

  while (true) {
    const r = evalDesktopSyncCode(c, v, readyCode, cliCmd);
    if (r.status === 0) {
      const raw = parseEvalOutput(r.out);
      if (raw !== null) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.init && parsed.syncInit) return;
          lastReason = `vault not ready yet (${raw})`;
        } catch {
          lastReason = `unexpected readiness output: ${(r.out || '<empty>').slice(0, 200)}`;
        }
      } else {
        lastReason = `unexpected readiness output: ${(r.out || '<empty>').slice(0, 200)}`;
      }
    } else {
      lastReason = `Obsidian CLI eval failed (exit ${r.status}): ${(r.out || 'Obsidian app not running or CLI disabled').slice(0, 200)}`;
    }
    if (Date.now() - start >= timeoutMs) {
      throw new Error(`timed out waiting for vault "${v.folder}" in Obsidian Desktop (${lastReason})`);
    }
    await wait(pollMs);
  }
}

// Fail closed: returns { status: 'connected' | 'disconnected' | 'unknown', reason, vaultName? }.
function checkDesktopSync(c, v, openVaults = obsidianApp.openVaultPaths(), opts = {}) {
  const cliCmd = opts.cliCmd || obsidianCliCommand();
  if (!openVaults.includes(path.resolve(v.path))) {
    return { status: 'unknown', reason: `vault "${v.folder}" is not open in the Obsidian desktop app` };
  }
  // Never let Obsidian.com / obsidian CLI be the thing that launches Obsidian.
  if (!obsidianApp.isObsidianRunning(opts)) {
    return { status: 'unknown', reason: 'Obsidian desktop app is not running' };
  }
  const r = evalDesktopSyncCode(
    c,
    v,
    'JSON.stringify({connected:!!app.internalPlugins.plugins.sync?.instance?.vaultId,vaultName:app.internalPlugins.plugins.sync?.instance?.vaultName||""})',
    cliCmd
  );
  if (r.status !== 0) {
    return {
      status: 'unknown',
      reason: `Obsidian CLI eval failed (exit ${r.status}): ${(r.out || 'Obsidian app not running or CLI disabled').slice(0, 200)}`,
    };
  }
  const raw = parseEvalOutput(r.out);
  if (raw !== null) {
    if (raw === 'true') return { status: 'connected', reason: 'sync plugin has an active vaultId' };
    if (raw === 'false') return { status: 'disconnected', reason: 'sync plugin has no active vaultId' };
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.connected === 'boolean') {
        return parsed.connected
          ? { status: 'connected', vaultName: parsed.vaultName || '', reason: `connected to "${parsed.vaultName || 'remote'}"` }
          : { status: 'disconnected', vaultName: '', reason: 'sync plugin has no active vaultId' };
      }
    } catch { /* fall through */ }
  }
  return { status: 'unknown', reason: `unexpected Obsidian CLI eval output: ${(r.out || '<empty>').slice(0, 200)}` };
}

// Headless-only guard: refuses when desktop Sync is connected.
function assertDesktopSyncDisconnected(c, v, openVaults = obsidianApp.openVaultPaths(), opts = {}) {
  const name = `Vault ${v.folder}`;
  const desktop = checkDesktopSync(c, v, openVaults, opts);
  if (desktop.status === 'connected') {
    const msg = 'the Obsidian app still syncs this vault: in the app, Settings → Sync → Disconnect (keep the plugin enabled), then re-run';
    step(name, 'fail', msg);
    throw new Error(`${name}: ${msg}`);
  }
  if (desktop.status !== 'disconnected') {
    const msg = `cannot verify desktop Sync is disconnected (${desktop.reason}). Open the Obsidian app, enable Settings → General → Command line interface, open vault "${v.folder}", ensure Settings → Sync → Disconnect (keep the plugin enabled), leave it open, and re-run.`;
    step(name, 'fail', msg);
    throw new Error(`${name}: ${msg}`);
  }
}

function withOpenVault(openVaults, v) {
  const resolved = path.resolve(v.path);
  return openVaults.includes(resolved) ? openVaults : [...openVaults, resolved];
}

// The one desktop-Sync verification sequence: check, then (when the caller
// allows it) open the vault minimized + wait for readiness + re-check with
// the app known-running. Open/wait failures are reported back
// ({openFailed, openRes} / {waitError}) instead of thrown, because the two
// callers treat them differently: disconnectDesktopSync fails closed,
// desktopSync keeps the `unknown` result and reports it as drift.
async function verifyDesktopSync(c, v, openVaults, opts = {}, { openIfUnknown = false } = {}) {
  let desktop = checkDesktopSync(c, v, openVaults, opts);
  if (desktop.status !== 'unknown' || !openIfUnknown) {
    return { desktop, openVaults, openFailed: false, waitError: null };
  }
  const openRes = opts.openVault ? opts.openVault(v) : openVaultInApp(c, v, opts);
  if (!openRes || openRes.status !== 0) {
    return { desktop, openVaults, openFailed: true, openRes, waitError: null };
  }
  try {
    await waitForVaultReady(c, v, opts);
  } catch (err) {
    return { desktop, openVaults, openFailed: false, waitError: err };
  }
  const updatedOpenVaults = withOpenVault(openVaults, v);
  desktop = checkDesktopSync(c, v, updatedOpenVaults, { ...opts, isRunning: () => true });
  return { desktop, openVaults: updatedOpenVaults, openFailed: false, waitError: null };
}

// Headless-only helper: disconnects Obsidian Desktop Sync for `v` before linking `ob`.
async function disconnectDesktopSync(c, v, openVaults = obsidianApp.openVaultPaths(), opts = {}) {
  const name = `Vault ${v.folder}`;
  const failClosed = (msg) => {
    step(name, 'fail', msg);
    throw new Error(`${name}: ${msg}`);
  };

  const verified = await verifyDesktopSync(c, v, openVaults, opts, { openIfUnknown: true });
  if (verified.openFailed) {
    failClosed(`failed to open vault "${v.folder}" in Obsidian Desktop: ${(verified.openRes && verified.openRes.out) || 'launch failed'}`);
  }
  if (verified.waitError) {
    failClosed(`cannot verify desktop Sync is disconnected (${verified.waitError.message}). Ensure Obsidian Desktop is installed and Settings → General → Command line interface is enabled.`);
  }
  const desktop = verified.desktop;

  if (desktop.status === 'disconnected') {
    return { status: 'disconnected', disconnectedNow: false };
  }
  if (desktop.status !== 'connected') {
    failClosed(`cannot verify desktop Sync state (${desktop.reason})`);
  }

  const cliCmd = opts.cliCmd || obsidianCliCommand();
  const disconnectCode = '(async()=>{const s=app.internalPlugins.plugins.sync?.instance;if(!s)throw new Error("sync plugin instance missing");if(typeof s.unsetup!=="function")throw new Error("sync.instance.unsetup is not a function");await s.unsetup();return String(!!s.vaultId)})()';
  const discRes = evalDesktopSyncCode(c, v, disconnectCode, cliCmd);
  if (discRes.status !== 0 || parseEvalOutput(discRes.out) !== 'false') {
    failClosed(`desktop Sync disconnect failed (exit ${discRes.status}): ${(discRes.out || '<empty>').slice(0, 200)}`);
  }

  const post = checkDesktopSync(c, v, withOpenVault(verified.openVaults, v), opts);
  if (post.status !== 'disconnected') {
    failClosed(`post-disconnect verification failed (${post.status}: ${post.reason})`);
  }
  return { status: 'disconnected', disconnectedNow: true };
}

// Plugin deployment opts: everything the caller was given (notably an
// injected fetch in tests, or a plugins config path) plus any explicit
// pluginDeployOpts, with the caller's check flag winning last.
function pluginDeployOptsFor(opts = {}, extra = {}) {
  const { pluginDeployOpts, checkOnly: _ignoredOpts, ...rest } = opts || {};
  const { checkOnly: _ignoredDeploy, ...deployOpts } = pluginDeployOpts || {};
  return { ...rest, ...deployOpts, ...extra };
}

async function deployPluginsForVault(v, opts = {}) {
  const check = isCheck(opts);
  const name = `Plugins ${v.folder}`;
  if (!fs.existsSync(v.path)) {
    step(name, check ? 'drift' : 'fail', `vault directory missing (${v.path})`);
    return { status: check ? 'drift' : 'fail', changes: [], drifts: ['vault missing'], errors: [] };
  }
  try {
    const { deployVaultConfig } = require('./obsidian-plugins/deploy.cjs');
    const { checkOnly: _ignored, ...deployOpts } = opts;
    const res = await deployVaultConfig(v.path, { ...deployOpts, check });
    const firstError = res.errors && res.errors[0] ? (res.errors[0].message || String(res.errors[0])) : '';
    const detail = res.status === 'ok'
      ? 'plugins seeded & up to date, Linter rules & app.json up to date'
      : res.status === 'drift'
        ? `${res.drifts.length} file(s) missing/differ: ${res.drifts.slice(0, 4).join(', ')}`
        : res.status === 'fail'
          ? `${res.errors.length} plugin(s) failed to seed: ${firstError}`
          : `${res.changes.length} file(s) deployed`;
    step(name, res.status, detail);
    return res;
  } catch (err) {
    const message = cliLib.errorText(err);
    step(name, 'fail', message);
    return { status: 'fail', changes: [], drifts: [], errors: [{ message }] };
  }
}

// Secrets (scripts/lib/secrets.cjs): values come from the environment or
// config/secrets.env.tpl, resolved in batches with at most one `op` process
// per batch (see resolveBatch there). A vault's E2EE password lives in
// OBSIDIAN_E2EE_<FOLDER>; printing the env var name is fine, printing its
// value or reference is not.
// The one secrets coercion is secretsLib.adaptSecrets: opts may carry a
// full secrets object (`secrets`), bare getSecret/getSecretRef/resolveBatch
// functions, or createSecrets construction opts (env/template/runBatch/
// opRun...). Only the secrets-shaped keys are picked, so unrelated opts
// (e.g. a `run` runner) can never leak into secret resolution. The `c`
// (common) parameter of the E2EE helpers below is kept for signature
// compatibility but no longer consulted for secrets.
function secretsOf(opts = {}) {
  return secretsLib.adaptSecrets({
    secrets: opts.secrets,
    getSecret: opts.getSecret,
    getSecretRef: opts.getSecretRef,
    resolveBatch: opts.resolveBatch,
    env: opts.env,
    templatePath: opts.templatePath,
    template: opts.template,
    templateText: opts.templateText,
    runBatch: opts.runBatch,
    opRun: opts.opRun,
  });
}

function e2eeConfigured(c, v, opts = {}) {
  const secrets = secretsOf(opts);
  try { return Boolean(secrets.hasSecret(secretsLib.e2eeSecretName(v.folder))); } catch { return false; }
}

function resolveE2eePassword(c, v, opts = {}) {
  const secrets = secretsOf(opts);
  const name = secretsLib.e2eeSecretName(v.folder);
  let ref = null;
  try { ref = secrets.getSecretRef(name); } catch { ref = null; }
  // A batch resolved once for every vault needing linking (headlessSync)
  // takes precedence: no further `op` process may be spawned per vault.
  const preResolved = opts.e2eeResolved;
  if (preResolved && Object.prototype.hasOwnProperty.call(preResolved, name)) {
    const value = preResolved[name] === undefined || preResolved[name] === '' ? null : preResolved[name];
    const configured = ref !== null && ref !== undefined ? true : Boolean(value);
    return { name, ref, value: configured ? value : null, configured };
  }
  const value = secrets.getSecret(name) || null;
  const configured = ref !== null && ref !== undefined ? true : Boolean(value);
  return { name, ref, value, configured };
}

// Resolve the E2EE passwords for every vault that needs linking in this run
// in ONE batch (one `op` process), before the linking loop. Names already
// provided as plain environment values are excluded inside resolveBatch.
// Returns { <env var name>: <value|null> } keyed by e2eeSecretName(vault).
// Throws when the batch cannot be resolved — callers fail the vault without
// linking rather than half-linking with a guessed password of null when a
// reference is configured (syncVault re-checks `configured` per vault).
function resolveE2eeBatch(c, vaults, opts = {}) {
  const secrets = secretsOf(opts);
  const names = [];
  for (const v of vaults || []) {
    const name = secretsLib.e2eeSecretName(v.folder);
    if (!names.includes(name)) names.push(name);
  }
  if (names.length === 0) return {};
  return secrets.resolveBatch(names);
}

// Sync settings safety: the .obsidian plugin settings must keep syncing
// (community-plugin / community-plugin-data in `configs`), because mobile
// devices receive the Linter rules and plugins through Sync. setup:check
// reports drift when a vault's effective configs drops either entry, and
// applying a sync-config always re-adds them (see applySyncConfig below).
const REQUIRED_SYNC_CONFIGS = ['community-plugin', 'community-plugin-data'];

function effectiveSyncConfigs(v, cfg) {
  const list = (v && v.sync && v.sync.configs) || (v && v.configs)
    || (cfg && cfg.defaults && cfg.defaults.configs) || [];
  return Array.isArray(list) ? [...list] : [];
}

function configsWithRequiredSyncSettings(list) {
  const out = Array.isArray(list) ? [...list] : [];
  for (const required of REQUIRED_SYNC_CONFIGS) {
    if (!out.includes(required)) out.push(required);
  }
  return out;
}
function findSyncConfigDrift(cfg) {
  const problems = [];
  for (const v of (cfg && cfg.vaults) || []) {
    const configs = effectiveSyncConfigs(v, cfg);
    const missing = REQUIRED_SYNC_CONFIGS.filter((name) => !configs.includes(name));
    if (missing.length) {
      problems.push({ folder: v.folder || v.path, vault: v.folder, missing, configs });
    }
  }
  return problems;
}
function reportSyncConfigDrift(cfg, opts = {}) {
  const problems = findSyncConfigDrift(cfg);
  const shouldReport = isCheck(opts);
  if (shouldReport) {
    for (const p of problems) {
      step(
        `Vault ${p.folder} Sync configs`,
        'drift',
        `configs missing ${p.missing.join(', ')} — .obsidian plugin settings must keep syncing `
          + `for mobile devices (effective configs: ${p.configs.join(',') || '(none)'})`,
      );
    }
  }
  return problems;
}

// 4. Desktop role setup --------------------------------------------------------------------------
async function desktopSync(c = require('./obsidian-sync/common.cjs'), openVaults = obsidianApp.openVaultPaths(), opts = {}) {
  const check = isCheck(opts);
  const cfg = c.loadConfig();
  configLib.requireVaults(cfg);
  if (check) reportSyncConfigDrift(cfg, { check: true });
  // Desktop role installs no systemd timer: the Obsidian app syncs
  // continuously and the agent hooks cover agents.
  console.log(`Role: desktop — Obsidian root: ${cfg.rootPath} — vaults: ${cfg.vaults.map((v) => v.folder).join(', ')}`);

  // 4a. Enforce one sync client per vault: refuse if `ob` is linked for any vault.
  let obConflict = false;
  for (const v of cfg.vaults) {
    if (c.obLinked(v)) {
      obConflict = true;
      step(`Vault ${v.folder} (ob guard)`, 'fail', `ob Headless Sync is linked on a desktop machine; run \`ob sync-unlink --path "${v.path}"\` first`);
    }
  }
  if (obConflict) {
    throw new Error('Desktop role refuses to proceed while `ob` Headless Sync is linked for one or more vaults.');
  }

  // 4b. Verify Obsidian CLI availability & obsidian.json cli=true.
  const cliPath = opts.cliCmd || obsidianApp.findObsidianCli();
  const obsJson = opts.obsJson !== undefined ? opts.obsJson : obsidianApp.readObsidianJson();
  if (!cliPath) {
    step('Obsidian CLI', 'fail', 'Obsidian CLI binary not found (install Obsidian >= 1.12.7)');
  } else if (!obsJson || obsJson.cli !== true) {
    step('Obsidian CLI', 'drift', 'enable Settings → General → Command line interface in the Obsidian app');
  } else {
    step('Obsidian CLI', 'ok', cliPath);
  }

  // 4d. Verify desktop Sync status for each vault via CLI (CLI cannot non-interactively connect
  //     a remote vault with E2E password, so print the exact one-time in-app step on drift).
  for (const v of cfg.vaults) {
    const name = `Vault ${v.folder}`;
    const verified = await verifyDesktopSync(
      c,
      v,
      openVaults,
      { ...opts, cliCmd: cliPath || obsidianCliCommand() },
      { openIfUnknown: !check && Boolean(cliPath) && Boolean(obsJson && obsJson.cli === true) },
    );
    const desktop = verified.desktop;

    if (desktop.status === 'connected') {
      const remoteLabel = desktop.vaultName || v.remoteVault;
      step(name, 'ok', `desktop Sync connected (${remoteLabel})`);
    } else {
      const e2eHint = e2eeConfigured(c, v, opts) ? ` using the E2E password from 1Password (env var ${secretsLib.e2eeSecretName(v.folder)})` : '';
      const oneTimeStep = `In Obsidian, open vault "${v.folder}" → Settings → Sync → Connect to remote vault "${v.remoteVault}"${e2eHint}`;
      step(name, 'drift', `${desktop.reason}. One-time step: ${oneTimeStep}`);
    }
  }

  // 4d. Seed plugins + enforce canonical Linter rules per vault. The
  //     plugins step owns the data.json write (deployLinterRules inside
  //     deployVaultConfig) — desktop setup no longer writes the rules a
  //     second time from a possibly different source (SETUP-2).
  if (!opts.skipPluginDeploy) {
    const deployExtra = { check };
    if (typeof opts.canonicalPath === 'string' && opts.canonicalPath) deployExtra.canonicalPath = opts.canonicalPath;
    for (const v of cfg.vaults) {
      await deployPluginsForVault(v, pluginDeployOptsFor(opts, deployExtra));
    }
  }
}

// 5. Headless role setup (unchanged `ob` flow) ---------------------------------------------------
function applySyncConfig(c, cfg, v, mode) {
  const s = v.sync;
  return c.run('ob', ['sync-config', '--path', v.path, '--mode', mode, '--conflict-strategy', s.conflictStrategy,
    '--file-types', s.fileTypes.join(','), '--configs', configsWithRequiredSyncSettings(s.configs).join(','), '--excluded-folders', s.excludedFolders.join(','),
    '--device-name', cfg.deviceName]);
}

// Headless-only: install (or, in check mode, report drift for) the systemd
// user timer that runs lint-then-sync periodically. Rendering, quoting,
// linger and the systemctl calls live in scripts/headless/systemd.cjs and
// are all injectable; this wrapper only translates the result into steps.
function ensureHeadlessSyncTimer(opts = {}) {
  const check = isCheck(opts);
  const cfg = opts.cfg;
  let res;
  try {
    const systemdLib = require('./headless/systemd.cjs');
    const { checkOnly: _ignored, ...rest } = opts;
    res = systemdLib.ensureSystemdTimer({
      ...rest,
      cfg,
      check,
      scriptPath: opts.scriptPath || path.join(REPO_ROOT, 'scripts', 'headless', 'lint-then-sync.cjs'),
    });
  } catch (err) {
    const msg = cliLib.errorText(err);
    step('Headless sync timer', 'fail', msg);
    return { status: 'fail', reasons: [msg] };
  }
  if (res.status === 'skipped') {
    step('Headless sync timer', 'skip', res.reason);
  } else if (res.status === 'fail') {
    step('Headless sync timer', 'fail', (res.reasons || []).join('; ') || 'failed');
  } else if (res.status === 'drift') {
    const mainReasons = (res.driftReasons || []).filter((r) => !/^linger is off/.test(r));
    if (mainReasons.length) {
      step('Headless sync timer', 'drift', mainReasons.join('; '));
    } else {
      // Only linger is off (reported separately below); the units, enabled
      // state, and active state themselves match.
      step('Headless sync timer', 'ok', `installed in ${res.systemdUserDir} (every ${res.syncInterval}), timer enabled and active`);
    }
  } else if (res.status === 'changed') {
    step('Headless sync timer', 'changed', `${(res.changedFiles || []).join(', ')} installed in ${res.systemdUserDir} (every ${res.syncInterval}), timer enabled`);
  } else {
    step('Headless sync timer', 'ok', check
      ? `installed in ${res.systemdUserDir} (every ${res.syncInterval}), timer enabled and active`
      : `installed in ${res.systemdUserDir} (every ${res.syncInterval}), timer enabled`);
  }
  if (res.linger && res.linger.enabled === false) {
    // Warn only: never run sudo from setup. The user runs the printed
    // command once so the timer survives logout/reboot without a login.
    step('Headless sync timer linger', 'drift', `linger is off — run: ${res.linger.command}`);
  }
  return res;
}
async function syncVault(c, cfg, v, remoteList, openVaults = obsidianApp.openVaultPaths(), opts = {}) {
  const check = isCheck(opts);
  const name = `Vault ${v.folder}`;
  if (!remoteList.includes(`"${v.remoteVault}"`)) return step(name, 'fail', `remote vault "${v.remoteVault}" not in your account`);

  // headlessSync's pre-loop already asserted/disconnected every vault
  // before the E2EE batch; syncVault must not verify a second time.
  if (!opts.desktopSyncVerified) {
    if (check) assertDesktopSyncDisconnected(c, v, openVaults, opts);
    else await disconnectDesktopSync(c, v, openVaults, opts);
  }

  if (c.obLinked(v)) {
    if (check) {
      step(name, 'ok', `linked (${v.path})`);
      if (!opts.skipPluginDeploy) await deployPluginsForVault(v, pluginDeployOptsFor(opts, { check: true }));
      return;
    }
    const r = applySyncConfig(c, cfg, v, v.sync.mode);
    step(name, r.status === 0 ? 'ok' : 'fail', r.status === 0 ? `linked, settings applied (${v.path})` : r.out.slice(0, 300));
    if (r.status === 0 && !opts.skipPluginDeploy) {
      await deployPluginsForVault(v, pluginDeployOptsFor(opts, { check }));
    }
    return;
  }
  if (check) return step(name, 'drift', 'not linked');

  fs.mkdirSync(v.path, { recursive: true });
  const args = ['sync-setup', '--vault', v.remoteVault, '--path', v.path, '--device-name', cfg.deviceName];
  const e2eeInfo = resolveE2eePassword(c, v, opts);
  const e2ee = e2eeInfo.configured ? e2eeInfo.value : null;
  if (e2eeInfo.configured && !e2ee) return step(name, 'fail', `could not read the E2E password for ${e2eeInfo.name} from 1Password (locked, or reference wrong)`);
  if (e2ee) args.push('--password', e2ee);
  let r = c.run('ob', args, { timeout: 300000, input: '' });
  if (r.status !== 0) return step(name, 'fail', `link: ${secretsLib.redactSecrets(r.out, [e2ee]).slice(0, 300)}`);

  // First pass download-only: a new or near-empty local folder must never push over the remote.
  r = applySyncConfig(c, cfg, v, 'pull-only');
  if (r.status === 0) r = c.run('ob', ['sync', '--path', v.path], { timeout: 1800000 });
  if (r.status !== 0) return step(name, 'fail', `first download: ${r.out.slice(-300)}`);
  r = applySyncConfig(c, cfg, v, v.sync.mode);
  step(name, r.status === 0 ? 'changed' : 'fail', r.status === 0 ? `linked, downloaded, mode ${v.sync.mode} (${v.path})` : r.out.slice(0, 300));
  if (r.status === 0 && !opts.skipPluginDeploy) {
    await deployPluginsForVault(v, pluginDeployOptsFor(opts, { check }));
  }
}

async function headlessSync(c = require('./obsidian-sync/common.cjs'), openVaults = obsidianApp.openVaultPaths(), opts = {}) {
  const check = isCheck(opts);
  const cfg = c.loadConfig();
  configLib.requireVaults(cfg);
  if (check) reportSyncConfigDrift(cfg, { check: true });
  console.log(`Role: headless — Obsidian root: ${cfg.rootPath} — vaults: ${cfg.vaults.map((v) => v.folder).join(', ')}`);

  let acct = c.obAccountCheck();
  if (acct.result === 'offline') return step('Headless Sync', 'fail', 'offline; cannot reach Obsidian');
  if (acct.result === 'auth') {
    if (check) return step('Obsidian sign-in', 'drift', 'not signed in');
    const r = c.obLogin(cfg, {
      secrets: opts.secrets,
      getSecret: opts.getSecret,
      resolveBatch: opts.resolveBatch,
      runBatch: opts.runBatch,
      opRun: opts.opRun,
      env: opts.env,
      templatePath: opts.templatePath,
      template: opts.template,
      templateText: opts.templateText,
    });
    if (!r.ok) return step('Obsidian sign-in', 'fail', `${r.detail}. Unlock 1Password and re-run.`);
    acct = c.obAccountCheck();
    step('Obsidian sign-in', acct.result === 'ok' ? 'changed' : 'fail', 'from 1Password');
    if (acct.result !== 'ok') return;
  } else step('Obsidian sign-in', 'ok');

  for (const v of cfg.vaults) {
    if (check) assertDesktopSyncDisconnected(c, v, openVaults, opts);
    else await disconnectDesktopSync(c, v, openVaults, opts);
  }

  // Resolve the E2EE passwords for ALL vaults that need linking in this run
  // in one batch (one `op` process), before the linking loop — never one
  // `op` process per vault. Check mode resolves nothing.
  let e2eeResolved = {};
  if (!check) {
    const toLink = cfg.vaults.filter((v) => acct.out.includes(`"${v.remoteVault}"`) && !c.obLinked(v));
    if (toLink.length) {
      try {
        e2eeResolved = resolveE2eeBatch(c, toLink, opts) || {};
      } catch {
        step('E2EE passwords', 'fail', 'could not resolve E2EE passwords from 1Password in one batch (locked, or `op` not signed in) — vaults with a configured E2EE password will not link');
        e2eeResolved = {};
        for (const v of toLink) e2eeResolved[secretsLib.e2eeSecretName(v.folder)] = null;
      }
    }
  }

  for (const v of cfg.vaults) await syncVault(c, cfg, v, acct.out, openVaults, { ...opts, e2eeResolved, desktopSyncVerified: true });

  // Periodic lint-then-sync timer (headless only). In --check mode this
  // reports drift instead of writing; without systemd it skips cleanly.
  if (!opts.skipSystemdTimer && !opts.skipHeadlessTimer && !opts.skipTimer) {
    ensureHeadlessSyncTimer({ ...opts, cfg, check });
  }
}

function usage() {
  return [
    'Usage: node scripts/setup-machine.cjs [--role desktop|headless] [--check] [--no-sync] [--harness <list>]',
    '',
    'Per-machine setup. On a freshly cloned machine, missing local config',
    '(config/secrets.env.tpl, config/sync.config.local.json) is seeded first',
    'by the config:init logic (exactly one `op item list` process); --check',
    'reports missing local config as drift and never creates it. Setup also',
    'points this repo\'s core.hooksPath at .githooks when unset.',
    '',
    'New machine: install mise (or run bootstrap.sh / bootstrap.ps1), clone,',
    '`mise trust`, `mise run config:init`, `mise run config:check`,',
    '`mise run setup`, `mise run setup:check`.',
    '',
    'Headless machines have no 1Password desktop app: `op` there uses',
    '`op signin` or a service account token (OP_SERVICE_ACCOUNT_TOKEN). The',
    'one-call-per-batch design still applies — every batch of secrets is',
    'resolved with a single `op` process.',
    '',
    'Flags:',
    '  --role desktop|headless   machine role (default: auto-detect)',
    `  --harness a,b,c           only these agent harnesses: ${harnessesLib.HARNESS_NAMES.join(', ')}`,
    '  --no-sync                 skip Sync & plugin deployment',
    '  --check                   report drift, change nothing (exit 1 on drift)',
    '  --help                    show this text',
  ].join('\n');
}

if (require.main === module) {
  (async () => {
    process.exitCode = await cliLib.runMain(async (argv) => {
      const parsed = cliLib.parseArgs(argv, {
        booleans: ['--check', '--no-sync'],
        values: ['--role', '--harness'],
      });
      if (parsed.flags.help) {
        console.log(usage());
        return 0;
      }
      const check = parsed.flags.check;
      const noSync = parsed.flags.noSync;
      reporter.reset();
      const c = require('./obsidian-sync/common.cjs');
      console.log(`obsidian-vault-tools: ${REPO_ROOT}${check ? ' (check only)' : ''}`);
      ensureLocalConfig({ check });
      ensureGitHooksPath({ check });
      const cfg = c.loadConfig();
      const role = configLib.resolveMachineRole(cfg, { role: parseRoleFlag(argv) });
      console.log(`Role: ${role}`);
      linterDeps({ check });
      verifyAgentHooks({ check, harnesses: parseHarnessFlag(argv) });
      if (noSync) step('Sync', 'skip', '--no-sync');
      else if (role === 'desktop') await desktopSync(c, obsidianApp.openVaultPaths(), { check });
      else await headlessSync(c, obsidianApp.openVaultPaths(), { check });
      const counts = reporter.counts();
      if (counts.fail) return 2;
      if (check && counts.drift) return 1;
      return 0;
    }, { usage: () => usage(), errorExit: 2 });
  })();
}

module.exports = {
  REPO_ROOT,
  reporter,
  parseRoleFlag,
  parseHarnessFlag,
  verifyAgentHooks,
  openVaultInApp,
  waitForVaultReady,
  checkDesktopSync,
  assertDesktopSyncDisconnected,
  disconnectDesktopSync,
  deployPluginsForVault,
  pluginDeployOptsFor,
  desktopSync,
  syncVault,
  headlessSync,
  REQUIRED_SYNC_CONFIGS,
  effectiveSyncConfigs,
  configsWithRequiredSyncSettings,
  findSyncConfigDrift,
  reportSyncConfigDrift,
  ensureHeadlessSyncTimer,
  resolveE2eePassword,
  resolveE2eeBatch,
  ensureLocalConfig,
  ensureGitHooksPath,
  usage,
};
