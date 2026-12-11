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
const CONFIG_FILE = path.join(CONFIG_DIR, 'sync.config.json');
const LOCAL_CONFIG_FILE = path.join(CONFIG_DIR, 'sync.config.local.json');
const LOCAL_CONFIG_EXAMPLE_FILE = path.join(CONFIG_DIR, 'sync.config.local.example.json');
const CANONICAL_RULES_DATA = path.join(REPO_ROOT, 'rules', 'obsidian-linter', 'data.json');

const NO_VAULTS_MESSAGE =
  'No vaults configured. Copy config/sync.config.local.example.json to ' +
  'config/sync.config.local.json and list your vaults there (folder and remoteVault).';

function homeDirOf(opts = {}) {
  const h = opts.homedir !== undefined ? opts.homedir : (opts.homeDir !== undefined ? opts.homeDir : os.homedir());
  return typeof h === 'function' ? h() : h;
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
const expandTilde = expandHome;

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
  const configFile = opts.configFile || opts.trackedConfigFile || path.join(repoRoot, 'config', 'sync.config.json');
  const localConfigFile = opts.localConfigFile || opts.localFile || path.join(repoRoot, 'config', 'sync.config.local.json');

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
  const rootPath = resolveRootPath(merged.root, { repoRoot, homedir: opts.homedir, homeDir: opts.homeDir });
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

function hasVaults(cfg) {
  return Boolean(cfg && Array.isArray(cfg.vaults) && cfg.vaults.length > 0);
}

function requireVaults(cfg) {
  if (!hasVaults(cfg)) throw new Error(NO_VAULTS_MESSAGE);
  return cfg;
}
const assertVaultsConfigured = requireVaults;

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

// The configured vault whose folder, remoteVault or path basename matches
// name (case-insensitive); null if none.
function findVaultByName(cfg, name) {
  if (!name || !hasVaults(cfg)) return null;
  const wanted = String(name).toLowerCase();
  return cfg.vaults.find((v) => [v.folder, v.remoteVault, v.path && path.basename(v.path)]
    .some((n) => n && String(n).toLowerCase() === wanted)) || null;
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

module.exports = {
  REPO_ROOT,
  CONFIG_DIR,
  CONFIG_FILE,
  LOCAL_CONFIG_FILE,
  LOCAL_CONFIG_EXAMPLE_FILE,
  CANONICAL_RULES_DATA,
  CANONICAL_RULES_PATH: CANONICAL_RULES_DATA,
  NO_VAULTS_MESSAGE,
  expandHome,
  expandTilde,
  resolveRootPath,
  mergeConfig,
  loadConfig,
  hasVaults,
  requireVaults,
  assertVaultsConfigured,
  vaultPaths,
  loadVaultPaths,
  pathKey,
  isPathInside,
  findVaultForPath,
  findVaultByName,
};
