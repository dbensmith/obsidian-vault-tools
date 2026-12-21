'use strict';
// Seeds the Obsidian plugin stack into a vault, once, and never touches an
// installed plugin again.
//
// Sources of truth:
//   - config/plugins.json: the plugin ids and their upstream GitHub repos.
//     Setup only SEEDS a plugin that is missing from a vault, by downloading
//     the latest release assets (main.js, manifest.json, optional styles.css)
//     from https://github.com/<repo>/releases/latest/download/<asset>.
//     A plugin that is already complete (manifest.json and main.js exist) is
//     never overwritten or downgraded here: CodeScript Toolkit's startup
//     script keeps installed plugins current inside Obsidian. A partial
//     install (e.g. manifest.json without main.js) is detected and re-seeded
//     without touching data.json.
//     This repo carries no plugin bundles and pins no version or checksum.
//   - obsidian-linter data.json: this repo's canonical rules
//     (rules/obsidian-linter/data.json), always enforced -- the ONE
//     exception to the managed-JSON merge below: it is replaced
//     wholesale with the canonical file's bytes, but compared by value
//     first, so a formatting-only difference is not drift.
//   - app.json / community-plugins.json: updated through the shared
//     managed-JSON helper (lib/managed-json.cjs) -- app.json deep-merges
//     the B1-safe settings below, community-plugins.json unions the
//     configured plugin ids, and unrelated Obsidian/plugin settings are
//     never lost, reordered, or churned (value-equal files untouched).
//   - config/plugin-data/<id>.json: tracked settings for other plugins,
//     seeded only when the vault has no data.json for that plugin yet.
//   - config/codescript-toolkit/update-plugins-startup.js: the CodeScript
//     Toolkit startup script, seeded (never overwritten, and never at a
//     second location) at the vault's own fix-require-modules settings
//     (`startupScriptPath` joined with `modulesRoot` in that vault's
//     data.json), falling back to
//     scripts/codescript-toolkit/update-plugins-startup.js relative to
//     the vault root when the vault has no such setting yet.
//
// Check mode (--check / opts.check) reports missing plugins and missing
// seeded settings as drift, never downloads anything, and never reports a
// version difference.

const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');
const configLib = require('../lib/config.cjs');
const fsLib = require('../lib/fs.cjs');
const managedJson = require('../lib/managed-json.cjs');

const REPO_ROOT = configLib.REPO_ROOT;
const CANONICAL_RULES_DATA = configLib.CANONICAL_RULES_DATA;
const PLUGINS_FILE = path.join(REPO_ROOT, 'config', 'plugins.json');
const PLUGIN_DATA_DIR = path.join(REPO_ROOT, 'config', 'plugin-data');
const CODE_SCRIPT_TOOLKIT_DIR = path.join(REPO_ROOT, 'config', 'codescript-toolkit');
const STARTUP_SCRIPT_SOURCE = path.join(CODE_SCRIPT_TOOLKIT_DIR, 'update-plugins-startup.js');
// Default vault-relative (POSIX) destination of the seeded startup script,
// used only when the vault's own fix-require-modules settings name no
// startupScriptPath. The seeded settings use an empty modulesRoot, so
// their startupScriptPath resolves to exactly this path.
const STARTUP_SCRIPT_DEST_REL = 'scripts/codescript-toolkit/update-plugins-startup.js';
const REQUIRED_ASSETS = ['main.js', 'manifest.json'];
const OPTIONAL_ASSETS = ['styles.css'];
const LINTER_ID = configLib.LINTER_PLUGIN_ID;
// Vault-relative path of the canonical Linter rules inside a vault. This
// module owns it; rules-sync.cjs uses the same constant.
const LINTER_DATA_REL = path.join('.obsidian', 'plugins', LINTER_ID, 'data.json');
const CODE_SCRIPT_PLUGIN_ID = 'fix-require-modules';

const B1_SAFE_APP_SETTINGS = {
  attachmentFolderPath: './attachments',
  newFileLocation: 'current',
  newLinkFormat: 'absolute',
  useMarkdownLinks: false,
  alwaysUpdateLinks: true,
  showUnsupportedFiles: true,
};

