#!/usr/bin/env node
'use strict';
// Headless lint-then-sync loop (run once per timer tick; see systemd/).
//
// Obsidian Headless (`ob`) has no pre-upload hook, and `ob sync --continuous`
// would upload notes as soon as they change. Instead this script, for each
// configured vault in order:
//   1. takes a per-vault lock in the per-machine state dir (never in a vault),
//   2. lints notes changed since the last successful run with the headless
//      linter (scripts/obsidian-linter/lint.cjs: the vault's own plugin code
//      and data.json, so results match the desktop app),
//   3. checks the same notes against the vault's framework config, when it
//      has one (scripts/framework.config.json; report only: findings are
//      logged and never hold back the sync),
//   4. runs one-shot `ob sync --path <vault>` (never --continuous),
//   5. on success records the run's timestamp in the state file.
//
// A note that cannot be linted is logged with its vault-relative path and the
// run continues: sync is never held back for it. The process exits non-zero
// only when a sync failed, so systemd shows the failure.
//
// Usage:
//   node lint-then-sync.cjs [--vault <folder>] [--dry-run]
//
// --dry-run lints in --check mode only: no sync, no state update.
//
// Everything external is injectable for tests: config, state dir, clock
// (`now`), the `ob` runner (`run`), the linter (`lint`), the framework
// checker (`framework`), logging, and the
// process-liveness probe for locks. Tests must use temp dirs and fakes.

const fs = require('node:fs');
const path = require('node:path');

const common = require('../obsidian-sync/common.cjs');
const configLib = require('../lib/config.cjs');
const secretsLib = require('../lib/secrets.cjs');
const cliLib = require('../lib/cli.cjs');
const fsLib = require('../lib/fs.cjs');
const processLib = require('../lib/process.cjs');
const { collectVaultMd, filterFilesModifiedAfter, toVaultRel } = require('../lib/vault-files.cjs');
const { normalizeLintError, normalizeLintResult } = require('../lib/lint-result.cjs');
const frameworkConfig = require('../framework/config.cjs');
const frameworkCheck = require('../framework/check.cjs');

const DEFAULT_STATE_FILENAME = 'lint-then-sync-state.json';
const DEFAULT_LINT_SCRIPT = configLib.LINTER_HEADLESS_SCRIPT;
const DEFAULT_SYNC_TIMEOUT_MS = 1800000;
const DEFAULT_LINT_TIMEOUT_MS = 600000;
const DEFAULT_LINT_BATCH_SIZE = 100;

