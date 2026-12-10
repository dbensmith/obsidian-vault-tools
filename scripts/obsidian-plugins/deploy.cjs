'use strict';
// Deploys the Obsidian Linter rules + B1-safe attachment plugin stack and app.json settings
// to any vault. No vault is special: the same deployment applies everywhere.
//
// Sources of truth:
//   - obsidian-linter data.json: this repo's canonical rules/obsidian-linter/data.json
//     (the plugin bundle itself — manifest.json/main.js/styles.css — is installed in each
//     vault by Obsidian; pass opts.linterDir to also copy a bundle from that directory)
//   - pinned plugin bundles (CAL 17.4.1, ARDH 3.5.2, NN 3.5.1): scripts/obsidian-plugins/<id>/
//     verified against scripts/obsidian-plugins/checksums.json before copying.
//     notebook-navigator data.json comes from the store when present, or from
//     opts.notebookNavigatorDataPath / opts.sourceVaultDir when supplied.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const configLib = require('../lib/config.cjs');

const PLUGINS_STORE = __dirname;
const REPO_ROOT = configLib.REPO_ROOT;
const CANONICAL_RULES_DATA = configLib.CANONICAL_RULES_DATA;
const CHECKSUMS_FILE = path.join(PLUGINS_STORE, 'checksums.json');

const REQUIRED_COMMUNITY_PLUGINS = [
  'obsidian-linter',
  'obsidian-custom-attachment-location',
  'advanced-rename-and-delete-handler',
  'notebook-navigator',
];

const B1_SAFE_APP_SETTINGS = {
  attachmentFolderPath: './attachments',
  newFileLocation: 'current',
  newLinkFormat: 'absolute',
  useMarkdownLinks: false,
  alwaysUpdateLinks: true,
  showUnsupportedFiles: true,
};

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readBuffer(filePath) {
  try { return fs.readFileSync(filePath); } catch { return null; }
}

function loadChecksums(checksumsPath = CHECKSUMS_FILE) {
  return JSON.parse(fs.readFileSync(checksumsPath, 'utf8'));
}

function verifyPinnedPlugins(storeDir = PLUGINS_STORE, checksumsPath = CHECKSUMS_FILE) {
  const checksums = loadChecksums(checksumsPath);
  for (const [pluginId, meta] of Object.entries(checksums)) {
    for (const [filename, expectedHash] of Object.entries(meta.files || {})) {
      const filePath = path.join(storeDir, pluginId, filename);
      const buf = readBuffer(filePath);
      if (!buf) {
        throw new Error(`Pinned plugin file missing: ${pluginId}/${filename}`);
      }
      const actualHash = sha256Buffer(buf);
      if (actualHash !== expectedHash) {
        throw new Error(
          `SHA-256 mismatch for ${pluginId}/${filename}: expected ${expectedHash}, got ${actualHash}`
        );
      }
    }
  }
  return checksums;
}

function ensureBytes(destPath, contentBuf, { check = false } = {}) {
  const existing = readBuffer(destPath);
  if (existing && existing.equals(contentBuf)) return 'ok';
  if (check) return 'drift';
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, contentBuf);
  return 'changed';
}

/**
 * Deploy Linter rules + B1-safe plugins, community-plugins.json, and app.json to a target vault.
 * Every vault is treated the same; there is no special source vault any more.
 */
