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

const fsLib = require('./fs.cjs');
const { UsageError } = require('./cli.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CONFIG_DIR = path.join(REPO_ROOT, 'config');
const LOCAL_CONFIG_FILE = path.join(CONFIG_DIR, 'sync.config.local.json');
const CANONICAL_RULES_DATA = path.join(REPO_ROOT, 'rules', 'obsidian-linter', 'data.json');
const SECRETS_TEMPLATE_FILE = path.join(CONFIG_DIR, 'secrets.env.tpl');
const OP_INSTALL_URL = 'https://developer.1password.com/docs/cli/get-started/';
const LINTER_PLUGIN_ID = 'obsidian-linter';
// Default Obsidian root when the config names none (single source; the
// tracked config/sync.config.json is pinned to it by test).
const DEFAULT_ROOT = '~/Obsidian';
// Per-machine sync state directory name (single source: obsidian-sync's
// BASE is built from this constant).
const WATCHDOG_STATE_DIR = 'obsidian-sync-watchdog';

// Entry-point script paths inside this repo, single-sourced for the hooks
// writers, the agent hook, setup and the systemd renderer (Bootstrap
// scripts predate mise/Node and cannot import this module; their copy of
// OP_INSTALL_URL stays a literal by necessity).
const AGENT_HOOK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'hooks', 'agent-hook.cjs');
const OBSIDIAN_LINT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'obsidian-linter', 'obsidian-lint.cjs');
const LINTER_HEADLESS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'obsidian-linter', 'lint.cjs');
const LINT_THEN_SYNC_SCRIPT = path.join(REPO_ROOT, 'scripts', 'headless', 'lint-then-sync.cjs');

const NO_VAULTS_MESSAGE =
  'No vaults configured. Copy config/sync.config.local.example.json to ' +
  'config/sync.config.local.json and list your vaults there (folder and remoteVault).';

// The one home-directory option key is `homedir` (a string, or a function
// returning one). No aliases.
function homeDirOf(opts = {}) {
  const h = opts.homedir !== undefined ? opts.homedir : os.homedir();
  return typeof h === 'function' ? h() : h;
}