// The state writer only ever writes finite millisecond numbers
// ({ vaults: { "<folder>": <number> } }), and the injected clock returns
// the same shape. Anything else is not a timestamp.
function toMs(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseArgs(argv = []) {
  const parsed = cliLib.parseArgs(argv, { booleans: ['dry-run'], values: ['vault'] });
  if (parsed.rest.length) throw new cliLib.UsageError(`unexpected argument: ${parsed.rest[0]}`);
  return { vault: parsed.values.vault, dryRun: parsed.flags.dryRun, help: parsed.flags.help };
}

function usage() {
  return [
    'Usage: node lint-then-sync.cjs [--vault <folder>] [--dry-run]',
    '',
    'Lint notes changed since the last successful run with the headless',
    'Obsidian Linter, then run a one-shot `ob sync --path <vault>` per vault.',
    '--dry-run lints in check mode only (no sync, no state update).',
  ].join('\n');
}

function secretValuesToRedact(opts = {}) {
  const values = [];
  const add = (v) => { if (v !== null && v !== undefined && String(v) !== '') values.push(String(v)); };
  if (Array.isArray(opts.secretsToRedact)) opts.secretsToRedact.forEach(add);
  const env = opts.env || process.env;
  for (const [key, value] of Object.entries(env || {})) {
    if (secretsLib.ACCOUNT_SECRET_NAMES.includes(key) || key.startsWith(secretsLib.E2EE_SECRET_PREFIX)) {
      add(value);
    }
  }
  return values;
}

function redactSyncOutput(text, opts = {}) {
  let out = secretsLib.redactSecrets(text == null ? '' : String(text), secretValuesToRedact(opts));
  out = secretsLib.redactOpRefs(out, '***');
  return out;
}

// ---------------------------------------------------------------------------
// Vault note selection (walkFiles via lib/vault-files: sorted, tolerant)
// ---------------------------------------------------------------------------
function selectChangedNotes(vaultDir, sinceMs) {
  const all = collectVaultMd(vaultDir);
  const since = toMs(sinceMs);
  if (since === null) return all;
  return filterFilesModifiedAfter(all, since);
}

// ---------------------------------------------------------------------------
// State file: { "vaults": { "<folder>": <timestamp ms> } }
// ---------------------------------------------------------------------------
function stateKeyForVault(vault) {
  return configLib.vaultKey(vault) || 'vault';
}

// Only the writer's own shape: { vaults: { "<folder>": <number> } }.
function normalizeStateMap(parsed) {
  const map = {};
  const vaults = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.vaults : null;
  if (vaults && typeof vaults === 'object' && !Array.isArray(vaults)) {
    for (const [key, value] of Object.entries(vaults)) {
      const ms = toMs(value);
      if (ms !== null) map[key] = ms;
    }
  }
  return map;
}

function loadState(stateFile) {
  const probe = fsLib.tryReadJson(stateFile);
  if (!probe.exists || probe.parseError) return { vaults: {} };
  return { vaults: normalizeStateMap(probe.parsed) };
}

function saveState(stateFile, vaultsMap) {
  const map = normalizeStateMap({ vaults: vaultsMap });
  fsLib.writeAtomic(stateFile, fsLib.serializeJson({ vaults: map }));
  return map;
}

// ---------------------------------------------------------------------------
// Per-vault locks in the state dir (never inside a vault)
// ---------------------------------------------------------------------------
function lockPathForVault(vault, stateDir) {
  const folder = stateKeyForVault(vault);
  const safe = folder.replace(/[^A-Za-z0-9_.-]/g, '_') || 'vault';
  const hash = fsLib.sha256Hex(`${vault && vault.path ? String(vault.path) : ''}\0${folder}`).slice(0, 8);
  return path.join(stateDir, `lint-then-sync-${safe}-${hash}.lock`);
}

function parseLockPid(content) {
  const first = String(content || '').trim().split(/\s+/)[0];
  const pid = Number.parseInt(first, 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function isProcessAlive(pid, opts = {}) {
  if (typeof opts.isProcessAlive === 'function') {
    try { return Boolean(opts.isProcessAlive(pid)); } catch { return false; }
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function acquireLock(vault, opts = {}) {
  const stateDir = opts.stateDir || common.BASE;
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = lockPathForVault(vault, stateDir);
  const now = opts.now || (() => Date.now());

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        const at = toMs(now()) ?? Date.now();
        fs.writeFileSync(fd, `${process.pid}\n${new Date(at).toISOString()}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          const content = fs.readFileSync(lockPath, 'utf8');
          if (parseLockPid(content) === process.pid) fs.rmSync(lockPath, { force: true });
        } catch { /* already gone */ }
      };
      return { acquired: true, held: true, lockPath, pid: process.pid, holderPid: process.pid, release };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
    }

    let content = '';
    let stat = null;
    try {
      content = fs.readFileSync(lockPath, 'utf8');
      stat = fs.statSync(lockPath);
    } catch {
      continue; // holder released between open and read; retry
    }
    const holderPid = parseLockPid(content);
    if (holderPid && isProcessAlive(holderPid, opts)) {
      const noop = () => {};
      return { acquired: false, held: true, lockPath, pid: null, holderPid, release: noop };
    }
    if (!holderPid && stat) {
      // A just-created lock with nothing written yet may belong to a process
      // that is about to write its pid; only reclaim it once it is stale.
      const ageMs = Date.now() - stat.mtimeMs;
      if (ageMs >= 0 && ageMs < 5000) {
        const noop = () => {};
        return { acquired: false, held: true, lockPath, pid: null, holderPid: null, release: noop };
      }
    }
    // Stale lock: dead holder, garbage, or an old empty file. Reclaim it.
    try { fs.rmSync(lockPath, { force: true }); } catch { /* retry loop decides */ }
  }
  const noop = () => {};
  return { acquired: false, held: true, lockPath, pid: null, holderPid: null, release: noop };
}

// ---------------------------------------------------------------------------
// Headless linter (default: subprocess to lint.cjs --json, batched)
// ---------------------------------------------------------------------------
async function defaultLintVault(request = {}) {
  const vault = request.vault || {};
  const vaultPath = request.vaultPath || vault.path;
  const files = request.files || [];
  const dryRun = Boolean(request.dryRun);
  const lintScript = request.lintScript || DEFAULT_LINT_SCRIPT;
  const nodePath = request.nodePath || process.execPath;
  const batchSize = Math.max(1, Number(request.lintBatchSize) || DEFAULT_LINT_BATCH_SIZE);
  const timeout = request.lintTimeout ?? DEFAULT_LINT_TIMEOUT_MS;

  const allErrors = [];
  const allChanged = [];
  const outChunks = [];
  let sawCheckChanges = false;
  let sawFailure = false;

  for (let i = 0; i < files.length; i += batchSize) {
    const chunk = files.slice(i, i + batchSize);
    const args = [lintScript, '--vault', vaultPath, ...(dryRun ? ['--check'] : []), '--json', ...chunk];
    const r = processLib.runSync(nodePath, args, {
      encoding: 'utf8',
      timeout,
      env: request.env || process.env,
      spawnSync: request.spawnSync,
    });
    if (r.error) {
      sawFailure = true;
      allErrors.push({ path: null, message: cliLib.errorText(r.error) });
      continue;
    }
    // Preferred: the --json contract ({considered, changed, errors, version}).
    let json = null;
    try { json = JSON.parse(String(r.stdout || '').trim()); } catch { json = null; }
    if (json && Array.isArray(json.changed) && Array.isArray(json.errors)) {
      allChanged.push(...json.changed.map(String));
      for (const e of json.errors) allErrors.push(normalizeLintError(e, vaultPath));
      if (r.status === 1) sawCheckChanges = true;
      else if (r.status !== 0) sawFailure = true;
      continue;
    }
    // Fallback for an older lint.cjs without --json: scrape the human lines.
    const normalized = normalizeLintResult({
      status: r.status < 0 ? 2 : r.status,
      stdout: r.stdout || '',
      stderr: r.stderr || '',
      error: r.error || null,
    }, vaultPath);
    if (normalized.out) outChunks.push(normalized.out);
    allChanged.push(...normalized.changed);
    allErrors.push(...normalized.errors);
    if (normalized.status === 1) sawCheckChanges = true;
    else if (normalized.status !== 0) sawFailure = true;
  }

  return {
    status: allErrors.length || sawFailure ? 2 : (sawCheckChanges ? 1 : 0),
    out: outChunks.join('\n'),
    errors: allErrors,
    changed: allChanged,
  };
}

// ---------------------------------------------------------------------------
// One-shot `ob sync` (never --continuous)
// ---------------------------------------------------------------------------
// Default framework pass: null when the vault has no framework config,
// else the checkFiles result for the changed notes. An invalid config throws.
function defaultFrameworkVault({ vaultPath, files } = {}) {
  const config = frameworkConfig.loadFrameworkConfig(vaultPath);
  if (!config) return null;
  return frameworkCheck.checkFiles(vaultPath, files, config);
}

async function runObSync(vault, opts = {}) {
  const args = ['sync', '--path', vault.path];
  const runner = opts.run || common.run;
  const raw = await runner('ob', args, { timeout: opts.syncTimeout ?? DEFAULT_SYNC_TIMEOUT_MS });
  const normalized = processLib.normalizeRunResult(raw);
  const out = normalized.out || (normalized.error ? cliLib.errorText(normalized.error) : '');
  return {
    status: normalized.status,
    ok: normalized.status === 0,
    out: redactSyncOutput(out, opts),
    command: ['ob', ...args],
  };
}

// ---------------------------------------------------------------------------
// Per-vault processing and the whole run
// ---------------------------------------------------------------------------
function resolveVaults(cfg, filter) {
  const all = (cfg && Array.isArray(cfg.vaults)) ? cfg.vaults : [];
  if (!filter) {
    if (!all.length) throw new Error(configLib.NO_VAULTS_MESSAGE);
    return all;
  }
  const match = configLib.findVaultByName(cfg, String(filter));
  if (!match) {
    throw new Error(`vault "${filter}" is not configured (see config/sync.config.local.example.json)`);
  }
  return [match];
}

async function processVault(vault, ctx) {
  const folder = stateKeyForVault(vault);
  const label = `[${folder}]`;
  const log = ctx.logger;
  const startedAtMs = toMs(ctx.now()) ?? Date.now();
  const result = {
    folder,
    path: vault.path,
    status: 'ok',
    linted: [],
    changed: [],
    lintErrors: [],
    sync: null,
    since: null,
    timestamp: null,
    dryRun: Boolean(ctx.dryRun),
  };

  const lock = acquireLock(vault, { stateDir: ctx.stateDir, now: ctx.now, isProcessAlive: ctx.isProcessAlive });
  if (!lock.acquired) {
    result.status = 'skipped-locked';
    result.skipped = true;
    result.reason = 'locked';
    result.holderPid = lock.holderPid;
    log.log(`lint-then-sync: ${label} skipped: lock held${lock.holderPid ? ` by pid ${lock.holderPid}` : ''} (${lock.lockPath})`);
    return result;
  }

  try {
    let vaultIsDir = false;
    try { vaultIsDir = fs.statSync(vault.path).isDirectory(); } catch { vaultIsDir = false; }
    if (!vaultIsDir) {
      result.status = 'sync-failed';
      result.error = `vault directory missing: ${vault.path}`;
      log.error(`lint-then-sync: ${label} vault directory missing: ${vault.path}`);
      return result;
    }

    const since = Object.prototype.hasOwnProperty.call(ctx.stateMap, folder)
      ? toMs(ctx.stateMap[folder])
      : null;
    result.since = since;
    const files = selectChangedNotes(vault.path, since);
    result.linted = files.map((f) => toVaultRel(vault.path, f));

    if (files.length === 0) {
      log.log(`lint-then-sync: ${label} no changed notes since ${since === null ? '(never synced)' : new Date(since).toISOString()}`);
    } else {
      log.log(`lint-then-sync: ${label} linting ${files.length} changed note(s)${since === null ? ' (whole vault, first run)' : ` since ${new Date(since).toISOString()}`}${ctx.dryRun ? ' (dry-run check)' : ''}`);
      let lintResult;
      try {
        const raw = await ctx.lint({
          vault,
          vaultPath: vault.path,
          files,
          dryRun: Boolean(ctx.dryRun),
          env: ctx.env,
          nodePath: ctx.nodePath,
          lintScript: ctx.lintScript,
          spawnSync: ctx.spawnSync,
          lintTimeout: ctx.lintTimeout,
          lintBatchSize: ctx.lintBatchSize,
        });
        lintResult = normalizeLintResult(raw, vault.path);
      } catch (err) {
        lintResult = {
          status: 2,
          out: '',
          errors: [{ path: null, message: cliLib.errorText(err) }],
          changed: [],
        };
      }
      result.lintStatus = lintResult.status;
      result.changed = lintResult.changed || [];
      result.lintErrors = lintResult.errors || [];
      const lintOut = redactSyncOutput(lintResult.out, ctx);
      if (lintOut) {
        for (const line of lintOut.split(/\r?\n/)) {
          if (line.trim()) log.log(`lint-then-sync: ${label} ${line}`);
        }
      }
      // An unlintable note is logged with its vault-relative path and never
      // holds back the sync below.
      for (const err of result.lintErrors) {
        const where = err.path || '(vault linter)';
        log.error(`lint-then-sync: ${label} could not lint ${where}: ${redactSyncOutput(err.message, ctx)}`);
      }
    }

    // Framework report (v1 is warn-only): findings and config errors are
    // logged; the sync below always runs.
    if (files.length > 0) {
      let fw = null;
      try {
        fw = await ctx.framework({ vault, vaultPath: vault.path, files });
      } catch (err) {
        log.warn(`lint-then-sync: ${label} framework check skipped: ${redactSyncOutput(cliLib.errorText(err), ctx)}`);
      }
      if (fw) {
        result.framework = frameworkCheck.summarize(fw);
        const lines = frameworkCheck.formatResult(fw).split('\n');
        const summaryLine = lines.pop();
        for (const line of lines) log.warn(`lint-then-sync: ${label} ${line}`);
        log.log(`lint-then-sync: ${label} ${summaryLine}`);
      }
    }

    if (ctx.dryRun) {
      result.status = 'dry-run';
      log.log(`lint-then-sync: ${label} dry-run: lint check only, no sync, state unchanged`);
      return result;
    }

    log.log(`lint-then-sync: ${label} syncing (ob sync --path ${vault.path})`);
    let sync;
    try {
      sync = await runObSync(vault, ctx);
    } catch (err) {
      sync = {
        status: -1,
        ok: false,
        out: redactSyncOutput(cliLib.errorText(err), ctx),
        command: ['ob', 'sync', '--path', vault.path],
      };
    }
    result.sync = sync;
    if (sync.out) {
      for (const line of sync.out.split(/\r?\n/)) {
        if (line.trim()) log.log(`lint-then-sync: ${label} ${line}`);
      }
    }
    if (sync.status !== 0) {
      result.status = 'sync-failed';
      result.ok = false;
      log.error(`lint-then-sync: ${label} sync failed (exit ${sync.status})`);
      return result;
    }

    // Record the run start, not completion: notes modified while lint/sync
    // ran have mtime after this timestamp and are re-linted next run instead
    // of being silently marked done.
    ctx.stateMap[folder] = startedAtMs;
    result.timestamp = startedAtMs;
    try {
      saveState(ctx.stateFile, ctx.stateMap);
    } catch (err) {
      log.warn(`lint-then-sync: ${label} sync succeeded but state was not saved: ${cliLib.errorText(err)}`);
    }
    log.log(`lint-then-sync: ${label} sync ok; recorded ${new Date(startedAtMs).toISOString()}`);
    result.status = 'ok';
    result.ok = true;
    return result;
  } finally {
    try { lock.release(); } catch { /* best effort */ }
  }
}

async function runLintThenSync(opts = {}) {
  const cfg = opts.cfg || configLib.loadConfig({});
  const vaults = Array.isArray(opts.vaults)
    ? opts.vaults.map((v) => ({ sync: {}, ...v }))
    : resolveVaults(cfg, opts.vault);

  const stateDir = opts.stateDir || common.BASE;
  const stateFile = opts.stateFile || path.join(stateDir, DEFAULT_STATE_FILENAME);
  const stateMap = normalizeStateMap(loadState(stateFile));
  if (opts.state && typeof opts.state === 'object') {
    Object.assign(stateMap, normalizeStateMap(opts.state));
  }
  const ctx = {
    cfg,
    stateDir,
    stateFile,
    stateMap,
    logger: cliLib.createLogger(opts),
    now: typeof opts.now === 'function' ? opts.now : () => Date.now(),
    lint: opts.lint || defaultLintVault,
    framework: opts.framework || defaultFrameworkVault,
    dryRun: Boolean(opts.dryRun),
    run: opts.run,
    syncTimeout: opts.syncTimeout,
    env: opts.env,
    secretsToRedact: opts.secretsToRedact,
    nodePath: opts.nodePath,
    lintScript: opts.lintScript,
    spawnSync: opts.spawnSync,
    lintTimeout: opts.lintTimeout,
    lintBatchSize: opts.lintBatchSize,
    isProcessAlive: opts.isProcessAlive,
  };

  const results = [];
  for (const vault of vaults) {
    results.push(await processVault(vault, ctx));
  }
  const exitCode = results.some((r) => r.status === 'sync-failed') ? 1 : 0;
  return {
    ok: exitCode === 0,
    exitCode,
    results,
    stateFile,
    stateDir,
  };
}

async function main(argv = process.argv.slice(2), opts = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    cliLib.createLogger(opts).error(`lint-then-sync: ${cliLib.errorText(err)}\n${usage()}`);
    return 2;
  }
  if (parsed.help) {
    cliLib.createLogger(opts).log(usage());
    return 0;
  }
  try {
    const res = await runLintThenSync({
      ...opts,
      vault: parsed.vault || opts.vault,
      dryRun: parsed.dryRun || Boolean(opts.dryRun),
    });
    return res.exitCode;
  } catch (err) {
    cliLib.createLogger(opts).error(redactSyncOutput(`lint-then-sync: ${cliLib.errorText(err)}`, opts));
    return 2;
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    console.error(cliLib.errorText(err));
    process.exitCode = 2;
  });
}

module.exports = {
  parseArgs,
  selectChangedNotes,
  loadState,
  lockPathForVault,
  acquireLock,
  runLintThenSync,
  main,
};
