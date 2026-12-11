'use strict';
// Shared config loader for this standalone repo (not inside any Obsidian vault).
//
// Tracked defaults live in config/sync.config.json. Personal overrides live in
// config/sync.config.local.json (gitignored): top-level keys there replace the
// tracked values, except `defaults`, which merges shallowly. A missing local
// file simply means no vaults are configured yet.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CONFIG_DIR = path.join(REPO_ROOT, 'config');
const LOCAL_CONFIG_FILE = path.join(CONFIG_DIR, 'sync.config.local.json');
const CANONICAL_RULES_DATA = path.join(REPO_ROOT, 'rules', 'obsidian-linter', 'data.json');
const SECRETS_TEMPLATE_FILE = path.join(CONFIG_DIR, 'secrets.env.tpl');
const OP_INSTALL_URL = 'https://developer.1password.com/docs/cli/get-started/';
const LINTER_PLUGIN_ID = 'obsidian-linter';

// Entry-point script paths inside this repo, single-sourced for the hooks
// writers, the agent hook, setup and the systemd renderer (Bootstrap
// scripts predate mise/Node and cannot import this module; their copy of
// OP_INSTALL_URL stays a literal by necessity).
const AGENT_HOOK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'hooks', 'agent-hook.cjs');
const OBSIDIAN_LINT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'obsidian-linter', 'obsidian-lint.cjs');
const LINTER_HEADLESS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'obsidian-linter', 'lint.cjs');
const LINT_THEN_SYNC_SCRIPT = path.join(REPO_ROOT, 'scripts', 'headless', 'lint-then-sync.cjs');
const SCRIPT_PATHS = Object.freeze({
  agentHook: AGENT_HOOK_SCRIPT,
  obsidianLint: OBSIDIAN_LINT_SCRIPT,
  linterHeadless: LINTER_HEADLESS_SCRIPT,
  lintThenSync: LINT_THEN_SYNC_SCRIPT,
});

const NO_VAULTS_MESSAGE =
  'No vaults configured. Copy config/sync.config.local.example.json to ' +
  'config/sync.config.local.json and list your vaults there (folder and remoteVault).';

// The one home-directory option key is `homedir` (a string, or a function
// returning one). No aliases.
function homeDirOf(opts = {}) {
  const h = opts.homedir !== undefined ? opts.homedir : os.homedir();
  return typeof h === 'function' ? h() : h;
}

// Obsidian app config directory (the folder holding obsidian.json) per
// platform: Windows %APPDATA%/obsidian, macOS ~/Library/Application
// Support/obsidian, Linux $XDG_CONFIG_HOME/obsidian or ~/.config/obsidian.
// Env values that are blank after trimming fall back to the defaults.
// opts: { env, platform, homedir }.
function appConfigDir(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const home = homeDirOf(opts);
  const nonEmpty = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  if (platform === 'win32') {
    return p.join(nonEmpty(env.APPDATA) || p.join(home, 'AppData', 'Roaming'), 'obsidian');
  }
  if (platform === 'darwin') {
    return p.join(home, 'Library', 'Application Support', 'obsidian');
  }
  return p.join(nonEmpty(env.XDG_CONFIG_HOME) || p.join(home, '.config'), 'obsidian');
}

// Expand a leading `~` (alone or followed by a path separator) with the home
// directory. Other paths are returned unchanged.
function expandHome(p, opts = {}) {
  const s = String(p);
  if (s === '~') return homeDirOf(opts);
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(homeDirOf(opts), s.slice(2));
  }
  return s;
}

// Path with OS separators replaced by '/': vault-relative display/compare
// strings (the split(path.sep).join('/') idiom, CORE-7). Literal backslashes
// in POSIX filenames are not converted (pii-guard keeps its own wrapper).
function toPosixPath(p) {
  return String(p).split(path.sep).join('/');
}

// Resolve the Obsidian root: a leading `~` expands against the home directory,
// absolute paths are used as-is, and relative paths resolve against the repo root.
function resolveRootPath(root, opts = {}) {
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const expanded = expandHome(root == null || root === '' ? '~/Obsidian' : root, opts);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(repoRoot, expanded);
}

