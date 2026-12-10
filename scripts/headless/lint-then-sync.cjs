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
//   3. runs one-shot `ob sync --path <vault>` (never --continuous),
//   4. on success records the run's timestamp in the state file.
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
// (`now`), the `ob` runner (`run`), the linter (`lint`), logging, and the
// process-liveness probe for locks. Tests must use temp dirs and fakes.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const common = require('../obsidian-sync/common.cjs');
const secretsLib = require('../lib/secrets.cjs');

const REPO_ROOT = common.REPO_ROOT;
const DEFAULT_STATE_FILENAME = 'lint-then-sync-state.json';
const DEFAULT_LINT_SCRIPT = path.join(__dirname, '..', 'obsidian-linter', 'lint.cjs');
const DEFAULT_SYNC_TIMEOUT_MS = 1800000;
const DEFAULT_LINT_TIMEOUT_MS = 600000;
const DEFAULT_LINT_BATCH_SIZE = 100;

function toMs(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'object') {
    return toMs(value.timestamp ?? value.lastRun ?? value.lastSuccessfulRun ?? value.time ?? value.at ?? value.value);
  }
  const s = String(value).trim();
  if (!s) return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function parseArgs(argv = []) {
  const out = { vault: null, dryRun: false, help: false };
  const args = [...argv];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--dry-run') {
      out.dryRun = true;
    } else if (a === '--vault') {
      if (!args[i + 1]) throw new Error('--vault requires a vault folder');
      out.vault = String(args[++i]);
    } else if (a.startsWith('--vault=')) {
      out.vault = a.slice('--vault='.length);
      if (!out.vault) throw new Error('--vault requires a vault folder');
    } else if (a === '--help' || a === '-h') {
      out.help = true;
    } else if (a.startsWith('-')) {
      throw new Error(`unknown option: ${a}`);
    } else {
      throw new Error(`unexpected argument: ${a}`);
    }
  }
  return out;
}
const parseCliArgs = parseArgs;

function usage() {
  return [
    'Usage: node lint-then-sync.cjs [--vault <folder>] [--dry-run]',
    '',
    'Lint notes changed since the last successful run with the headless',
    'Obsidian Linter, then run a one-shot `ob sync --path <vault>` per vault.',
    '--dry-run lints in check mode only (no sync, no state update).',
  ].join('\n');
}

function makeLogger(opts = {}) {
  const objectLogger = opts.logger && typeof opts.logger === 'object' ? opts.logger : {};
  const info = opts.log || opts.logger?.log || objectLogger.info || objectLogger.log || ((m) => console.log(m));
  const error = opts.logError || objectLogger.error || info;
  const warn = opts.logWarn || objectLogger.warn || objectLogger.warning || info;
  return {
    log: (m) => info(String(m)),
    error: (m) => error(String(m)),
    warn: (m) => warn(String(m)),
  };
}

function secretValuesToRedact(opts = {}) {
  const values = [];
  const add = (v) => { if (v !== null && v !== undefined && String(v) !== '') values.push(String(v)); };
  for (const list of [opts.secretsToRedact, opts.secretValues, opts.redactSecrets, opts.secrets]) {
    if (Array.isArray(list)) list.forEach(add);
  }
  const env = opts.env || process.env;
  for (const [key, value] of Object.entries(env || {})) {
    if (key === 'OBSIDIAN_PASSWORD' || key === 'OBSIDIAN_MFA' || key === 'OBSIDIAN_EMAIL'
      || key.startsWith('OBSIDIAN_E2EE_')) {
      add(value);
    }
  }
  return values;
}