function validatePlugins(plugins, source) {
  if (!Array.isArray(plugins) || plugins.length === 0) {
    throw new Error(`Plugins config ${source} must list a non-empty "plugins" array`);
  }
  const seen = new Set();
  for (const plugin of plugins) {
    if (!plugin || typeof plugin.id !== 'string' || !plugin.id
      || typeof plugin.repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(plugin.repo)) {
      throw new Error(`Plugins config ${source} has an invalid entry (expected { id, repo: "owner/name" }): ${JSON.stringify(plugin)}`);
    }
    if (seen.has(plugin.id)) {
      throw new Error(`Plugins config ${source} lists plugin ${plugin.id} twice`);
    }
    seen.add(plugin.id);
  }
  return plugins.map((p) => ({ id: p.id, repo: p.repo }));
}

function loadPluginsConfig(pluginsPath = PLUGINS_FILE) {
  const parsed = fsLib.readJson(pluginsPath);
  return validatePlugins(parsed && parsed.plugins, pluginsPath);
}
// The plugin list comes from opts.plugins when given, else the tracked
// config/plugins.json. Entries are { id, repo } objects only (the same shape
// the tracked file has); loadPluginsConfig(path) reads an explicit file.
function resolvePlugins(opts = {}) {
  if (Array.isArray(opts.plugins)) return validatePlugins(opts.plugins, 'opts.plugins');
  return loadPluginsConfig();
}

const REQUIRED_COMMUNITY_PLUGINS = loadPluginsConfig().map((p) => p.id);

function readTextBuffer(filePath) {
  const text = fsLib.readText(filePath);
  return text === null ? null : Buffer.from(text, 'utf8');
}

// Seed-if-missing: an existing file is left exactly as it is.
function seedFileBytes(destPath, contentBuf, { check = false } = {}) {
  if (fs.existsSync(destPath)) return 'ok';
  if (check) return 'drift';
  fsLib.writeAtomic(destPath, contentBuf);
  return 'changed';
}

// The one owner of "a vault's Linter data.json vs the canonical rules":
// deployVaultConfig (via the plugins step) and rules-sync.cjs both go
// through here so desktop setup writes each data.json exactly once.
// Returns the pre-write state: 'ok' when the vault copy already matches
// the canonical rules BY VALUE (formatting alone -- indent, key order,
// trailing newline -- is not drift and leaves the bytes untouched),
// 'missing' when there is no vault copy, 'diverged' when its value
// differs, and 'vault-missing' when the vault directory itself does not
// exist. With check:false a missing/diverged copy is pushed, writing
// the canonical file's bytes exactly (this file is the one wholesale
// exception to the managed-JSON merge: the canonical rules replace the
// vault copy outright, they never merge into it).
// A missing canonical file always throws (fail closed): silently keeping
// a stale vault copy is how divergent rules survive.
// The one owner of "read the canonical Linter rules": a missing file always
// throws (fail closed), and rules-sync reads it once for all vaults.
function readCanonicalRules(canonicalPath = CANONICAL_RULES_DATA) {
  try {
    return fs.readFileSync(canonicalPath);
  } catch {
    throw new Error(`Canonical Linter data.json missing: ${canonicalPath}`);
  }
}

// Value equality for two JSON texts/buffers: both must parse and be
// deep-equal. Unparseable input compares unequal here (the caller falls
// back to byte equality, then to replacing a diverged copy wholesale).
function jsonBuffersValueEqual(a, b) {
  try {
    return util.isDeepStrictEqual(
      JSON.parse(Buffer.from(a).toString('utf8')),
      JSON.parse(Buffer.from(b).toString('utf8')),
    );
  } catch {
    return false;
  }
}

function deployLinterRules(targetVaultDir, { check = false, canonicalPath = CANONICAL_RULES_DATA, canonicalBuf } = {}) {
  const targetPath = path.join(targetVaultDir, LINTER_DATA_REL);
  if (!fs.existsSync(targetVaultDir)) return { status: 'vault-missing', targetPath };
  const canonicalRaw = canonicalBuf === undefined ? readCanonicalRules(canonicalPath) : canonicalBuf;
  const canonical = Buffer.isBuffer(canonicalRaw) ? canonicalRaw : Buffer.from(String(canonicalRaw), 'utf8');
  const existed = fs.existsSync(targetPath);
  if (existed) {
    let vaultBuf = null;
    try { vaultBuf = fs.readFileSync(targetPath); } catch { vaultBuf = null; }
    if (vaultBuf && (vaultBuf.equals(canonical) || jsonBuffersValueEqual(vaultBuf, canonical))) {
      return { status: 'ok', targetPath };
    }
  }
  const status = existed ? 'diverged' : 'missing';
  if (!check) fsLib.writeAtomic(targetPath, canonical);
  return { status, targetPath };
}

