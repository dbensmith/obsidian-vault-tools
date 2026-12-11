'use strict';
// Shared paths and helpers for Obsidian Sync: setup-machine.cjs and rules-sync.cjs.
// This tooling lives in its own repo (not inside any vault); see scripts/lib/config.cjs
// for the tracked + local config files under config/.
//
// The canonical implementations live in scripts/lib/ (config.cjs for config,
// role and paths; process.cjs for spawning; secrets.cjs for 1Password
// resolution). This module keeps only the sync-domain surface built on them:
// the per-machine state dir, the `ob` account/link checks, and `obLogin`.
const path = require('node:path');
const configLib = require('../lib/config.cjs');
const secretsLib = require('../lib/secrets.cjs');
const processLib = require('../lib/process.cjs');

const REPO_ROOT = configLib.REPO_ROOT;
const CONFIG_FILE = configLib.CONFIG_FILE;
const LOCAL_CONFIG_FILE = configLib.LOCAL_CONFIG_FILE;

// Per-machine state, outside every vault (never synced).
const BASE = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(configLib.homeDirOf({}), 'AppData', 'Local'), 'obsidian-sync-watchdog')
  : path.join(process.env.XDG_STATE_HOME || path.join(configLib.homeDirOf({}), '.local', 'state'), 'obsidian-sync-watchdog');
const LOCAL = path.join(BASE, 'local.json');

// Config with resolved paths: each vault gets `path` (absolute) and merged `sync` settings.
function loadConfig(opts = {}) {
  return configLib.loadConfig(opts);
}

// Resolve machine role: 'desktop' (Obsidian app + CLI) vs 'headless' (ob supervisor/watchdog).
// Precedence: explicit flag/opts -> OBSIDIAN_MACHINE_ROLE env -> local.json -> sync.config.json -> auto-detect.
function resolveMachineRole(cfg = {}, opts = {}) {
  return configLib.resolveMachineRole(cfg, opts);
}

// Run a command; never through a shell except for Windows .cmd shims (one pre-quoted line then).
function run(cmd, args, opts = {}) {
  const o = {
    cwd: opts.cwd || REPO_ROOT,
    env: opts.env || process.env,
    input: opts.input,
    timeout: opts.timeout || 120000,
  };
  if (process.platform === 'win32') {
    const line = [cmd, ...(args || []).map((s) => (/[\s"&|<>^()!]/.test(s) || s === '' ? `"${String(s).replace(/"/g, '\\"')}"` : s))].join(' ');
    return processLib.runSync(line, [], { ...o, shell: true });
  }
  return processLib.runSync(cmd, args, o);
}

// Account access: 'ok' (with the remote vault list in `out`), 'offline', or 'auth'.
const NETWORK = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|network|getaddrinfo|socket hang up/i;
function obAccountCheck() {
  const r = run('ob', ['sync-list-remote'], { timeout: 60000 });
  if (r.status === 0) return { result: 'ok', out: r.out };
  return { result: NETWORK.test(r.out) ? 'offline' : 'auth', out: r.out };
}

function obLinked(vault) {
  const r = run('ob', ['sync-status', '--path', vault.path]);
  return r.status === 0 && r.out.includes(vault.remoteVault);
}

// Sign in to Obsidian Headless. Secrets come from scripts/lib/secrets.cjs:
// OBSIDIAN_EMAIL, OBSIDIAN_PASSWORD and OBSIDIAN_MFA are resolved in ONE
// batch (one `op` process; plain environment values skip it entirely)
// immediately before the `ob login` call, and are never cached. If login
// fails with an MFA/code error, retry ONCE with a fresh batch — the code may
// have expired at the 30-second boundary while the first attempt ran.
const LOGIN_SECRET_NAMES = secretsLib.ACCOUNT_SECRET_NAMES;
const MFA_ERROR_RE = /mfa|one[- ]?time (password|code)|verification code|invalid code|code (has )?(expired|invalid)|totp|two[- ]factor/i;

function isMfaError(text) {
  return MFA_ERROR_RE.test(String(text == null ? '' : text));
}

function obLogin(cfg, deps = {}) {
  const secrets = secretsLib.adaptSecrets(deps);
  const runCmd = deps.run || run;
  const secretValues = [];
  let lastDetail = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    let batch;
    try {
      batch = secrets.resolveBatch(LOGIN_SECRET_NAMES) || {};
    } catch {
      return { ok: false, detail: 'could not resolve OBSIDIAN_EMAIL / OBSIDIAN_PASSWORD / OBSIDIAN_MFA from 1Password (locked, or `op` not signed in)' };
    }
    const email = batch.OBSIDIAN_EMAIL || null;
    const password = batch.OBSIDIAN_PASSWORD || null;
    const mfa = batch.OBSIDIAN_MFA || null;
    for (const v of [email, password, mfa]) {
      if (v && !secretValues.includes(v)) secretValues.push(v);
    }
    if (!email || !password) {
      return { ok: false, detail: 'OBSIDIAN_EMAIL / OBSIDIAN_PASSWORD not set (see config/secrets.env.tpl.example)' };
    }
    const args = ['login', '--email', email, '--password', password];
    if (mfa) args.push('--mfa', mfa);
    let r;
    try {
      r = runCmd('ob', args, { timeout: 60000 }) || {};
    } catch (err) {
      lastDetail = secretsLib.redactSecrets(err && err.message ? err.message : String(err), secretValues).slice(0, 300);
      if (attempt === 0 && mfa && isMfaError(lastDetail)) continue;
      return { ok: false, detail: lastDetail };
    }
    if (r.status === 0) return { ok: true, detail: 'signed in' };
    const out = `${r.out || ''}${r.stdout || ''}${r.stderr || ''}`;
    lastDetail = secretsLib.redactSecrets(out, secretValues).slice(0, 300);
    if (attempt === 0 && mfa && isMfaError(out)) continue;
    return { ok: false, detail: lastDetail };
  }
  return { ok: false, detail: lastDetail };
}

module.exports = {
  REPO_ROOT,
  BASE,
  LOCAL,
  CONFIG_FILE,
  LOCAL_CONFIG_FILE,
  loadConfig,
  resolveMachineRole,
  run,
  LOGIN_SECRET_NAMES,
  isMfaError,
  obAccountCheck,
  obLinked,
  obLogin,
};