function redactSyncOutput(text, opts = {}) {
  let out = secretsLib.redactSecrets(text == null ? '' : String(text), secretValuesToRedact(opts));
  out = out.replace(/op:\/\/[^\s"']+/g, '***');
  return out;
}

function normalizeRunResult(raw, fallbackText = '') {
  if (raw === null || raw === undefined) return { status: 0, out: fallbackText };
  if (typeof raw === 'number') return { status: raw, out: fallbackText };
  if (typeof raw === 'string') return { status: 0, out: raw };
  const status = raw.status ?? raw.exitCode ?? raw.code ?? (raw.error ? -1 : 0);
  let out = '';
  if (typeof raw.out === 'string' && raw.out !== '') out = raw.out;
  else out = `${raw.stdout || ''}${raw.stderr || ''}`.trim();
  if (!out && raw.error) out = raw.error.message ? String(raw.error.message) : String(raw.error);
  return { status, out: out || fallbackText, stdout: raw.stdout || '', stderr: raw.stderr || '', error: raw.error };
}

// ---------------------------------------------------------------------------
// Vault note selection
// ---------------------------------------------------------------------------
function isHiddenSegment(name) {
  return name.startsWith('.') || name === 'node_modules';
}

function collectVaultNotes(vaultDir) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (isHiddenSegment(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) out.push(abs);
    }
  };
  walk(path.resolve(vaultDir));
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

function selectChangedNotes(vaultDir, sinceMs) {
  const all = collectVaultNotes(vaultDir);
  const since = toMs(sinceMs);
  if (since === null) return all;
  return all.filter((abs) => {
    try { return fs.statSync(abs).mtimeMs > since; } catch { return false; }
  });
}
const changedNotesSince = selectChangedNotes;

function toVaultRel(vaultPath, absPath) {
  const rel = path.relative(path.resolve(vaultPath), path.resolve(absPath));
  return rel.split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// State file: { "vaults": { "<folder>": <timestamp ms> } }
// ---------------------------------------------------------------------------
function stateKeyForVault(vault) {
  if (!vault) return 'vault';
  return vault.folder || vault.remoteVault
    || (vault.path ? path.basename(String(vault.path)) : '')
    || 'vault';
}

function normalizeStateMap(parsed) {
  const map = {};
  const source = parsed && typeof parsed === 'object' ? parsed : {};
  const vaults = source.vaults && typeof source.vaults === 'object' ? source.vaults : source;
  if (vaults && typeof vaults === 'object') {
    for (const [key, value] of Object.entries(vaults)) {
      const ms = toMs(value);
      if (ms !== null) map[key] = ms;
    }
  }
  return map;
}

function loadState(stateFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return { vaults: normalizeStateMap(parsed) };
  } catch {
    return { vaults: {} };
  }
}

function saveState(stateFile, vaultsMap) {
  const map = normalizeStateMap({ vaults: vaultsMap });
  fs.mkdirSync(path.dirname(path.resolve(stateFile)), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ vaults: map }, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, stateFile);
  return map;
}

// ---------------------------------------------------------------------------
// Per-vault locks in the state dir (never inside a vault)
// ---------------------------------------------------------------------------
function lockPathForVault(vault, stateDir) {
  const folder = stateKeyForVault(vault);
  const safe = folder.replace(/[^A-Za-z0-9_.-]/g, '_') || 'vault';
  const hash = crypto.createHash('sha256')
    .update(`${vault && vault.path ? String(vault.path) : ''}\0${folder}`)
    .digest('hex')
    .slice(0, 8);
  return path.join(stateDir, `lint-then-sync-${safe}-${hash}.lock`);
}