// The one blank-env trimmer: the trimmed value of env[name], or null when
// unset, non-string, or blank after trimming.
function trimmedEnvValue(env, name) {
  const v = env ? env[name] : undefined;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

// Per-machine base directory for one kind, the single implementation of the
// XDG_*/LOCALAPPDATA + home-fallback selection every caller used to spell
// separately. opts: { env, platform, homedir } (all injectable; defaults are
// the real process values). Joins use the path module for opts.platform, so
// injected platforms produce that platform's paths on any host. Kinds:
//   config   $XDG_CONFIG_HOME or ~/.config (every platform; systemd user dir)
//   roaming  Windows $APPDATA or ~/AppData/Roaming, else as config (app config)
//   state    Windows $LOCALAPPDATA or ~/AppData/Local, else
//            $XDG_STATE_HOME or ~/.local/state (watchdog state)
//   data     $XDG_DATA_HOME (every platform), else Windows $LOCALAPPDATA or
//            ~/AppData/Local, else ~/.local/share (mise data dir)
//   cache    Windows $LOCALAPPDATA or ~/AppData/Local, else
//            $XDG_CACHE_HOME or ~/.cache (linter deps)
function machineBaseDir(kind, opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const home = homeDirOf(opts);
  const isWin = platform === 'win32';
  const localAppData = () => trimmedEnvValue(env, 'LOCALAPPDATA') || p.join(home, 'AppData', 'Local');
  const configBase = () => trimmedEnvValue(env, 'XDG_CONFIG_HOME') || p.join(home, '.config');
  switch (kind) {
    case 'config':
      return configBase();
    case 'roaming':
      return isWin
        ? trimmedEnvValue(env, 'APPDATA') || p.join(home, 'AppData', 'Roaming')
        : configBase();
    case 'state':
      return isWin
        ? localAppData()
        : trimmedEnvValue(env, 'XDG_STATE_HOME') || p.join(home, '.local', 'state');
    case 'data': {
      const xdg = trimmedEnvValue(env, 'XDG_DATA_HOME');
      if (xdg) return xdg;
      return isWin ? localAppData() : p.join(home, '.local', 'share');
    }
    case 'cache':
      return isWin
        ? localAppData()
        : trimmedEnvValue(env, 'XDG_CACHE_HOME') || p.join(home, '.cache');
    default:
      throw new Error(`unknown machine base dir kind: ${kind}`);
  }
}

// Obsidian app config directory (the folder holding obsidian.json) per
// platform: Windows %APPDATA%/obsidian, macOS ~/Library/Application
// Support/obsidian, Linux $XDG_CONFIG_HOME/obsidian or ~/.config/obsidian.
// opts: { env, platform, homedir }.
function appConfigDir(opts = {}) {
  const platform = opts.platform || process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'darwin') {
    return p.join(homeDirOf(opts), 'Library', 'Application Support', 'obsidian');
  }
  return p.join(machineBaseDir('roaming', opts), 'obsidian');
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
  const expanded = expandHome(root == null || root === '' ? DEFAULT_ROOT : root, opts);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(repoRoot, expanded);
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

// The one vault-path resolver: an explicit v.path (~ expanded; absolute
// as-is, relative against cfg.rootPath or opts.cwd), else cfg.rootPath +
// v.folder for hand-built configs, else null.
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

// Build the loaded-config object from a merged config: the one defaults
// constructor shared by loadConfig and loadConfigSafe's stub. opts carries
// repoRoot/configFile/localConfigFile/hostname/homedir plus the internal
// localConfigPresent flag the caller computed.
function buildLoadedConfig(merged, opts = {}) {
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const configFile = opts.configFile || path.join(repoRoot, 'config', 'sync.config.json');
  const localConfigFile = opts.localConfigFile || path.join(repoRoot, 'config', 'sync.config.local.json');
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
      path: vaultPathOf(v, { rootPath }, opts) || path.resolve(rootPath, v.folder || ''),
      sync: { ...defaults, ...(v.sync || {}) },
    }));

  return {
    ...merged,
    root: merged.root || DEFAULT_ROOT,
    rootPath,
    deviceName,
    defaults,
    vaults,
    repoRoot,
    configFile,
    localConfigFile,
    localConfigPresent: Boolean(opts.localConfigPresent),
  };
}

// Load tracked + local config from disk (paths only: opts.configFile /
// opts.localConfigFile, defaulting under opts.repoRoot). A missing tracked
// file or a malformed either file throws (via lib/fs readJson); a missing
// local file simply means no local overrides.
function loadConfig(opts = {}) {
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const configFile = opts.configFile || path.join(repoRoot, 'config', 'sync.config.json');
  const localConfigFile = opts.localConfigFile || path.join(repoRoot, 'config', 'sync.config.local.json');

  const tracked = fsLib.readJson(configFile, { label: `tracked config ${configFile}` });

  let local = null;
  let localConfigPresent = false;
  if (fs.existsSync(localConfigFile)) {
    localConfigPresent = true;
    local = fsLib.readJson(localConfigFile, { label: `local config ${localConfigFile}` });
  }

  return buildLoadedConfig(mergeConfig(tracked, local), {
    ...opts, repoRoot, configFile, localConfigFile, localConfigPresent,
  });
}

