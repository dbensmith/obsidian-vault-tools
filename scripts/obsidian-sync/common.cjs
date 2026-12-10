'use strict';
// Shared paths and helpers for Obsidian Sync: setup-machine.cjs and rules-sync.cjs.
// This tooling lives in its own repo (not inside any vault); see scripts/lib/config.cjs
// for the tracked + local config files under config/.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const configLib = require('../lib/config.cjs');
const secretsLib = require('../lib/secrets.cjs');

const REPO_ROOT = configLib.REPO_ROOT;
const CONFIG_FILE = configLib.CONFIG_FILE;
const LOCAL_CONFIG_FILE = configLib.LOCAL_CONFIG_FILE;

// Per-machine state, outside every vault (never synced).
const BASE = process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'obsidian-sync-watchdog')
  : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'obsidian-sync-watchdog');
const LOCAL = path.join(BASE, 'local.json');

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

// Config with resolved paths: each vault gets `path` (absolute) and merged `sync` settings.
function loadConfig(opts = {}) {
  return configLib.loadConfig(opts);
}

function makeSecrets(deps = {}) {
  if (deps.secrets && typeof deps.secrets.getSecret === 'function') return deps.secrets;
  if (typeof deps.getSecret === 'function') {
    return {
      getSecret: (name) => deps.getSecret(name),
      getSecretRef: typeof deps.getSecretRef === 'function' ? (name) => deps.getSecretRef(name) : undefined,
    };
  }
  return secretsLib.createSecrets({
    env: deps.env,
    templatePath: deps.templatePath,
    template: deps.template,
    templateText: deps.templateText,
    opRead: deps.opRead,
    run: deps.runOp,
  });
}

// Resolve machine role: 'desktop' (Obsidian app + CLI) vs 'headless' (ob supervisor/watchdog).
// Precedence: explicit flag/opts -> OBSIDIAN_MACHINE_ROLE env -> local.json -> sync.config.json -> auto-detect.
function resolveMachineRole(cfg = {}, opts = {}) {
  const valid = (r) => r === 'desktop' || r === 'headless';
  if (valid(opts.role)) return opts.role;
  const envRole = (opts.env || process.env).OBSIDIAN_MACHINE_ROLE;
  if (valid(envRole)) return envRole;
  const local = opts.local !== undefined ? opts.local : readJson(LOCAL, {});
  if (local && valid(local.role)) return local.role;
  if (cfg && valid(cfg.role)) return cfg.role;
  const platform = opts.platform || process.platform;
  if (platform === 'win32' || platform === 'darwin') return 'desktop';
  const env = opts.env || process.env;
  return (env.DISPLAY || env.WAYLAND_DISPLAY) ? 'desktop' : 'headless';
}

function resolveAbsoluteToolPaths() {
  const win = process.platform === 'win32';
  let mise = null;
  if (win) {
    const userMise = path.join(os.homedir(), '.local', 'bin', 'mise.exe');
    if (fs.existsSync(userMise)) mise = userMise;
    else {
      const r = run('where', ['mise.exe']);
      if (r.status === 0 && r.out) mise = r.out.split(/\r?\n/)[0].trim();
    }
  } else {
    const r = run('which', ['mise']);
    if (r.status === 0 && r.out) mise = r.out.split(/\r?\n/)[0].trim();
  }

  const obsApp = require('../obsidian-app.cjs');
  return {
    mise,
    node: process.execPath,
    obsidianCli: obsApp.findObsidianCli(),
    obsidianExe: obsApp.findObsidianExe(),
  };
}

// Run a command; never through a shell except for Windows .cmd shims (one pre-quoted line then).
function run(cmd, args, opts = {}) {
  const win = process.platform === 'win32';
  const o = { encoding: 'utf8', windowsHide: true, timeout: opts.timeout || 120000, cwd: opts.cwd || REPO_ROOT, input: opts.input, env: opts.env || process.env };
  const r = win
    ? spawnSync([cmd, ...args.map((s) => (/[\s"&|<>^()!]/.test(s) || s === '' ? `"${String(s).replace(/"/g, '\\"')}"` : s))].join(' '), { ...o, shell: true })
    : spawnSync(cmd, args, o);
  return { status: r.error ? -1 : r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim(), error: r.error };
}

// Resolve an op:// reference. Returns null when unset or 1Password is unavailable/locked.
function opRead(ref) {
  if (!ref) return null;
  return secretsLib.defaultOpRead(ref, { run: (cmd, args, o) => run(cmd, args, o) });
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

function redactSecrets(text, secrets) {
  return secretsLib.redactSecrets(text, secrets);
}

// Sign in to Obsidian Headless. Secrets come from scripts/lib/secrets.cjs:
// already-resolved environment values are used directly, op:// references are
// resolved with `op read` only when needed here. The MFA code is resolved
// immediately before the `ob login` call and is never cached.
function obLogin(cfg, deps = {}) {
  const secrets = makeSecrets(deps);
  const runCmd = deps.run || run;
  const email = secrets.getSecret('OBSIDIAN_EMAIL');
  const password = secrets.getSecret('OBSIDIAN_PASSWORD');
  if (!email || !password) {
    return { ok: false, detail: 'OBSIDIAN_EMAIL / OBSIDIAN_PASSWORD not set (see config/secrets.env.tpl.example)' };
  }
  const args = ['login', '--email', email, '--password', password];
  const mfa = secrets.getSecret('OBSIDIAN_MFA');
  if (mfa) args.push('--mfa', mfa);
  const secretValues = [email, password, mfa];
  try {
    const r = runCmd('ob', args, { timeout: 60000 });
    return {
      ok: r.status === 0,
      detail: r.status === 0 ? 'signed in' : redactSecrets(r.out, secretValues).slice(0, 300),
    };
  } catch (err) {
    return {
      ok: false,
      detail: redactSecrets(err && err.message ? err.message : String(err), secretValues).slice(0, 300),
    };
  }
}

const defaultSecrets = secretsLib.createSecrets();

module.exports = {
  REPO_ROOT,
  BASE,
  LOCAL,
  CONFIG_FILE,
  LOCAL_CONFIG_FILE,
  CANONICAL_RULES_DATA: configLib.CANONICAL_RULES_DATA,
  NO_VAULTS_MESSAGE: configLib.NO_VAULTS_MESSAGE,
  readJson,
  loadConfig,
  mergeConfig: configLib.mergeConfig,
  resolveRootPath: configLib.resolveRootPath,
  expandHome: configLib.expandHome,
  requireVaults: configLib.requireVaults,
  hasVaults: configLib.hasVaults,
  makeSecrets,
  createSecrets: secretsLib.createSecrets,
  getSecret: (name, opts) => defaultSecrets.getSecret(name, opts),
  getSecretRef: (name, opts) => defaultSecrets.getSecretRef(name, opts),
  e2eeSecretName: secretsLib.e2eeSecretName,
  resolveMachineRole,
  resolveAbsoluteToolPaths,
  run,
  opRead,
  obAccountCheck,
  obLinked,
  obLogin,
  redactSecrets,
};