function parseLockPid(content) {
  const first = String(content || '').trim().split(/\s+/)[0];
  const pid = Number.parseInt(first, 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function isProcessAlive(pid, opts = {}) {
  const probe = opts.isProcessAlive || opts.isAlive || opts.processAlive;
  if (typeof probe === 'function') {
    try { return Boolean(probe(pid)); } catch { return false; }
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
      return { acquired: true, held: true, lockPath, pid: process.pid, holderPid: process.pid, release, unlock: release };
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
      return { acquired: false, held: true, lockPath, pid: null, holderPid, release: noop, unlock: noop };
    }
    if (!holderPid && stat) {
      // A just-created lock with nothing written yet may belong to a process
      // that is about to write its pid; only reclaim it once it is stale.
      const ageMs = Date.now() - stat.mtimeMs;
      if (ageMs >= 0 && ageMs < 5000) {
        const noop = () => {};
        return { acquired: false, held: true, lockPath, pid: null, holderPid: null, release: noop, unlock: noop };
      }
    }
    // Stale lock: dead holder, garbage, or an old empty file. Reclaim it.
    try { fs.rmSync(lockPath, { force: true }); } catch { /* retry loop decides */ }
  }
  const noop = () => {};
  return { acquired: false, held: true, lockPath, pid: null, holderPid: null, release: noop, unlock: noop };
}
const tryAcquireLock = acquireLock;

// ---------------------------------------------------------------------------
// Headless linter (default: subprocess to lint.cjs, batched)
// ---------------------------------------------------------------------------
function parseLintOutput(text) {
  const changed = [];
  const errors = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const changedMatch = line.match(/^(?:changed|would change):\s*(.+)$/);
    if (changedMatch) {
      changed.push(changedMatch[1].trim());
      continue;
    }
    if (line.startsWith('obsidian-linter:')) {
      const rest = line.slice('obsidian-linter:'.length).trim();
      const m = rest.match(/^(.+?):\s+(.*)$/);
      if (m) errors.push({ path: m[1].trim(), message: m[2].trim() });
      else if (rest) errors.push({ path: null, message: rest });
    }
  }
  return { changed, errors };
}
const parseLintErrors = (text) => parseLintOutput(text).errors;

function normalizeLintError(raw, vaultPath) {
  if (raw && typeof raw === 'object') {
    let p = raw.path || raw.file || raw.relPath || null;
    if (p && vaultPath && path.isAbsolute(String(p))) p = toVaultRel(vaultPath, String(p));
    return {
      path: p ? String(p) : null,
      message: String(raw.message || raw.error || raw.details || 'could not be linted'),
    };
  }
  const s = String(raw || '').trim();
  const parsed = parseLintOutput(s.startsWith('obsidian-linter:') ? s : `obsidian-linter: ${s}`);
  if (parsed.errors.length) return normalizeLintError(parsed.errors[0], vaultPath);
  const m = s.match(/^(.+?):\s+(.*)$/);
  if (m && /\.md$/i.test(m[1].trim())) return { path: m[1].trim(), message: m[2].trim() };
  return { path: null, message: s || 'could not be linted' };
}

function normalizeLintResult(raw, vaultPath) {
  if (raw === null || raw === undefined) return { status: 0, out: '', errors: [], changed: [] };
  if (typeof raw === 'number') return { status: raw, out: '', errors: [], changed: [] };
  if (typeof raw === 'string') {
    return { status: 0, out: raw, errors: [], changed: parseLintOutput(raw).changed };
  }
  const status = raw.status ?? raw.exitCode ?? raw.code ?? (raw.error ? 2 : 0);
  const out = (typeof raw.out === 'string' && raw.out !== '')
    ? raw.out
    : `${raw.stdout || ''}${raw.stderr || ''}`.trim();
  const parsed = parseLintOutput(out);
  let errors = [];
  const rawErrors = raw.errors || raw.errorList || null;
  if (Array.isArray(rawErrors) && rawErrors.length) {
    errors = rawErrors.map((e) => normalizeLintError(e, vaultPath));
  } else if (parsed.errors.length) {
    errors = parsed.errors.map((e) => normalizeLintError(e, vaultPath));
  } else if (status === 2) {
    if (raw.error) {
      errors = [{ path: null, message: String(raw.error.message || raw.error) }];
    } else {
      const firstLine = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      errors = [{ path: null, message: firstLine || 'linter failed' }];
    }
  }
  return { status, out, errors, changed: parsed.changed };
}