async function responseToBuffer(res) {
  if (Buffer.isBuffer(res)) return res;
  if (typeof res === 'string') return Buffer.from(res, 'utf8');
  if (res && typeof res.arrayBuffer === 'function') {
    return Buffer.from(await res.arrayBuffer());
  }
  if (res && typeof res.text === 'function') {
    return Buffer.from(await res.text(), 'utf8');
  }
  if (res && Buffer.isBuffer(res.body)) return res.body;
  throw new Error('response has no readable body (expected arrayBuffer() or text())');
}

// Downloads one release asset. Returns a Buffer, or null for an optional
// asset that does not exist upstream (HTTP 404). Throws a clear error
// naming the plugin and the URL on any other failure.
async function downloadAsset(plugin, asset, { fetch, required }) {
  const url = `https://github.com/${plugin.repo}/releases/latest/download/${asset}`;
  const fail = (detail) => new Error(
    `Failed to download plugin ${plugin.id} (${plugin.repo}) asset ${asset} from ${url}: ${detail}`,
  );
  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    throw fail(err && err.message ? err.message : String(err));
  }
  if (res === null || res === undefined) throw fail('empty response');
  if (Buffer.isBuffer(res) || typeof res === 'string') {
    return Buffer.isBuffer(res) ? res : Buffer.from(res, 'utf8');
  }
  const status = typeof res.status === 'number' ? res.status : (res.ok === false ? 0 : 200);
  if (status === 404) {
    if (required) throw fail('HTTP 404 (required asset missing from the latest release)');
    return null;
  }
  if (status < 200 || status >= 300 || res.ok === false) {
    throw fail(`HTTP ${status}${res.statusText ? ` ${res.statusText}` : ''}`);
  }
  try {
    return await responseToBuffer(res);
  } catch (err) {
    throw fail(err && err.message ? err.message : String(err));
  }
}