function deployVaultConfig(targetVaultDir, opts = {}) {
  const storeDir = opts.storeDir || PLUGINS_STORE;
  const checksumsPath = opts.checksumsPath || path.join(storeDir, 'checksums.json');
  const check = Boolean(opts.check);
  const rulesDataPath = opts.rulesDataPath || opts.canonicalRulesPath || opts.canonicalPath || opts.canonicalDataPath || opts.rulesPath || CANONICAL_RULES_DATA;
  const linterDirInput = opts.linterDir || opts.linterPluginDir || opts.linterSourceDir || opts.pluginSourceDir || opts.sourceDir || null;
  const linterDir = linterDirInput && !fs.existsSync(path.join(linterDirInput, 'main.js')) &&
    fs.existsSync(path.join(linterDirInput, '.obsidian', 'plugins', 'obsidian-linter', 'main.js'))
    ? path.join(linterDirInput, '.obsidian', 'plugins', 'obsidian-linter')
    : linterDirInput;
  const sourceVaultDir = opts.sourceVaultDir || null;

  verifyPinnedPlugins(storeDir, checksumsPath);

  const obsidianDir = path.join(targetVaultDir, '.obsidian');
  const pluginsDir = path.join(obsidianDir, 'plugins');
  const changes = [];
  const drifts = [];

  const applyFile = (destPath, buf, label) => {
    const res = ensureBytes(destPath, buf, { check });
    if (res === 'changed') changes.push(label);
    else if (res === 'drift') drifts.push(label);
  };

  // 1. obsidian-linter: bundle files only when a source directory is supplied;
  //    data.json always comes from the canonical rules in this repo.
  if (linterDir) {
    for (const filename of ['manifest.json', 'main.js', 'styles.css']) {
      const srcPath = path.join(linterDir, filename);
      if (!fs.existsSync(srcPath)) continue;
      applyFile(
        path.join(pluginsDir, 'obsidian-linter', filename),
        fs.readFileSync(srcPath),
        `plugins/obsidian-linter/${filename}`
      );
    }
  }
  if (fs.existsSync(rulesDataPath)) {
    applyFile(
      path.join(pluginsDir, 'obsidian-linter', 'data.json'),
      fs.readFileSync(rulesDataPath),
      'plugins/obsidian-linter/data.json'
    );
  } else if (linterDir && fs.existsSync(path.join(linterDir, 'data.json'))) {
    applyFile(
      path.join(pluginsDir, 'obsidian-linter', 'data.json'),
      fs.readFileSync(path.join(linterDir, 'data.json')),
      'plugins/obsidian-linter/data.json'
    );
  }

  // 2. Pinned B1-safe plugins (CAL 17.4.1, ARDH 3.5.2, NN 3.5.1)
  const checksums = loadChecksums(checksumsPath);
  for (const [pluginId, meta] of Object.entries(checksums)) {
    for (const filename of Object.keys(meta.files || {})) {
      const srcPath = path.join(storeDir, pluginId, filename);
      applyFile(
        path.join(pluginsDir, pluginId, filename),
        fs.readFileSync(srcPath),
        `plugins/${pluginId}/${filename}`
      );
    }
    // data.json: CAL/ARDH come from storeDir. Notebook Navigator has no data.json
    // in the store, so use an explicitly supplied path / source vault, else skip.
    let dataSrc = path.join(storeDir, pluginId, 'data.json');
    if (pluginId === 'notebook-navigator' && !fs.existsSync(dataSrc)) {
      if (opts.notebookNavigatorDataPath) dataSrc = opts.notebookNavigatorDataPath;
      else if (sourceVaultDir) dataSrc = path.join(sourceVaultDir, '.obsidian', 'plugins', 'notebook-navigator', 'data.json');
    }
    if (fs.existsSync(dataSrc)) {
      applyFile(
        path.join(pluginsDir, pluginId, 'data.json'),
        fs.readFileSync(dataSrc),
        `plugins/${pluginId}/data.json`
      );
    }
  }

  // 3. community-plugins.json (idempotent union preserving existing plugins)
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
  for (const id of REQUIRED_COMMUNITY_PLUGINS) {
    if (!mergedCommunity.includes(id)) mergedCommunity.push(id);
  }
  applyFile(
    communityPath,
    Buffer.from(`${JSON.stringify(mergedCommunity, null, 2)}\n`, 'utf8'),
    'community-plugins.json'
  );

  // 4. app.json (merge B1-safe settings while preserving unrelated keys)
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
    'app.json'
  );

  return {
    status: drifts.length ? 'drift' : changes.length ? 'changed' : 'ok',
    changes,
    drifts,
  };
}

module.exports = {
  PLUGINS_STORE,
  REPO_ROOT,
  CANONICAL_RULES_DATA,
  CHECKSUMS_FILE,
  REQUIRED_COMMUNITY_PLUGINS,
  B1_SAFE_APP_SETTINGS,
  verifyPinnedPlugins,
  deployVaultConfig,
};