async function defaultLintVault(request = {}) {
  const vault = request.vault || {};
  const vaultPath = request.vaultPath || vault.path;
  const files = request.files || request.absoluteFiles || [];
  const dryRun = Boolean(request.dryRun);
  const lintScript = request.lintScriptPath || request.lintScript || DEFAULT_LINT_SCRIPT;
  const spawnFn = request.spawnLint || request.spawnSync || spawnSync;
  const nodePath = request.nodePath || process.execPath;
  const batchSize = Math.max(1, Number(request.lintBatchSize) || DEFAULT_LINT_BATCH_SIZE);
  const timeout = request.lintTimeout ?? request.timeout ?? DEFAULT_LINT_TIMEOUT_MS;

  const allErrors = [];
  const allChanged = [];
  const outChunks = [];
  let sawCheckChanges = false;
  let sawFailure = false;

  for (let i = 0; i < files.length; i += batchSize) {
    const chunk = files.slice(i, i + batchSize);
    const args = [lintScript, '--vault', vaultPath, ...(dryRun ? ['--check'] : []), ...chunk];
    let raw;
    try {
      raw = spawnFn(nodePath, args, {
        encoding: 'utf8',
        timeout,
        windowsHide: true,
        env: request.env || process.env,
      });
    } catch (err) {
      sawFailure = true;
      allErrors.push({ path: null, message: err && err.message ? err.message : String(err) });
      continue;
    }
    const normalized = normalizeLintResult({
      status: raw && raw.error ? 2 : (raw ? raw.status : 2),
      stdout: raw && raw.stdout ? String(raw.stdout) : '',
      stderr: raw && raw.stderr ? String(raw.stderr) : '',
      error: raw && raw.error ? raw.error : null,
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
const lintVaultWithHeadlessLinter = defaultLintVault;

async function invokeLint(lintFn, context) {
  // Documented injected shape: lint({ vault, files, dryRun, ... }).
  // Also accept lint(vault, files, opts) for simple fakes.
  if (lintFn.length >= 2) return lintFn(context.vault, context.files, context);
  return lintFn(context);
}

// ---------------------------------------------------------------------------
// One-shot `ob sync` (never --continuous)
// ---------------------------------------------------------------------------
async function runObSync(vault, opts = {}) {
  const args = ['sync', '--path', vault.path];
  let raw;
  if (typeof opts.runObSync === 'function') {
    raw = await opts.runObSync(vault, opts);
  } else if (typeof opts.runSync === 'function') {
    raw = await opts.runSync('ob', args, { timeout: opts.syncTimeout ?? DEFAULT_SYNC_TIMEOUT_MS });
  } else {
    const runner = opts.run || common.run;
    raw = await runner('ob', args, { timeout: opts.syncTimeout ?? DEFAULT_SYNC_TIMEOUT_MS });
  }
  const normalized = normalizeRunResult(raw);
  return {
    status: normalized.status,
    ok: normalized.status === 0,
    out: redactSyncOutput(normalized.out, opts),
    command: ['ob', ...args],
  };
}

// ---------------------------------------------------------------------------
// Per-vault processing and the whole run
// ---------------------------------------------------------------------------
function resolveVaults(cfg, filter) {
  const all = (cfg && Array.isArray(cfg.vaults)) ? cfg.vaults : [];
  if (!filter) {
    if (!all.length) throw new Error(common.NO_VAULTS_MESSAGE);
    return all;
  }
  const wanted = String(filter);
  const wantedLower = wanted.toLowerCase();
  const isPathArg = path.isAbsolute(wanted);
  const match = all.find((v) => v.folder === wanted)
    || all.find((v) => v.remoteVault === wanted)
    || all.find((v) => v.path && path.resolve(v.path) === (isPathArg ? path.resolve(wanted) : null))
    || all.find((v) => String(v.folder || '').toLowerCase() === wantedLower)
    || all.find((v) => String(v.remoteVault || '').toLowerCase() === wantedLower)
    || all.find((v) => (v.path ? path.basename(String(v.path)).toLowerCase() === wantedLower : false));
  if (!match) {
    throw new Error(`vault "${wanted}" is not configured (see config/sync.config.local.example.json)`);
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

  const lock = acquireLock(vault, { stateDir: ctx.stateDir, now: ctx.now, ...ctx.lockOpts });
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
        const raw = await invokeLint(ctx.lint, {
          vault,
          vaultPath: vault.path,
          files,
          absoluteFiles: files,
          dryRun: Boolean(ctx.dryRun),
          env: ctx.env,
          nodePath: ctx.nodePath,
          lintScriptPath: ctx.lintScriptPath,
          spawnLint: ctx.spawnLint,
          lintTimeout: ctx.lintTimeout,
          lintBatchSize: ctx.lintBatchSize,
        });
        lintResult = normalizeLintResult(raw, vault.path);
      } catch (err) {
        lintResult = {
          status: 2,
          out: '',
          errors: [{ path: null, message: err && err.message ? err.message : String(err) }],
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
        out: redactSyncOutput(err && err.message ? err.message : String(err), ctx),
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
      log.warn(`lint-then-sync: ${label} sync succeeded but state was not saved: ${err && err.message ? err.message : String(err)}`);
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
  const cfg = opts.cfg || opts.config
    || (typeof opts.loadConfig === 'function' ? opts.loadConfig() : common.loadConfig(opts.configOpts || {}));
  const vaults = Array.isArray(opts.vaults)
    ? opts.vaults.map((v) => ({ sync: {}, ...v }))
    : resolveVaults(cfg, opts.vault || opts.vaultFolder || opts.filter);

  const stateDir = opts.stateDir || common.BASE;
  const stateFile = opts.stateFile || path.join(stateDir, DEFAULT_STATE_FILENAME);
  const stateMap = normalizeStateMap(loadState(stateFile));
  if (opts.state && typeof opts.state === 'object') {
    Object.assign(stateMap, normalizeStateMap(opts.state.vaults ? opts.state : { vaults: opts.state }));
  }
  const logger = makeLogger(opts);
  const ctx = {
    ...opts,
    cfg,
    stateDir,
    stateFile,
    stateMap,
    logger,
    now: typeof opts.now === 'function' ? opts.now : () => Date.now(),
    lint: opts.lint || defaultLintVault,
    dryRun: Boolean(opts.dryRun),
    lockOpts: opts.lockOpts || opts,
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
    vaults: results,
    stateFile,
    stateDir,
  };
}
const lintThenSync = runLintThenSync;

async function main(argv = process.argv.slice(2), opts = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    const logger = makeLogger(opts);
    logger.error(`lint-then-sync: ${err && err.message ? err.message : String(err)}\n${usage()}`);
    return 2;
  }
  if (parsed.help) {
    const logger = makeLogger(opts);
    logger.log(usage());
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
    const logger = makeLogger(opts);
    logger.error(redactSyncOutput(`lint-then-sync: ${err && err.message ? err.message : String(err)}`, opts));
    return 2;
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    console.error(err && err.message ? err.message : String(err));
    process.exitCode = 2;
  });
}

module.exports = {
  REPO_ROOT,
  DEFAULT_STATE_FILENAME,
  DEFAULT_LINT_SCRIPT,
  parseArgs,
  parseCliArgs,
  usage,
  toMs,
  collectVaultNotes,
  getVaultNotes: collectVaultNotes,
  selectChangedNotes,
  changedNotesSince,
  toVaultRel,
  stateKeyForVault,
  loadState,
  readState: loadState,
  saveState,
  writeState: saveState,
  normalizeStateMap,
  lockPathForVault,
  parseLockPid,
  isProcessAlive,
  acquireLock,
  tryAcquireLock,
  parseLintOutput,
  parseLintErrors,
  normalizeLintResult,
  defaultLintVault,
  lintVaultWithHeadlessLinter,
  runObSync,
  resolveVaults,
  processVault,
  runLintThenSync,
  lintThenSync,
  main,
  redactSyncOutput,
  secretValuesToRedact,
};
