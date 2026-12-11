'use strict';
// Seeds the Obsidian plugin stack into a vault, once, and never touches an
// installed plugin again.
//
// Sources of truth:
//   - config/plugins.json: the plugin ids and their upstream GitHub repos.
//     Setup only SEEDS a plugin that is missing from a vault, by downloading
//     the latest release assets (main.js, manifest.json, optional styles.css)
//     from https://github.com/<repo>/releases/latest/download/<asset>.
//     A plugin that is already present (its manifest.json exists) is never
//     overwritten, downgraded or "repaired" here: CodeScript Toolkit's
//     startup script keeps installed plugins current inside Obsidian.
//     This repo carries no plugin bundles and pins no version or checksum.
//   - obsidian-linter data.json: this repo's canonical rules
//     (rules/obsidian-linter/data.json), always enforced.
//   - config/plugin-data/<id>.json: tracked settings for other plugins,
//     seeded only when the vault has no data.json for that plugin yet.
//   - config/codescript-toolkit/update-plugins-startup.js: the CodeScript
//     Toolkit startup script, seeded (never overwritten) at
//     scripts/codescript-toolkit/update-plugins-startup.js in the vault;
//     the seeded fix-require-modules settings point at it with an empty
//     modules root, i.e. relative to the vault root.
//
// Check mode (--check / opts.check) reports missing plugins and missing
// seeded settings as drift, never downloads anything, and never reports a
// version difference.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const configLib = require('../lib/config.cjs');

const REPO_ROOT = configLib.REPO_ROOT;
const CANONICAL_RULES_DATA = configLib.CANONICAL_RULES_DATA;
const PLUGINS_FILE = path.join(REPO_ROOT, 'config', 'plugins.json');
const PLUGIN_DATA_DIR = path.join(REPO_ROOT, 'config', 'plugin-data');
const CODE_SCRIPT_TOOLKIT_DIR = path.join(REPO_ROOT, 'config', 'codescript-toolkit');
const STARTUP_SCRIPT_SOURCE = path.join(CODE_SCRIPT_TOOLKIT_DIR, 'update-plugins-startup.js');
// Vault-relative (POSIX) destination of the seeded startup script. The
// seeded fix-require-modules settings use an empty modulesRoot, so
// startupScriptPath is resolved relative to the vault root.
const STARTUP_SCRIPT_DEST_REL = 'scripts/codescript-toolkit/update-plugins-startup.js';
const REQUIRED_ASSETS = ['main.js', 'manifest.json'];
const OPTIONAL_ASSETS = ['styles.css'];
const LINTER_ID = 'obsidian-linter';
const CODE_SCRIPT_PLUGIN_ID = 'fix-require-modules';

const B1_SAFE_APP_SETTINGS = {
  attachmentFolderPath: './attachments',
  newFileLocation: 'current',
  newLinkFormat: 'absolute',
  useMarkdownLinks: false,
  alwaysUpdateLinks: true,
  showUnsupportedFiles: true,
};

function loadPluginsConfig(pluginsPath = PLUGINS_FILE) {
  const parsed = JSON.parse(fs.readFileSync(pluginsPath, 'utf8'));
  const plugins = parsed && parsed.plugins;
  if (!Array.isArray(plugins) || plugins.length === 0) {
    throw new Error(`Plugins config ${pluginsPath} must list a non-empty "plugins" array`);
  }
  const seen = new Set();
  for (const plugin of plugins) {
    if (!plugin || typeof plugin.id !== 'string' || !plugin.id
      || typeof plugin.repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(plugin.repo)) {
      throw new Error(`Plugins config ${pluginsPath} has an invalid entry (expected { id, repo: "owner/name" }): ${JSON.stringify(plugin)}`);
    }
    if (seen.has(plugin.id)) {
      throw new Error(`Plugins config ${pluginsPath} lists plugin ${plugin.id} twice`);
    }
    seen.add(plugin.id);
  }
  return plugins.map((p) => ({ id: p.id, repo: p.repo }));
}
const loadPlugins = loadPluginsConfig;

function resolvePlugins(opts = {}) {
  if (Array.isArray(opts.plugins)) {
    return opts.plugins.map((p) => (typeof p === 'string' ? { id: p, repo: p } : { id: p.id, repo: p.repo }));
  }
  if (opts.pluginsConfig && Array.isArray(opts.pluginsConfig.plugins)) {
    return opts.pluginsConfig.plugins.map((p) => ({ id: p.id, repo: p.repo }));
  }
  return loadPluginsConfig(opts.pluginsPath || opts.pluginsFile || PLUGINS_FILE);
}

const REQUIRED_COMMUNITY_PLUGINS = loadPluginsConfig().map((p) => p.id);

function readBuffer(filePath) {
  try { return fs.readFileSync(filePath); } catch { return null; }
}

function ensureBytes(destPath, contentBuf, { check = false } = {}) {
  const existing = readBuffer(destPath);
  if (existing && existing.equals(contentBuf)) return 'ok';
  if (check) return 'drift';
  writeFileAtomic(destPath, contentBuf);
  return 'changed';
}