// Never-throw loadConfig for the linters (whose adhoc --vault /
// OBSIDIAN_VAULT operation must survive a broken synced config): any
// failure (unreadable tracked config, malformed local config) yields the
// defaults stub from the same buildLoadedConfig constructor loadConfig
// uses (an empty merge with role 'auto'), with {hostname} substituted.
function loadConfigSafe(opts = {}) {
  try {
    return loadConfig(opts);
  } catch {
    return buildLoadedConfig({ role: 'auto' }, { ...opts, localConfigPresent: false });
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

// Scratch vaults listed in OBSIDIAN_LINT_EXTRA_VAULTS (path-delimiter
// separated, trimmed, ~ expanded): the one extra-vault env split.
function extraVaultPaths(opts = {}) {
  const env = opts.env || process.env;
  const extra = typeof env.OBSIDIAN_LINT_EXTRA_VAULTS === 'string' ? env.OBSIDIAN_LINT_EXTRA_VAULTS : '';
  const out = [];
  for (const entry of extra.split(path.delimiter)) {
    if (entry.trim()) out.push(expandHome(entry.trim(), opts));
  }
  return out;
}

// The one vault-path dedupe: resolved absolute paths, first occurrence wins
// (comparison via pathKey), falsy entries skipped.
function dedupeVaultPaths(paths) {
  const out = [];
  const seen = new Set();
  for (const p of paths || []) {
    if (!p) continue;
    const resolved = path.resolve(String(p));
    const key = pathKey(resolved);
    if (!seen.has(key)) { seen.add(key); out.push(resolved); }
  }
  return out;
}

// Paths of every configured vault (via the one vaultPathOf resolver, so
// hand-built configs work too), plus the extra vaults, deduplicated.
function vaultPaths(cfg, opts = {}) {
  const configured = hasVaults(cfg) ? cfg.vaults.map((v) => vaultPathOf(v, cfg, opts)) : [];
  return dedupeVaultPaths([...configured, ...extraVaultPaths(opts)]);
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
    return dedupeVaultPaths([...paths, expandHome(scratch, opts)]);
  }
  return paths;
}

// Resolve machine role: 'desktop' (Obsidian app + CLI) vs 'headless'
// (Linux/WSL server, no GUI). Precedence: explicit opts.role ->
// OBSIDIAN_MACHINE_ROLE env -> cfg.role -> platform/GUI auto-detect. (The
// legacy per-machine watchdog local.json lookup is gone; nothing writes
// that file.) An explicit role that is present but invalid, and a non-blank
// OBSIDIAN_MACHINE_ROLE that is invalid, throw UsageError instead of
// silently falling through; a null/undefined explicit role and a blank env
// value mean "not set". cfg.role 'auto' (or anything else unrecognised)
// falls through to auto-detect.
function resolveMachineRole(cfg = {}, opts = {}) {
  const valid = (r) => r === 'desktop' || r === 'headless';
  if (opts.role !== undefined && opts.role !== null) {
    const role = typeof opts.role === 'string' ? opts.role.trim() : opts.role;
    if (!valid(role)) {
      throw new UsageError(`invalid role ${JSON.stringify(opts.role)}: expected "desktop" or "headless"`);
    }
    return role;
  }
  const env = opts.env || process.env;
  const envRole = trimmedEnvValue(env, 'OBSIDIAN_MACHINE_ROLE');
  if (envRole !== null) {
    if (!valid(envRole)) {
      throw new UsageError(`invalid OBSIDIAN_MACHINE_ROLE ${JSON.stringify(envRole)}: expected "desktop" or "headless"`);
    }
    return envRole;
  }
  if (cfg && valid(cfg.role)) return cfg.role;
  const platform = opts.platform || process.platform;
  if (platform === 'win32' || platform === 'darwin') return 'desktop';
  return (env.DISPLAY || env.WAYLAND_DISPLAY) ? 'desktop' : 'headless';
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
  const candidates = vaultPaths(cfg, { ...opts, env });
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
  DEFAULT_ROOT,
  WATCHDOG_STATE_DIR,
  AGENT_HOOK_SCRIPT,
  OBSIDIAN_LINT_SCRIPT,
  LINTER_HEADLESS_SCRIPT,
  LINT_THEN_SYNC_SCRIPT,
  NO_VAULTS_MESSAGE,
  homeDirOf,
  trimmedEnvValue,
  machineBaseDir,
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