// Seeds one missing plugin: downloads and validates everything first, then
// writes the files via a temporary directory inside the plugins folder and
// renames them into place. Throws (naming plugin and URL) on failure,
// having written nothing for this plugin.
async function seedPlugin(plugin, pluginsDir, fetch) {
  if (typeof fetch !== 'function') {
    throw new Error(
      `Plugin ${plugin.id} (${plugin.repo}) is missing from this vault and no fetch implementation is available to download it from https://github.com/${plugin.repo}/releases/latest/download/main.js`,
    );
  }
  const files = new Map();
  // Manifest first, so an id mismatch is refused before anything else is fetched.
  files.set('manifest.json', await downloadAsset(plugin, 'manifest.json', { fetch, required: true }));
  for (const asset of REQUIRED_ASSETS) {
    if (asset === 'manifest.json') continue;
    files.set(asset, await downloadAsset(plugin, asset, { fetch, required: true }));
  }
  const manifestUrl = `https://github.com/${plugin.repo}/releases/latest/download/manifest.json`;
  let manifest;
  try {
    manifest = JSON.parse(files.get('manifest.json').toString('utf8'));
  } catch {
    throw new Error(`Downloaded manifest for plugin ${plugin.id} from ${manifestUrl} is not valid JSON; refusing to install it`);
  }
  if (!manifest || manifest.id !== plugin.id) {
    throw new Error(
      `Downloaded manifest for plugin ${plugin.id} from ${manifestUrl} has id ${JSON.stringify(manifest && manifest.id)} instead of ${JSON.stringify(plugin.id)}; refusing to install it`,
    );
  }
  for (const asset of OPTIONAL_ASSETS) {
    const buf = await downloadAsset(plugin, asset, { fetch, required: false });
    if (buf !== null) files.set(asset, buf);
  }

  fs.mkdirSync(pluginsDir, { recursive: true });
  const destDir = path.join(pluginsDir, plugin.id);
  const tmpDir = fs.mkdtempSync(path.join(pluginsDir, `.seed-${plugin.id}-`));
  try {
    for (const [asset, buf] of files) {
      fs.writeFileSync(path.join(tmpDir, asset), buf);
    }
    fs.mkdirSync(destDir, { recursive: true });
    for (const asset of files.keys()) {
      fs.renameSync(path.join(tmpDir, asset), path.join(destDir, asset));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return [...files.keys()];
}

function listTrackedPluginData(pluginDataDir, pluginIds) {
  const out = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync(pluginDataDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -'.json'.length);
    if (id === LINTER_ID) continue;
    if (pluginIds && !pluginIds.includes(id)) continue;
    out.set(id, path.join(pluginDataDir, entry.name));
  }
  return out;
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  return Buffer.from(fsLib.serializeJson(value), 'utf8');
}

/**
 * Seed missing plugins + seeded settings, enforce the canonical Linter
 * rules, and managed-merge community-plugins.json / app.json in a
 * target vault (only the keys this tool owns change; see step 5/6).
 * Every vault is treated the same; there is no special source vault.
 * A download failure seeds everything else it can and is reported in
 * `errors` (with status 'fail'); the caller continues with other
 * vaults/plugins and exits non-zero overall.
 */
// Where the CodeScript Toolkit startup script goes in this vault: the
// vault's OWN fix-require-modules settings (read after step 3 has seeded
// them, so a freshly seeded vault resolves its seeded settings) name
// startupScriptPath, resolved under modulesRoot, both relative to the
// vault root. Missing/malformed settings, a missing startupScriptPath, or
// a path that escapes the vault fall back to the seeded default. There is
// only ever this one destination — never a second copy at the default.
function startupScriptDest(targetVaultDir) {
  const fallback = path.join(targetVaultDir, ...STARTUP_SCRIPT_DEST_REL.split('/'));
  const settingsPath = path.join(targetVaultDir, '.obsidian', 'plugins', CODE_SCRIPT_PLUGIN_ID, 'data.json');
  const info = fsLib.tryReadJson(settingsPath);
  const settings = info.parsed && typeof info.parsed === 'object' && !Array.isArray(info.parsed) ? info.parsed : null;
  if (!settings || typeof settings.startupScriptPath !== 'string' || !settings.startupScriptPath.trim()) {
    return fallback;
  }
  const segments = [];
  for (const part of [settings.modulesRoot, settings.startupScriptPath]) {
    if (typeof part !== 'string') continue;
    for (const seg of part.split(/[\\/]+/)) {
      if (seg && seg !== '.') segments.push(seg);
    }
  }
  if (segments.length === 0) return fallback;
  const dest = path.resolve(targetVaultDir, ...segments);
  return configLib.isPathInside(dest, targetVaultDir) && path.resolve(dest) !== path.resolve(targetVaultDir)
    ? dest
    : fallback;
}

async function deployVaultConfig(targetVaultDir, opts = {}) {
  const check = Boolean(opts.check);
  const plugins = resolvePlugins(opts);
  const pluginIds = plugins.map((p) => p.id);
  const canonicalPath = typeof opts.canonicalPath === 'string' && opts.canonicalPath
    ? opts.canonicalPath
    : CANONICAL_RULES_DATA;
  const fetch = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;

  const obsidianDir = path.join(targetVaultDir, '.obsidian');
  const pluginsDir = path.join(obsidianDir, 'plugins');
  const changes = [];
  const drifts = [];
  const errors = [];
  const seededPlugins = [];
  const presentPlugins = [];

  const seedFile = (destPath, buf, label) => {
    const res = seedFileBytes(destPath, buf, { check });
    if (res === 'changed') changes.push(label);
    else if (res === 'drift') drifts.push(label);
  };

  // 1. Seed each missing or incomplete plugin from its latest upstream release.
  //    A plugin whose required assets (main.js and manifest.json) all exist is
  //    left completely alone. A partial install is re-seeded without touching data.json.
  for (const plugin of plugins) {
    const missingAssets = REQUIRED_ASSETS.filter(
      (asset) => !fs.existsSync(path.join(pluginsDir, plugin.id, asset)),
    );
    if (missingAssets.length === 0) {
      presentPlugins.push(plugin.id);
      continue;
    }
    if (check) {
      for (const asset of missingAssets) drifts.push(`plugins/${plugin.id}/${asset}`);
      continue;
    }
    try {
      const assets = await seedPlugin(plugin, pluginsDir, fetch);
      seededPlugins.push(plugin.id);
      for (const asset of assets) changes.push(`plugins/${plugin.id}/${asset}`);
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      errors.push({
        id: plugin.id,
        repo: plugin.repo,
        url: `https://github.com/${plugin.repo}/releases/latest/download/manifest.json`,
        message,
      });
    }
  }

  // 2. Obsidian Linter data.json is always enforced from the canonical
  //    rules in this repo (the Linter plugin itself is seeded above,
  //    like every other plugin). deployLinterRules is the one owner of
  //    this write; a missing canonical file throws (fail closed).
  const rulesRes = deployLinterRules(targetVaultDir, { check, canonicalPath });
  if (rulesRes.status === 'missing' || rulesRes.status === 'diverged') {
    (check ? drifts : changes).push(`plugins/${LINTER_ID}/data.json`);
  } else if (rulesRes.status === 'vault-missing') {
    drifts.push(`plugins/${LINTER_ID}/data.json`);
  }

  // 3. Tracked settings for other plugins: seed only if the vault has no
  //    data.json for that plugin yet; never overwrite.
  const trackedData = listTrackedPluginData(PLUGIN_DATA_DIR, pluginIds);
  const injectedData = opts.pluginData || null;
  const seedIds = new Set([...trackedData.keys(), ...(injectedData ? Object.keys(injectedData) : [])]);
  for (const id of [...seedIds].sort()) {
    if (id === LINTER_ID || !pluginIds.includes(id)) continue;
    const buf = injectedData && Object.prototype.hasOwnProperty.call(injectedData, id)
      ? toBuffer(injectedData[id])
      : readTextBuffer(trackedData.get(id));
    if (!buf) continue;
    seedFile(
      path.join(pluginsDir, id, 'data.json'),
      buf,
      `plugins/${id}/data.json`,
    );
  }

  // 4. CodeScript Toolkit startup script: seed if missing, never overwrite,
  //    at the one destination the vault's own toolkit settings name (step 3
  //    above has just seeded those settings when they were missing).
  //    Only when the toolkit plugin is in the configured plugin list.
  if (!opts.skipStartupScript && pluginIds.includes(CODE_SCRIPT_PLUGIN_ID)) {
    const destStartup = startupScriptDest(targetVaultDir);
    const destRel = configLib.toPosixPath(path.relative(targetVaultDir, destStartup));
    const buf = opts.startupScriptContent !== undefined && opts.startupScriptContent !== null
      ? toBuffer(opts.startupScriptContent)
      : readTextBuffer(STARTUP_SCRIPT_SOURCE);
    if (buf) {
      seedFile(destStartup, buf, destRel);
    } else if (!fs.existsSync(destStartup)) {
      if (check) {
        drifts.push(destRel);
      } else {
        errors.push({
          id: CODE_SCRIPT_PLUGIN_ID,
          repo: null,
          url: null,
          message: `CodeScript Toolkit startup script source is missing (${STARTUP_SCRIPT_SOURCE}); cannot seed ${destRel}`,
        });
      }
    }
  }

  // 5. community-plugins.json and 6. app.json are the managed-JSON files:
  //    both go through the one shared helper (lib/managed-json.cjs),
  //    compared by value so Obsidian's own rewrite format (indent/key
  //    order/no trailing newline) is never churned, and written back in
  //    the existing file's style.
  //    A malformed or wrong-shaped existing file throws instead of being
  //    silently replaced (the user's settings are never discarded); the
  //    `expected` wording keeps those long-standing error messages.

  // 5. community-plugins.json (idempotent union preserving existing plugins).
  const communityPath = path.join(obsidianDir, 'community-plugins.json');
  const communityRes = managedJson.applyManagedJson(communityPath, pluginIds, {
    check,
    arrayMode: 'union',
    expected: 'a JSON array of plugin ids',
  });
  if (communityRes.status === 'changed') changes.push('community-plugins.json');
  else if (communityRes.status === 'drift') drifts.push('community-plugins.json');

  // 6. app.json (deep-merge the B1-safe settings over the existing keys).
  const appJsonPath = path.join(obsidianDir, 'app.json');
  const appRes = managedJson.applyManagedJson(appJsonPath, B1_SAFE_APP_SETTINGS, { check });
  if (appRes.status === 'changed') changes.push('app.json');
  else if (appRes.status === 'drift') drifts.push('app.json');

  return {
    status: errors.length ? 'fail' : drifts.length ? 'drift' : changes.length ? 'changed' : 'ok',
    changes,
    drifts,
    errors,
    seededPlugins,
    presentPlugins,
  };
}

module.exports = {
  PLUGINS_FILE,
  PLUGIN_DATA_DIR,
  STARTUP_SCRIPT_SOURCE,
  STARTUP_SCRIPT_DEST_REL,
  LINTER_DATA_REL,
  REQUIRED_COMMUNITY_PLUGINS,
  B1_SAFE_APP_SETTINGS,
  loadPluginsConfig,
  readCanonicalRules,
  deployLinterRules,
  deployVaultConfig,
};