// Seed-if-missing: an existing file is left exactly as it is.
function ensureSeedBytes(destPath, contentBuf, { check = false } = {}) {
  if (fs.existsSync(destPath)) return 'ok';
  if (check) return 'drift';
  writeFileAtomic(destPath, contentBuf);
  return 'changed';
}

function writeFileAtomic(destPath, contentBuf) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.seed-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, contentBuf);
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

function resolveFetch(opts = {}) {
  return opts.fetch || opts.fetchFn || opts.fetchImpl || opts.download || opts.downloadFn
    || opts.downloader || opts.httpFetch || globalThis.fetch;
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
async function downloadAsset(plugin, asset, { fetchFn, required }) {
  const url = `https://github.com/${plugin.repo}/releases/latest/download/${asset}`;
  const fail = (detail) => new Error(
    `Failed to download plugin ${plugin.id} (${plugin.repo}) asset ${asset} from ${url}: ${detail}`,
  );
  let res;
  try {
    res = await fetchFn(url);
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
async function seedPlugin(plugin, pluginsDir, fetchFn) {
  if (typeof fetchFn !== 'function') {
    throw new Error(
      `Plugin ${plugin.id} (${plugin.repo}) is missing from this vault and no fetch implementation is available to download it from https://github.com/${plugin.repo}/releases/latest/download/main.js`,
    );
  }
  const files = new Map();
  // Manifest first, so an id mismatch is refused before anything else is fetched.
  files.set('manifest.json', await downloadAsset(plugin, 'manifest.json', { fetchFn, required: true }));
  for (const asset of REQUIRED_ASSETS) {
    if (asset === 'manifest.json') continue;
    files.set(asset, await downloadAsset(plugin, asset, { fetchFn, required: true }));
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
    const buf = await downloadAsset(plugin, asset, { fetchFn, required: false });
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
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/**
 * Seed missing plugins + seeded settings, enforce the canonical Linter
 * rules, and merge community-plugins.json / app.json in a target vault.
 * Every vault is treated the same; there is no special source vault.
 * A download failure seeds everything else it can and is reported in
 * `errors` (with status 'fail'); the caller continues with other
 * vaults/plugins and exits non-zero overall.
 */
async function deployVaultConfig(targetVaultDir, opts = {}) {
  const check = Boolean(opts.check);
  const plugins = resolvePlugins(opts);
  const pluginIds = plugins.map((p) => p.id);
  const rulesDataPath = opts.rulesDataPath || opts.canonicalRulesPath || opts.canonicalPath
    || opts.canonicalDataPath || opts.rulesPath || CANONICAL_RULES_DATA;
  const fetchFn = resolveFetch(opts);

  const obsidianDir = path.join(targetVaultDir, '.obsidian');
  const pluginsDir = path.join(obsidianDir, 'plugins');
  const changes = [];
  const drifts = [];
  const errors = [];
  const seededPlugins = [];
  const presentPlugins = [];

  const applyFile = (destPath, buf, label) => {
    const res = ensureBytes(destPath, buf, { check });
    if (res === 'changed') changes.push(label);
    else if (res === 'drift') drifts.push(label);
  };
  const seedFile = (destPath, buf, label) => {
    const res = ensureSeedBytes(destPath, buf, { check });
    if (res === 'changed') changes.push(label);
    else if (res === 'drift') drifts.push(label);
  };

  // 1. Seed each missing plugin from its latest upstream release. A plugin
  //    whose manifest.json already exists is left completely alone.
  for (const plugin of plugins) {
    const destManifest = path.join(pluginsDir, plugin.id, 'manifest.json');
    const label = `plugins/${plugin.id}/manifest.json`;
    if (fs.existsSync(destManifest)) {
      presentPlugins.push(plugin.id);
      continue;
    }
    if (check) {
      drifts.push(label);
      continue;
    }
    try {
      const assets = await seedPlugin(plugin, pluginsDir, fetchFn);
      seededPlugins.push(plugin.id);
      for (const asset of assets) changes.push(`plugins/${plugin.id}/${asset}`);
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      errors.push({
        plugin: plugin.id,
        id: plugin.id,
        repo: plugin.repo,
        url: `https://github.com/${plugin.repo}/releases/latest/download/manifest.json`,
        message,
      });
    }
  }

  // 2. Obsidian Linter data.json is always enforced from the canonical
  //    rules in this repo (the Linter plugin itself is seeded above,
  //    like every other plugin).
  if (fs.existsSync(rulesDataPath)) {
    applyFile(
      path.join(pluginsDir, LINTER_ID, 'data.json'),
      fs.readFileSync(rulesDataPath),
      `plugins/${LINTER_ID}/data.json`,
    );
  }

  // 3. Tracked settings for other plugins: seed only if the vault has no
  //    data.json for that plugin yet; never overwrite.
  const trackedData = listTrackedPluginData(
    opts.pluginDataDir || opts.pluginSettingsDir || PLUGIN_DATA_DIR,
    pluginIds,
  );
  const injectedData = opts.pluginData || opts.pluginSettings || opts.seededSettings || null;
  const seedIds = new Set([...trackedData.keys(), ...(injectedData ? Object.keys(injectedData) : [])]);
  for (const id of [...seedIds].sort()) {
    if (id === LINTER_ID || !pluginIds.includes(id)) continue;
    const buf = injectedData && Object.prototype.hasOwnProperty.call(injectedData, id)
      ? toBuffer(injectedData[id])
      : readBuffer(trackedData.get(id));
    if (!buf) continue;
    seedFile(
      path.join(pluginsDir, id, 'data.json'),
      buf,
      `plugins/${id}/data.json`,
    );
  }

  // 4. CodeScript Toolkit startup script: seed if missing, never overwrite.
  //    Only when the toolkit plugin is in the configured plugin list.
  if (!opts.skipStartupScript && pluginIds.includes(CODE_SCRIPT_PLUGIN_ID)) {
    const destStartup = path.join(targetVaultDir, ...STARTUP_SCRIPT_DEST_REL.split('/'));
    const injected = opts.startupScriptContent ?? opts.startupScript;
    const buf = injected !== undefined && injected !== null
      ? toBuffer(injected)
      : readBuffer(
        opts.startupScriptSourcePath || opts.startupScriptSource || opts.startupScriptPath || STARTUP_SCRIPT_SOURCE,
      );
    if (buf) {
      seedFile(destStartup, buf, STARTUP_SCRIPT_DEST_REL);
    } else if (!fs.existsSync(destStartup)) {
      if (check) {
        drifts.push(STARTUP_SCRIPT_DEST_REL);
      } else {
        errors.push({
          plugin: CODE_SCRIPT_PLUGIN_ID,
          id: CODE_SCRIPT_PLUGIN_ID,
          repo: null,
          url: null,
          message: `CodeScript Toolkit startup script source is missing (${opts.startupScriptSourcePath || STARTUP_SCRIPT_SOURCE}); cannot seed ${STARTUP_SCRIPT_DEST_REL}`,
        });
      }
    }
  }

  // 5. community-plugins.json (idempotent union preserving existing plugins)
  const communityPath = path.join(obsidianDir, 'community-plugins.json');
  let community = [];
  const rawCommunity = readBuffer(communityPath);
  if (rawCommunity) {
    try {
      const parsed = JSON.parse(rawCommunity.toString('utf8'));
      if (Array.isArray(parsed)) community = parsed;
    } catch { /* replace malformed */ }
  }
  const mergedCommunity = [...community];
  for (const id of pluginIds) {
    if (!mergedCommunity.includes(id)) mergedCommunity.push(id);
  }
  applyFile(
    communityPath,
    Buffer.from(`${JSON.stringify(mergedCommunity, null, 2)}\n`, 'utf8'),
    'community-plugins.json',
  );

  // 6. app.json (merge B1-safe settings while preserving unrelated keys)
  const appJsonPath = path.join(obsidianDir, 'app.json');
  let appJson = {};
  const rawAppJson = readBuffer(appJsonPath);
  if (rawAppJson) {
    try {
      const parsed = JSON.parse(rawAppJson.toString('utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) appJson = parsed;
    } catch { /* replace malformed */ }
  }
  const mergedAppJson = { ...appJson, ...B1_SAFE_APP_SETTINGS };
  applyFile(
    appJsonPath,
    Buffer.from(`${JSON.stringify(mergedAppJson, null, 2)}\n`, 'utf8'),
    'app.json',
  );

  return {
    status: errors.length ? 'fail' : drifts.length ? 'drift' : changes.length ? 'changed' : 'ok',
    changes,
    drifts,
    errors,
    failures: errors,
    failedPlugins: errors.map((e) => e.plugin),
    seededPlugins,
    presentPlugins,
  };
}

module.exports = {
  REPO_ROOT,
  CANONICAL_RULES_DATA,
  PLUGINS_FILE,
  PLUGINS_CONFIG_FILE: PLUGINS_FILE,
  PLUGIN_DATA_DIR,
  PLUGINS_DATA_DIR: PLUGIN_DATA_DIR,
  CODE_SCRIPT_TOOLKIT_DIR,
  STARTUP_SCRIPT_SOURCE,
  STARTUP_SCRIPT_SOURCE_PATH: STARTUP_SCRIPT_SOURCE,
  STARTUP_SCRIPT_PATH: STARTUP_SCRIPT_SOURCE,
  STARTUP_SCRIPT_DEST_REL,
  STARTUP_SCRIPT_REL_PATH: STARTUP_SCRIPT_DEST_REL,
  CODE_SCRIPT_PLUGIN_ID,
  REQUIRED_COMMUNITY_PLUGINS,
  B1_SAFE_APP_SETTINGS,
  loadPluginsConfig,
  loadPlugins,
  resolvePlugins,
  seedPlugin,
  deployVaultConfig,
};