function readJsonFile(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// Merge a local override object over the tracked config: top-level keys
// replace, `defaults` merges shallowly. Secrets are never part of the
// config any more, so any legacy `secrets` block is dropped.
function mergeConfig(tracked = {}, local = null) {
  const base = { ...(tracked || {}) };
  const over = local ? { ...local } : {};
  const merged = { ...base, ...over };
  merged.defaults = { ...(base.defaults || {}), ...(over.defaults || {}) };
  delete merged.secrets;
  if (Array.isArray(merged.vaults)) {
    merged.vaults = merged.vaults.map((v) => {
      if (!v || typeof v !== 'object') return v;
      const copy = { ...v };
      delete copy.e2eePassword;
      return copy;
    });
  }
  return merged;
}

function resolveVaultPath(v, rootPath, opts = {}) {
  if (v && typeof v.path === 'string' && v.path) {
    const expanded = expandHome(v.path, opts);
    return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(rootPath, expanded);
  }
  return path.resolve(rootPath, (v && v.folder) || '');
}

function loadConfig(opts = {}) {
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const configFile = opts.configFile || path.join(repoRoot, 'config', 'sync.config.json');
  const localConfigFile = opts.localConfigFile || path.join(repoRoot, 'config', 'sync.config.local.json');

  let tracked;
  if (opts.tracked && typeof opts.tracked === 'object') {
    tracked = opts.tracked;
  } else {
    try {
      tracked = readJsonFile(configFile);
    } catch (err) {
      throw new Error(`Cannot read tracked config ${configFile}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  let local = null;
  let localConfigPresent = false;
  if (opts.local !== undefined) {
    local = opts.local;
    localConfigPresent = local !== null && local !== undefined;
  } else if (fs.existsSync(localConfigFile)) {
    localConfigPresent = true;
    try {
      local = readJsonFile(localConfigFile);
    } catch (err) {
      throw new Error(`Cannot read local config ${localConfigFile}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  const merged = mergeConfig(tracked, local);
  const rootPath = resolveRootPath(merged.root, { repoRoot, homedir: opts.homedir });
  const hostname = opts.hostname || os.hostname();
  const deviceName = String(merged.deviceName || '{hostname} (headless)').replace(/\{hostname\}/g, hostname);
  const defaults = merged.defaults || {};
  const vaults = (Array.isArray(merged.vaults) ? merged.vaults : [])
    .map((v) => (typeof v === 'string' ? { folder: v } : v))
    .filter((v) => v && typeof v === 'object' && (v.folder || v.path))
    .map((v) => ({
      ...v,
      folder: v.folder || (v.path ? path.basename(v.path) : ''),
      path: resolveVaultPath(v, rootPath, opts),
      sync: { ...defaults, ...(v.sync || {}) },
    }));

  return {
    ...merged,
    root: merged.root || '~/Obsidian',
    rootPath,
    deviceName,
    defaults,
    vaults,
    repoRoot,
    configFile,
    localConfigFile,
    localConfigPresent,
  };
}

// Never-throw loadConfig for the linters (whose adhoc --vault /
// OBSIDIAN_VAULT operation must survive a broken synced config): any
// failure (unreadable tracked config, malformed local config) yields the
// defaults stub built the same way loadConfig builds its defaults, with
// {hostname} substituted.
function loadConfigSafe(opts = {}) {
  try {
    return loadConfig(opts);
  } catch {
    const repoRoot = opts.repoRoot || REPO_ROOT;
    const hostname = opts.hostname || os.hostname();
    return {
      repoRoot,
      root: '~/Obsidian',
      rootPath: resolveRootPath('~/Obsidian', { repoRoot, homedir: opts.homedir }),
      role: 'auto',
      deviceName: `${hostname} (headless)`,
      defaults: {},
      vaults: [],
      configFile: opts.configFile || path.join(repoRoot, 'config', 'sync.config.json'),
      localConfigFile: opts.localConfigFile || path.join(repoRoot, 'config', 'sync.config.local.json'),
      localConfigPresent: false,
    };
  }
}

function hasVaults(cfg) {
  return Boolean(cfg && Array.isArray(cfg.vaults) && cfg.vaults.length > 0);
}

function requireVaults(cfg) {
  if (!hasVaults(cfg)) throw new Error(NO_VAULTS_MESSAGE);
  return cfg;
}

// Stable per-vault key (state files, lock names): folder first, then the
// remote vault name, then the path basename. '' when the vault has none.
function vaultKey(vault) {
  if (!vault || typeof vault !== 'object') return '';
  return vault.folder || vault.remoteVault
    || (vault.path ? path.basename(String(vault.path)) : '')
    || '';
}

// Comparison key for a path: resolved, and case-folded on Windows.
function pathKey(p) {
  const resolved = path.resolve(String(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInside(childPath, parentDir) {
  const rel = path.relative(pathKey(parentDir), pathKey(childPath));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

// The vault (from a list of vault paths) that contains targetPath, longest
// match first so nested vaults resolve to the innermost one; null if none.
function findVaultForPath(targetPath, vaults = []) {
  if (!targetPath) return null;
  const sorted = vaults.filter(Boolean).map((v) => path.resolve(String(v)))
    .sort((a, b) => b.length - a.length);
  return sorted.find((v) => isPathInside(targetPath, v)) || null;
}

// The configured vault matching name, in deterministic tiers (LINT-1):
// exact folder, exact remoteVault, exact absolute path, then the same
// three fields case-insensitively (folder, remoteVault, path basename).
// Null if none. Tier order makes collisions resolve the same everywhere.
function findVaultByName(cfg, name) {
  if (!name || !hasVaults(cfg)) return null;
  const wanted = String(name);
  const wantedLower = wanted.toLowerCase();
  const isAbsoluteWanted = path.isAbsolute(wanted);
  const tiers = [
    (v) => v.folder === wanted,
    (v) => v.remoteVault === wanted,
    (v) => isAbsoluteWanted && v.path && pathKey(v.path) === pathKey(wanted),
    (v) => v.folder && String(v.folder).toLowerCase() === wantedLower,
    (v) => v.remoteVault && String(v.remoteVault).toLowerCase() === wantedLower,
    (v) => v.path && path.basename(String(v.path)).toLowerCase() === wantedLower,
  ];
  for (const tier of tiers) {
    const hit = cfg.vaults.find(tier);
    if (hit) return hit;
  }
  return null;
}

// Paths of every configured vault, plus scratch vaults listed in
// OBSIDIAN_LINT_EXTRA_VAULTS (path-delimiter separated). Deduplicated.
function vaultPaths(cfg, opts = {}) {
  const env = opts.env || process.env;
  const out = [];
  const seen = new Set();
  const add = (p) => {
    const key = pathKey(p);
    if (!seen.has(key)) { seen.add(key); out.push(path.resolve(p)); }
  };
  if (hasVaults(cfg)) cfg.vaults.forEach((v) => add(v.path));
  const extra = typeof env.OBSIDIAN_LINT_EXTRA_VAULTS === 'string' ? env.OBSIDIAN_LINT_EXTRA_VAULTS : '';
  for (const entry of extra.split(path.delimiter)) {
    if (entry.trim()) add(expandHome(entry.trim(), opts));
  }
  return out;
}

// vaultPaths() for callers that must never throw (agent hooks, the linter):
// an unreadable config yields only the extra vaults.
function loadVaultPaths(opts = {}) {
  let cfg = null;
  try { cfg = loadConfig(opts); } catch { cfg = null; }
  return vaultPaths(cfg, opts);
}

// Hook vault paths (agent-hook fast path, hooks-6): loadVaultPaths plus
// OBSIDIAN_VAULT added as an EXTRA vault (~ expanded, deduplicated), and
// config-file overrides from OBSIDIAN_VAULT_TOOLS_CONFIG_FILE /
// OBSIDIAN_VAULT_TOOLS_LOCAL_CONFIG_FILE when opts do not supply them.
// This union semantic is specific to this function; see resolveVaultDir
// for the linter's override semantic. Never throws.
function loadHookVaultPaths(opts = {}) {
  const env = opts.env || process.env;
  const paths = loadVaultPaths({
    ...opts,
    env,
    configFile: opts.configFile || env.OBSIDIAN_VAULT_TOOLS_CONFIG_FILE || undefined,
    localConfigFile: opts.localConfigFile || env.OBSIDIAN_VAULT_TOOLS_LOCAL_CONFIG_FILE || undefined,
  });
  const scratch = typeof env.OBSIDIAN_VAULT === 'string' ? env.OBSIDIAN_VAULT.trim() : '';
  if (scratch) {
    const resolved = path.resolve(expandHome(scratch, opts));
    if (!paths.some((p) => pathKey(p) === pathKey(resolved))) paths.push(resolved);
  }
  return paths;
}

function defaultLocalRoleFile(opts = {}) {
  const env = opts.env || process.env;
  const home = homeDirOf(opts);
  const nonEmpty = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const base = process.platform === 'win32'
    ? nonEmpty(env.LOCALAPPDATA) || path.join(home, 'AppData', 'Local')
    : nonEmpty(env.XDG_STATE_HOME) || path.join(home, '.local', 'state');
  return path.join(base, 'obsidian-sync-watchdog', 'local.json');
}

// Resolve machine role: 'desktop' (Obsidian app + CLI) vs 'headless'
// (Linux/WSL server, no GUI). Precedence (canonical, from
// obsidian-sync/common.cjs): explicit opts.role -> OBSIDIAN_MACHINE_ROLE
// env -> per-machine local role file (opts.local object, or opts.localPath
// file, or the default obsidian-sync-watchdog/local.json; a missing or
// malformed file falls through) -> cfg.role -> platform/GUI auto-detect.
function resolveMachineRole(cfg = {}, opts = {}) {
  const valid = (r) => r === 'desktop' || r === 'headless';
  if (valid(opts.role)) return opts.role;
  const env = opts.env || process.env;
  if (valid(env.OBSIDIAN_MACHINE_ROLE)) return env.OBSIDIAN_MACHINE_ROLE;
  let local;
  if (opts.local !== undefined) {
    local = opts.local;
  } else {
    try {
      local = JSON.parse(fs.readFileSync(opts.localPath || defaultLocalRoleFile({ ...opts, env }), 'utf8'));
    } catch { local = {}; }
  }
  if (local && valid(local.role)) return local.role;
  if (cfg && valid(cfg.role)) return cfg.role;
  const platform = opts.platform || process.platform;
  if (platform === 'win32' || platform === 'darwin') return 'desktop';
  return (env.DISPLAY || env.WAYLAND_DISPLAY) ? 'desktop' : 'headless';
}

function vaultPathOf(v, cfg = {}, opts = {}) {
  if (!v || typeof v !== 'object') return null;
  if (v.path) {
    const expanded = expandHome(String(v.path), opts);
    const base = cfg.rootPath || opts.cwd || process.cwd();
    return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(base, expanded);
  }
  if (cfg.rootPath && v.folder) return path.resolve(path.resolve(String(cfg.rootPath)), String(v.folder));
  return null;
}

// Candidate vault dirs for containment lookups: configured vaults (path,
// or rootPath+folder for hand-built configs) plus
// OBSIDIAN_LINT_EXTRA_VAULTS, deduplicated.
function candidateVaultPaths(cfg, opts = {}, env = process.env) {
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (!p) return;
    const resolved = path.resolve(String(p));
    const key = pathKey(resolved);
    if (!seen.has(key)) { seen.add(key); out.push(resolved); }
  };
  if (hasVaults(cfg)) {
    for (const v of cfg.vaults) add(vaultPathOf(v, cfg, opts));
  }
  const extra = typeof env.OBSIDIAN_LINT_EXTRA_VAULTS === 'string' ? env.OBSIDIAN_LINT_EXTRA_VAULTS : '';
  for (const entry of extra.split(path.delimiter)) {
    if (entry.trim()) add(expandHome(entry.trim(), opts));
  }
  return out;
}

// Resolve the single vault directory a linter run targets. This is the
// superset variant from obsidian-lint.cjs (CORE-8), and its ONE
// OBSIDIAN_VAULT semantic is OVERRIDE: when no vaultArg is given, a
// non-empty OBSIDIAN_VAULT selects that one vault (adhoc path, ~
// expanded), ahead of any configured-vault lookup. It is never a union
// here; the hook fast path's union lives in loadHookVaultPaths above, and
// plain vaultPaths() ignores OBSIDIAN_VAULT entirely.
//
// Order: vaultArg (configured name via findVaultByName tiers, else adhoc
// path with ~ expanded, relative paths against opts.cwd) -> OBSIDIAN_VAULT
// override -> innermost configured vault containing opts.targetPath ->
// the one containing opts.cwd. Returns an absolute path or null.
function resolveVaultDir(vaultArg, cfg = null, opts = {}) {
  const env = opts.env || process.env;
  const cwd = path.resolve(opts.cwd || process.cwd());
  const resolveAdhoc = (p) => {
    const expanded = expandHome(String(p), opts);
    return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
  };
  if (vaultArg) {
    const byName = findVaultByName(cfg, vaultArg);
    if (byName) {
      const found = vaultPathOf(byName, cfg || {}, opts);
      if (found) return found;
    }
    return resolveAdhoc(vaultArg);
  }
  const envVault = typeof env.OBSIDIAN_VAULT === 'string' ? env.OBSIDIAN_VAULT.trim() : '';
  if (envVault) return resolveAdhoc(envVault);
  const candidates = candidateVaultPaths(cfg, opts, env);
  if (opts.targetPath) {
    const targetAbs = path.isAbsolute(String(opts.targetPath))
      ? path.resolve(String(opts.targetPath)) : path.resolve(cwd, String(opts.targetPath));
    const hit = findVaultForPath(targetAbs, candidates);
    if (hit) return hit;
  }
  return findVaultForPath(cwd, candidates);
}

module.exports = {
  REPO_ROOT,
  LOCAL_CONFIG_FILE,
  CANONICAL_RULES_DATA,
  SECRETS_TEMPLATE_FILE,
  OP_INSTALL_URL,
  LINTER_PLUGIN_ID,
  AGENT_HOOK_SCRIPT,
  OBSIDIAN_LINT_SCRIPT,
  LINTER_HEADLESS_SCRIPT,
  LINT_THEN_SYNC_SCRIPT,
  SCRIPT_PATHS,
  NO_VAULTS_MESSAGE,
  homeDirOf,
  appConfigDir,
  toPosixPath,
  expandHome,
  resolveRootPath,
  mergeConfig,
  loadConfig,
  loadConfigSafe,
  requireVaults,
  vaultKey,
  vaultPaths,
  loadVaultPaths,
  loadHookVaultPaths,
  pathKey,
  isPathInside,
  findVaultForPath,
  findVaultByName,
  resolveMachineRole,
  resolveVaultDir,
};
