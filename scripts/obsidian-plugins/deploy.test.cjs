'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir, cleanupDir } = require('../lib/test-helpers.cjs');
const {
  REQUIRED_COMMUNITY_PLUGINS,
  B1_SAFE_APP_SETTINGS,
  PLUGINS_FILE,
  PLUGIN_DATA_DIR,
  STARTUP_SCRIPT_DEST_REL,
  STARTUP_SCRIPT_SOURCE,
  loadPluginsConfig,
  deployLinterRules,
  deployVaultConfig,
} = require('./deploy.cjs');

const CANONICAL_RULES = path.join(__dirname, '..', '..', 'rules', 'obsidian-linter', 'data.json');
const EXPECTED_PLUGINS = [
  { id: 'obsidian-linter', repo: 'platers/obsidian-linter' },
  { id: 'front-matter-timestamps', repo: 'pookhaosc1/obsidian-front-matter-timestamps' },
  { id: 'obsidian-custom-attachment-location', repo: 'mnaoumov/obsidian-custom-attachment-location' },
  { id: 'advanced-rename-and-delete-handler', repo: 'mnaoumov/obsidian-advanced-rename-and-delete-handler' },
  { id: 'notebook-navigator', repo: 'johansan/notebook-navigator' },
  { id: 'omnisearch', repo: 'scambier/obsidian-omnisearch' },
  { id: 'text-extractor', repo: 'scambier/obsidian-text-extractor' },
  { id: 'ai-image-analyzer', repo: 'Swaggeroo/obsidian-ai-image-analyzer' },
  { id: 'ai-providers', repo: 'pfrankov/obsidian-ai-providers' },
  { id: 'fix-require-modules', repo: 'mnaoumov/obsidian-codescript-toolkit' },
];

function fakeResponse(status, body = '') {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: status === 200 ? 'OK' : '',
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    text: async () => buf.toString('utf8'),
  };
}

// Fake global fetch: serves the latest-release assets of every plugin in
// config/plugins.json. Options:
//   failPlugin / failAssets: plugin id (or "repo:<owner/name>") / asset names to fail with failStatus
//   throwFor: plugin ids whose downloads throw (network error)
//   noStylesFor: plugin ids whose styles.css is a 404
//   manifestIdFor: map of plugin id -> id to put in its downloaded manifest
// Every requested URL is recorded on fetch.calls.
function makeFakeFetch(opts = {}) {
  const pluginsByRepo = new Map(EXPECTED_PLUGINS.map((p) => [p.repo, p]));
  const failFor = new Set(opts.failPlugin ? [opts.failPlugin] : [...(opts.failPlugins || [])]);
  const failAssets = new Set(opts.failAssets || []);
  const throwFor = new Set(opts.throwFor || []);
  const noStylesFor = new Set(opts.noStylesFor || []);
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(String(url));
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/latest\/download\/(.+)$/.exec(String(url));
    assert.ok(m, `unexpected fetch URL: ${url}`);
    const [, repo, asset] = m;
    const plugin = pluginsByRepo.get(repo);
    assert.ok(plugin, `unknown repo in fetch URL: ${url}`);
    if (throwFor.has(plugin.id)) throw new Error('network unreachable (fake)');
    if ((failFor.has(plugin.id) || failFor.has(`repo:${repo}`)) && (!failAssets.size || failAssets.has(asset))) {
      return fakeResponse(opts.failStatus || 500, 'fake download failure');
    }
    if (asset === 'styles.css' && noStylesFor.has(plugin.id)) return fakeResponse(404, 'not found');
    if (asset === 'manifest.json') {
      const id = (opts.manifestIdFor && opts.manifestIdFor[plugin.id]) || plugin.id;
      return fakeResponse(200, `${JSON.stringify({ id, name: plugin.id, version: '9.9.9', isDesktopOnly: false }, null, 2)}\n`);
    }
    if (asset === 'main.js') return fakeResponse(200, `// fake ${plugin.id} main.js\n`);
    if (asset === 'styles.css') return fakeResponse(200, `/* fake ${plugin.id} styles.css */\n`);
    return fakeResponse(404, 'not found');
  };
  fakeFetch.calls = calls;
  return fakeFetch;
}

function tmpVault(t) {
  const dir = tmpDir('deploy-vault-');
  t.after(() => cleanupDir(dir));
  return dir;
}

function pluginFile(vault, id, name) {
  return path.join(vault, '.obsidian', 'plugins', id, name);
}

test('config/plugins.json is the single source of truth for plugins', () => {
  assert.deepEqual(loadPluginsConfig(), EXPECTED_PLUGINS);
  assert.deepEqual(loadPluginsConfig(PLUGINS_FILE), EXPECTED_PLUGINS);
  assert.deepEqual(REQUIRED_COMMUNITY_PLUGINS, EXPECTED_PLUGINS.map((p) => p.id));
});

test('check mode reports missing plugins and seeded settings as drift, downloads nothing, writes nothing', async (t) => {
  const vault = tmpVault(t);
  const fakeFetch = makeFakeFetch();
  const res = await deployVaultConfig(vault, { check: true, fetch: fakeFetch });
  assert.equal(res.status, 'drift');
  assert.deepEqual(fakeFetch.calls, [], 'check mode must never fetch');
  for (const { id } of EXPECTED_PLUGINS) {
    assert.ok(res.drifts.includes(`plugins/${id}/manifest.json`), `missing plugin drift for ${id}: ${res.drifts.join(', ')}`);
  }
  assert.ok(res.drifts.includes('plugins/obsidian-linter/data.json'));
  assert.ok(res.drifts.includes('plugins/obsidian-custom-attachment-location/data.json'));
  assert.ok(res.drifts.includes('plugins/advanced-rename-and-delete-handler/data.json'));
  assert.ok(res.drifts.includes('plugins/omnisearch/data.json'));
  assert.ok(res.drifts.includes('plugins/fix-require-modules/data.json'));
  assert.ok(res.drifts.includes(STARTUP_SCRIPT_DEST_REL));
  assert.equal(fs.existsSync(path.join(vault, '.obsidian')), false, 'check mode writes nothing');
  assert.deepEqual(res.errors, []);
});

test('apply mode seeds missing plugins from the latest upstream release and is idempotent', async (t) => {
  const vault = tmpVault(t);
  const obsDir = path.join(vault, '.obsidian');
  fs.mkdirSync(obsDir, { recursive: true });
  fs.writeFileSync(path.join(obsDir, 'app.json'), '{"readableLineLength":false}\n', 'utf8');
  fs.writeFileSync(path.join(obsDir, 'community-plugins.json'), '["custom-other"]\n', 'utf8');

  const fakeFetch = makeFakeFetch({ noStylesFor: ['notebook-navigator'] });
  const res = await deployVaultConfig(vault, { fetch: fakeFetch });
  assert.equal(res.status, 'changed', JSON.stringify(res.errors));
  assert.deepEqual(res.errors, []);
  assert.deepEqual([...res.seededPlugins].sort(), EXPECTED_PLUGINS.map((p) => p.id).sort());

  // Every plugin — the Linter included — is seeded like any other.
  for (const { id, repo } of EXPECTED_PLUGINS) {
    const manifest = JSON.parse(fs.readFileSync(pluginFile(vault, id, 'manifest.json'), 'utf8'));
    assert.equal(manifest.id, id);
    assert.equal(fs.readFileSync(pluginFile(vault, id, 'main.js'), 'utf8'), `// fake ${id} main.js\n`);
    assert.ok(fakeFetch.calls.includes(`https://github.com/${repo}/releases/latest/download/main.js`));
    assert.ok(fakeFetch.calls.includes(`https://github.com/${repo}/releases/latest/download/manifest.json`));
    if (id === 'notebook-navigator') {
      assert.equal(fs.existsSync(pluginFile(vault, id, 'styles.css')), false, 'a 404 styles.css is skipped');
    } else {
      assert.equal(fs.readFileSync(pluginFile(vault, id, 'styles.css'), 'utf8'), `/* fake ${id} styles.css */\n`);
    }
  }
  // No staging directories are left behind.
  const leftovers = fs.readdirSync(path.join(obsDir, 'plugins')).filter((n) => n.startsWith('.seed-'));
  assert.deepEqual(leftovers, []);

  const community = JSON.parse(fs.readFileSync(path.join(obsDir, 'community-plugins.json'), 'utf8'));
  assert.ok(community.includes('custom-other'), 'unrelated community plugins are preserved');
  for (const id of REQUIRED_COMMUNITY_PLUGINS) {
    assert.ok(community.includes(id), `missing plugin ${id} in community-plugins.json`);
  }

  const appJson = JSON.parse(fs.readFileSync(path.join(obsDir, 'app.json'), 'utf8'));
  assert.equal(appJson.readableLineLength, false);
  for (const [k, v] of Object.entries(B1_SAFE_APP_SETTINGS)) {
    assert.equal(appJson[k], v, `app.json.${k} mismatch`);
  }

  // Linter rules are enforced verbatim from the canonical copy.
  assert.equal(fs.readFileSync(pluginFile(vault, 'obsidian-linter', 'data.json'), 'utf8'), fs.readFileSync(CANONICAL_RULES, 'utf8'));

  // Tracked settings are seeded (CAL / ARDH from config/plugin-data).
  assert.equal(
    fs.readFileSync(pluginFile(vault, 'obsidian-custom-attachment-location', 'data.json'), 'utf8'),
    fs.readFileSync(path.join(PLUGIN_DATA_DIR, 'obsidian-custom-attachment-location.json'), 'utf8'),
  );
  const calData = JSON.parse(fs.readFileSync(pluginFile(vault, 'obsidian-custom-attachment-location', 'data.json'), 'utf8'));
  assert.equal(calData.attachmentFolderPath, './attachments/{{noteFileName}}');
  const ardhData = JSON.parse(fs.readFileSync(pluginFile(vault, 'advanced-rename-and-delete-handler', 'data.json'), 'utf8'));
  assert.equal(ardhData.shouldHandleRenames, true);
  assert.equal(ardhData.shouldHandleDeletions, false);
  assert.equal(ardhData.shouldRenameAttachmentFolder, true);
  const omnisearchData = JSON.parse(fs.readFileSync(pluginFile(vault, 'omnisearch', 'data.json'), 'utf8'));
  assert.equal(omnisearchData.PDFIndexing, true);
  assert.equal(omnisearchData.officeIndexing, true);
  assert.equal(omnisearchData.imagesIndexing, true);
  assert.equal(omnisearchData.aiImageIndexing, false);

  // CodeScript Toolkit: seeded settings point at the seeded startup script.
  const codescript = JSON.parse(fs.readFileSync(pluginFile(vault, 'fix-require-modules', 'data.json'), 'utf8'));
  assert.equal(codescript.startupScriptPath, STARTUP_SCRIPT_DEST_REL);
  assert.equal(codescript.modulesRoot, '');
  assert.equal(codescript.mobileChangesCheckingIntervalInSeconds, 300);
  assert.equal(
    fs.readFileSync(path.join(vault, ...STARTUP_SCRIPT_DEST_REL.split('/')), 'utf8'),
    fs.readFileSync(STARTUP_SCRIPT_SOURCE, 'utf8'),
  );

  // Second run is a no-op and downloads nothing.
  const fetch2 = makeFakeFetch();
  const rerun = await deployVaultConfig(vault, { fetch: fetch2 });
  assert.equal(rerun.status, 'ok', JSON.stringify(rerun));
  assert.deepEqual(rerun.changes, []);
  assert.deepEqual(fetch2.calls, []);
});

test('merged app.json/community-plugins.json in Obsidian format (reordered keys, no trailing newline) are ok and untouched in check and apply modes', async (t) => {
  const vault = tmpVault(t);
  const initial = await deployVaultConfig(vault, { fetch: makeFakeFetch() });
  assert.equal(initial.status, 'changed', JSON.stringify(initial.errors));

  const obsDir = path.join(vault, '.obsidian');
  const appPath = path.join(obsDir, 'app.json');
  const communityPath = path.join(obsDir, 'community-plugins.json');
  // Rewrite both merged files exactly as Obsidian writes them: 2-space
  // indent, NO trailing newline, and (for app.json) keys in another order.
  // The VALUES are still the merged values (plus an unrelated app.json key,
  // which the merge preserves), so this is not drift and neither mode may
  // rewrite the bytes.
  const appMerged = { ...JSON.parse(fs.readFileSync(appPath, 'utf8')), unrelatedSetting: 'keep-me' };
  const appReordered = Object.fromEntries(Object.entries(appMerged).reverse());
  const appBytes = Buffer.from(JSON.stringify(appReordered, null, 2), 'utf8');
  const communityBytes = Buffer.from(JSON.stringify(JSON.parse(fs.readFileSync(communityPath, 'utf8')), null, 2), 'utf8');
  assert.equal(appBytes.toString('utf8').endsWith('\n'), false);
  assert.equal(communityBytes.toString('utf8').endsWith('\n'), false);
  fs.writeFileSync(appPath, appBytes);
  fs.writeFileSync(communityPath, communityBytes);

  const checkedFetch = makeFakeFetch();
  const checked = await deployVaultConfig(vault, { check: true, fetch: checkedFetch });
  assert.equal(checked.status, 'ok', JSON.stringify(checked));
  assert.deepEqual(checked.changes, []);
  assert.deepEqual(checked.drifts, []);
  assert.deepEqual(checked.errors, []);
  assert.deepEqual(checkedFetch.calls, []);
  assert.ok(fs.readFileSync(appPath).equals(appBytes), 'check mode leaves app.json bytes untouched');
  assert.ok(fs.readFileSync(communityPath).equals(communityBytes), 'check mode leaves community-plugins.json bytes untouched');

  const appliedFetch = makeFakeFetch();
  const applied = await deployVaultConfig(vault, { fetch: appliedFetch });
  assert.equal(applied.status, 'ok', JSON.stringify(applied));
  assert.deepEqual(applied.changes, []);
  assert.deepEqual(applied.drifts, []);
  assert.deepEqual(applied.errors, []);
  assert.deepEqual(appliedFetch.calls, []);
  assert.ok(fs.readFileSync(appPath).equals(appBytes), 'apply mode leaves app.json bytes untouched');
  assert.ok(fs.readFileSync(communityPath).equals(communityBytes), 'apply mode leaves community-plugins.json bytes untouched');
});

test('an installed plugin is never touched, whatever its version', async (t) => {
  const vault = tmpVault(t);
  // A vault where Notebook Navigator is already installed at an old version.
  const nnDir = path.join(vault, '.obsidian', 'plugins', 'notebook-navigator');
  fs.mkdirSync(nnDir, { recursive: true });
  const oldManifest = `${JSON.stringify({ id: 'notebook-navigator', version: '0.0.1', isDesktopOnly: false }, null, 2)}\n`;
  fs.writeFileSync(path.join(nnDir, 'manifest.json'), oldManifest, 'utf8');
  fs.writeFileSync(path.join(nnDir, 'main.js'), '// my newer installed main.js\n', 'utf8');

  const fakeFetch = makeFakeFetch();
  const res = await deployVaultConfig(vault, { fetch: fakeFetch });
  assert.equal(res.status, 'changed', JSON.stringify(res.errors));
  assert.ok(res.presentPlugins.includes('notebook-navigator'));
  assert.equal(fs.readFileSync(path.join(nnDir, 'manifest.json'), 'utf8'), oldManifest);
  assert.equal(fs.readFileSync(path.join(nnDir, 'main.js'), 'utf8'), '// my newer installed main.js\n');
  assert.equal(fakeFetch.calls.some((u) => u.includes('johansan/notebook-navigator')), false, 'present plugins are not downloaded');

  // Check mode afterwards: the old version is not drift.
  const checked = await deployVaultConfig(vault, { check: true, fetch: makeFakeFetch() });
  assert.equal(checked.status, 'ok', JSON.stringify(checked));
});

test('a partial plugin install (manifest.json without main.js) is reported as drift and re-seeded without touching data.json', async (t) => {
  const vault = tmpVault(t);
  const omDir = path.join(vault, '.obsidian', 'plugins', 'omnisearch');
  fs.mkdirSync(omDir, { recursive: true });
  fs.writeFileSync(path.join(omDir, 'manifest.json'), `${JSON.stringify({ id: 'omnisearch', version: '1.0.0' }, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(omDir, 'data.json'), '{"keep":"mine"}\n', 'utf8');

  const checkedFetch = makeFakeFetch();
  const checked = await deployVaultConfig(vault, { check: true, fetch: checkedFetch });
  assert.equal(checked.status, 'drift');
  assert.ok(checked.drifts.includes('plugins/omnisearch/main.js'), `expected main.js drift, got: ${checked.drifts.join(', ')}`);
  assert.ok(!checked.drifts.includes('plugins/omnisearch/manifest.json'));
  assert.deepEqual(checkedFetch.calls, [], 'check mode must not fetch');

  const applied = await deployVaultConfig(vault, { fetch: makeFakeFetch() });
  assert.equal(applied.status, 'changed', JSON.stringify(applied.errors));
  assert.ok(applied.seededPlugins.includes('omnisearch'));
  assert.equal(fs.readFileSync(path.join(omDir, 'main.js'), 'utf8'), '// fake omnisearch main.js\n');
  assert.equal(fs.readFileSync(path.join(omDir, 'data.json'), 'utf8'), '{"keep":"mine"}\n', 'existing data.json is preserved');

  // Re-running is now a no-op.
  const rerunFetch = makeFakeFetch();
  const rerun = await deployVaultConfig(vault, { check: true, fetch: rerunFetch });
  assert.equal(rerun.status, 'ok', JSON.stringify(rerun));
  assert.deepEqual(rerunFetch.calls, []);
});

test('seeded settings and the startup script are never overwritten', async (t) => {
  const vault = tmpVault(t);
  const calDir = path.join(vault, '.obsidian', 'plugins', 'obsidian-custom-attachment-location');
  fs.mkdirSync(calDir, { recursive: true });
  fs.writeFileSync(path.join(calDir, 'data.json'), '{"mine":true}\n', 'utf8');
  const startupDest = path.join(vault, ...STARTUP_SCRIPT_DEST_REL.split('/'));
  fs.mkdirSync(path.dirname(startupDest), { recursive: true });
  fs.writeFileSync(startupDest, '// my edited startup script\n', 'utf8');

  const res = await deployVaultConfig(vault, { fetch: makeFakeFetch() });
  assert.equal(res.status, 'changed', JSON.stringify(res.errors));
  assert.equal(fs.readFileSync(path.join(calDir, 'data.json'), 'utf8'), '{"mine":true}\n');

  const ardhData = JSON.parse(fs.readFileSync(pluginFile(vault, 'advanced-rename-and-delete-handler', 'data.json'), 'utf8'));
  assert.equal(ardhData.shouldHandleRenames, true, 'missing seeded settings are still seeded');
  assert.equal(fs.readFileSync(startupDest, 'utf8'), '// my edited startup script\n');

  // Present (even diverged) seeded settings are not drift in check mode.
  const checked = await deployVaultConfig(vault, { check: true, fetch: makeFakeFetch() });
  assert.equal(checked.status, 'ok', JSON.stringify(checked));
});

test('Linter data.json is always enforced, including in check mode', async (t) => {
  const vault = tmpVault(t);
  await deployVaultConfig(vault, { fetch: makeFakeFetch() });
  fs.writeFileSync(pluginFile(vault, 'obsidian-linter', 'data.json'), '{"stale":true}\n', 'utf8');

  const checked = await deployVaultConfig(vault, { check: true, fetch: makeFakeFetch() });
  assert.equal(checked.status, 'drift');
  assert.ok(checked.drifts.includes('plugins/obsidian-linter/data.json'));
  assert.equal(fs.readFileSync(pluginFile(vault, 'obsidian-linter', 'data.json'), 'utf8'), '{"stale":true}\n', 'check mode writes nothing');

  const applied = await deployVaultConfig(vault, { fetch: makeFakeFetch() });
  assert.equal(applied.status, 'changed');
  assert.equal(fs.readFileSync(pluginFile(vault, 'obsidian-linter', 'data.json'), 'utf8'), fs.readFileSync(CANONICAL_RULES, 'utf8'));
});

test('a download failure names the plugin and URL, seeds the rest, and reports fail', async (t) => {
  const vault = tmpVault(t);
  const fakeFetch = makeFakeFetch({ failPlugin: 'notebook-navigator' });
  const res = await deployVaultConfig(vault, { fetch: fakeFetch });
  assert.equal(res.status, 'fail');
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].id, 'notebook-navigator');
  assert.match(res.errors[0].message, /notebook-navigator/);
  assert.match(res.errors[0].message, /https:\/\/github\.com\/johansan\/notebook-navigator\/releases\/latest\/download\//);
  assert.equal(fs.existsSync(pluginFile(vault, 'notebook-navigator', 'manifest.json')), false);
  // Everything else still seeded, and community-plugins.json still written.
  assert.equal(fs.existsSync(pluginFile(vault, 'obsidian-linter', 'manifest.json')), true);
  assert.equal(fs.existsSync(pluginFile(vault, 'fix-require-modules', 'manifest.json')), true);
  const community = JSON.parse(fs.readFileSync(path.join(vault, '.obsidian', 'community-plugins.json'), 'utf8'));
  assert.ok(community.includes('notebook-navigator'));
});

test('a thrown fetch error is reported the same way', async (t) => {
  const vault = tmpVault(t);
  const res = await deployVaultConfig(vault, { fetch: makeFakeFetch({ throwFor: ['obsidian-linter'] }) });
  assert.equal(res.status, 'fail');
  assert.equal(res.errors[0].id, 'obsidian-linter');
  assert.match(res.errors[0].message, /platers\/obsidian-linter\/releases\/latest\/download\//);
  assert.equal(fs.existsSync(pluginFile(vault, 'obsidian-linter', 'manifest.json')), false);
  assert.equal(fs.existsSync(pluginFile(vault, 'notebook-navigator', 'manifest.json')), true);
});

test('a downloaded manifest with the wrong id is refused and nothing is installed for that plugin', async (t) => {
  const vault = tmpVault(t);
  const fakeFetch = makeFakeFetch({ manifestIdFor: { 'advanced-rename-and-delete-handler': 'somebody-else' } });
  const res = await deployVaultConfig(vault, { fetch: fakeFetch });
  assert.equal(res.status, 'fail');
  assert.equal(res.errors[0].id, 'advanced-rename-and-delete-handler');
  assert.match(res.errors[0].message, /somebody-else/);
  assert.equal(fs.existsSync(pluginFile(vault, 'advanced-rename-and-delete-handler', 'manifest.json')), false);
  assert.equal(fs.existsSync(pluginFile(vault, 'advanced-rename-and-delete-handler', 'main.js')), false);
  assert.equal(fs.existsSync(pluginFile(vault, 'notebook-navigator', 'manifest.json')), true);
});

test('a missing required asset (main.js 404) installs nothing for that plugin', async (t) => {
  const vault = tmpVault(t);
  const fakeFetch = makeFakeFetch({ failPlugin: 'fix-require-modules', failAssets: ['main.js'], failStatus: 404 });
  const res = await deployVaultConfig(vault, { fetch: fakeFetch });
  assert.equal(res.status, 'fail');
  assert.equal(res.errors[0].id, 'fix-require-modules');
  assert.match(res.errors[0].message, /main\.js/);
  assert.equal(fs.existsSync(pluginFile(vault, 'fix-require-modules', 'manifest.json')), false);
  assert.equal(fs.existsSync(pluginFile(vault, 'fix-require-modules', 'main.js')), false);
});

test('every vault is treated the same (no special vault is refused or skipped)', async (t) => {
  const vault = tmpVault(t);
  const nested = path.join(vault, 'Anything');
  fs.mkdirSync(nested, { recursive: true });
  const res = await deployVaultConfig(nested, { fetch: makeFakeFetch() });
  assert.equal(res.status, 'changed', JSON.stringify(res.errors));
  assert.equal(fs.existsSync(pluginFile(nested, 'obsidian-linter', 'data.json')), true);
});

test('deployLinterRules reports missing, ok, diverged and vault-missing, and throws on a missing canonical file', async (t) => {
  const vault = tmpVault(t);
  assert.equal(deployLinterRules(path.join(vault, 'Ghost')).status, 'vault-missing');

  const missing = deployLinterRules(vault);
  assert.equal(missing.status, 'missing');
  assert.equal(fs.readFileSync(missing.targetPath, 'utf8'), fs.readFileSync(CANONICAL_RULES, 'utf8'));

  assert.equal(deployLinterRules(vault).status, 'ok');

  fs.writeFileSync(missing.targetPath, '{"stale":true}\n', 'utf8');
  assert.equal(deployLinterRules(vault, { check: true }).status, 'diverged');
  assert.equal(fs.readFileSync(missing.targetPath, 'utf8'), '{"stale":true}\n', 'check mode writes nothing');
  assert.equal(deployLinterRules(vault).status, 'diverged');
  assert.equal(fs.readFileSync(missing.targetPath, 'utf8'), fs.readFileSync(CANONICAL_RULES, 'utf8'));

  assert.throws(
    () => deployLinterRules(vault, { canonicalPath: path.join(vault, 'absent.json') }),
    /Canonical Linter data\.json missing/,
  );
});

test('a missing canonical rules file fails deploy instead of silently keeping a stale vault copy', async (t) => {
  const vault = tmpVault(t);
  await assert.rejects(
    () => deployVaultConfig(vault, { fetch: makeFakeFetch(), canonicalPath: path.join(vault, 'absent.json') }),
    /Canonical Linter data\.json missing/,
  );
});

test('a malformed app.json fails instead of being replaced', async (t) => {
  const vault = tmpVault(t);
  const obsDir = path.join(vault, '.obsidian');
  fs.mkdirSync(obsDir, { recursive: true });
  fs.writeFileSync(path.join(obsDir, 'app.json'), '{not json\n', 'utf8');
  await assert.rejects(
    () => deployVaultConfig(vault, { fetch: makeFakeFetch() }),
    /Cannot parse JSON in .*app\.json/,
  );
  assert.equal(fs.readFileSync(path.join(obsDir, 'app.json'), 'utf8'), '{not json\n', 'the malformed file is left untouched');
});

test('a malformed community-plugins.json fails instead of being replaced', async (t) => {
  const vault = tmpVault(t);
  const obsDir = path.join(vault, '.obsidian');
  fs.mkdirSync(obsDir, { recursive: true });
  fs.writeFileSync(path.join(obsDir, 'community-plugins.json'), '{not json\n', 'utf8');
  await assert.rejects(
    () => deployVaultConfig(vault, { fetch: makeFakeFetch() }),
    /Cannot parse JSON in .*community-plugins\.json/,
  );
  assert.equal(fs.readFileSync(path.join(obsDir, 'community-plugins.json'), 'utf8'), '{not json\n', 'the malformed file is left untouched');
});

test('startup script seeds at the vault own startupScriptPath under modulesRoot, never also at the default', async (t) => {
  const vault = tmpVault(t);
  const toolkitDir = path.join(vault, '.obsidian', 'plugins', 'fix-require-modules');
  fs.mkdirSync(toolkitDir, { recursive: true });
  fs.writeFileSync(
    path.join(toolkitDir, 'data.json'),
    `${JSON.stringify({ startupScriptPath: 'boot/update.js', modulesRoot: 'my-scripts' }, null, 2)}\n`,
    'utf8',
  );

  const checked = await deployVaultConfig(vault, { check: true, fetch: makeFakeFetch() });
  assert.ok(checked.drifts.includes('my-scripts/boot/update.js'), `custom startup dest drift: ${checked.drifts.join(', ')}`);
  assert.ok(!checked.drifts.includes(STARTUP_SCRIPT_DEST_REL), 'the default dest must not be seeded as a second copy');

  const res = await deployVaultConfig(vault, { fetch: makeFakeFetch() });
  assert.equal(res.status, 'changed', JSON.stringify(res.errors));
  assert.ok(res.changes.includes('my-scripts/boot/update.js'), `changes: ${res.changes.join(', ')}`);
  assert.equal(
    fs.readFileSync(path.join(vault, 'my-scripts', 'boot', 'update.js'), 'utf8'),
    fs.readFileSync(STARTUP_SCRIPT_SOURCE, 'utf8'),
  );
  assert.equal(
    fs.existsSync(path.join(vault, ...STARTUP_SCRIPT_DEST_REL.split('/'))),
    false,
    'no second copy at the seeded default destination',
  );
});

test('managed JSON: an unrelated app.json key survives deploy in the file style, and a second run is ok with zero writes', async (t) => {
  const vault = tmpVault(t);
  const obsDir = path.join(vault, '.obsidian');
  fs.mkdirSync(obsDir, { recursive: true });
  const appPath = path.join(obsDir, 'app.json');
  const communityPath = path.join(obsDir, 'community-plugins.json');
  const unrelated = { deep: [1, 2], label: 'keep-me' };
  // Obsidian-style managed files with a non-default style: 4-space
  // indent, no trailing newline (app.json), compact (community).
  fs.writeFileSync(
    appPath,
    JSON.stringify({ unrelatedSetting: unrelated, readableLineLength: false }, null, 4),
    'utf8',
  );
  fs.writeFileSync(communityPath, '["custom-other"]', 'utf8');

  const first = await deployVaultConfig(vault, { fetch: makeFakeFetch() });
  assert.equal(first.status, 'changed', JSON.stringify(first.errors));

  const appText = fs.readFileSync(appPath, 'utf8');
  const appJson = JSON.parse(appText);
  assert.deepEqual(appJson.unrelatedSetting, unrelated, 'unrelated app.json key (and its nested value) survives deploy');
  assert.deepEqual(Object.keys(appJson)[0], 'unrelatedSetting', 'unrelated keys keep their original position');
  assert.equal(appJson.readableLineLength, false);
  for (const [k, v] of Object.entries(B1_SAFE_APP_SETTINGS)) {
    assert.equal(appJson[k], v, `app.json.${k} mismatch`);
  }
  assert.ok(appText.startsWith('{\n    "unrelatedSetting"'), 'the existing 4-space indent style is kept when writing app.json');
  assert.equal(appText.endsWith('\n'), false, 'the existing absent trailing newline is kept when writing app.json');
  assert.deepEqual(
    JSON.parse(fs.readFileSync(communityPath, 'utf8')),
    ['custom-other', ...REQUIRED_COMMUNITY_PLUGINS],
    'community-plugins.json unions the configured ids after existing entries',
  );

  // Zero writes on later runs: bytes AND mtimes must not move, in check
  // mode or apply mode. Sentinel mtimes make a rewrite visible even if
  // the rewritten bytes happened to be identical.
  const watched = [appPath, communityPath, pluginFile(vault, 'obsidian-linter', 'data.json')];
  const sentinel = new Date('2001-02-03T04:05:06.000Z');
  for (const file of watched) fs.utimesSync(file, sentinel, sentinel);
  const before = watched.map((file) => ({ file, bytes: fs.readFileSync(file), mtimeMs: fs.statSync(file).mtimeMs }));

  const checkedFetch = makeFakeFetch();
  const checked = await deployVaultConfig(vault, { check: true, fetch: checkedFetch });
  assert.equal(checked.status, 'ok', JSON.stringify(checked));
  assert.deepEqual(checked.changes, []);
  assert.deepEqual(checked.drifts, []);
  assert.deepEqual(checkedFetch.calls, []);

  const secondFetch = makeFakeFetch();
  const second = await deployVaultConfig(vault, { fetch: secondFetch });
  assert.equal(second.status, 'ok', JSON.stringify(second));
  assert.deepEqual(second.changes, [], 'second run reports no changes');
  assert.deepEqual(second.drifts, []);
  assert.deepEqual(second.errors, []);
  assert.deepEqual(secondFetch.calls, [], 'second run downloads nothing');

  for (const { file, bytes, mtimeMs } of before) {
    assert.ok(fs.readFileSync(file).equals(bytes), `${path.basename(file)} bytes untouched by check + second run`);
    assert.equal(fs.statSync(file).mtimeMs, mtimeMs, `${path.basename(file)} not rewritten by check + second run (mtime unchanged)`);
  }
});

test('Linter data.json: formatting-only differences are ok and untouched; a value difference is replaced with the canonical bytes', async (t) => {
  const vault = tmpVault(t);
  await deployVaultConfig(vault, { fetch: makeFakeFetch() });
  const targetPath = pluginFile(vault, 'obsidian-linter', 'data.json');
  const canonical = JSON.parse(fs.readFileSync(CANONICAL_RULES, 'utf8'));

  // Same value, different bytes: compact single line, no trailing newline.
  const compact = JSON.stringify(canonical);
  assert.notEqual(compact, fs.readFileSync(CANONICAL_RULES, 'utf8'));
  fs.writeFileSync(targetPath, compact, 'utf8');

  const checked = await deployVaultConfig(vault, { check: true, fetch: makeFakeFetch() });
  assert.equal(checked.status, 'ok', JSON.stringify(checked));
  const applied = await deployVaultConfig(vault, { fetch: makeFakeFetch() });
  assert.equal(applied.status, 'ok', JSON.stringify(applied));
  assert.equal(fs.readFileSync(targetPath, 'utf8'), compact, 'formatting-only Linter copy is left byte-for-byte alone');

  // A diverged VALUE is still enforced wholesale with canonical bytes.
  fs.writeFileSync(targetPath, `${JSON.stringify({ ...canonical, staleExtraKey: true }, null, 2)}\n`, 'utf8');
  const divergedCheck = await deployVaultConfig(vault, { check: true, fetch: makeFakeFetch() });
  assert.equal(divergedCheck.status, 'drift');
  assert.ok(divergedCheck.drifts.includes('plugins/obsidian-linter/data.json'));
  const divergedApply = await deployVaultConfig(vault, { fetch: makeFakeFetch() });
  assert.equal(divergedApply.status, 'changed');
  assert.equal(fs.readFileSync(targetPath, 'utf8'), fs.readFileSync(CANONICAL_RULES, 'utf8'));
});

test('wrong-shaped app.json and community-plugins.json fail closed and are left untouched', async (t) => {
  const appVault = tmpVault(t);
  const appObsDir = path.join(appVault, '.obsidian');
  fs.mkdirSync(appObsDir, { recursive: true });
  fs.writeFileSync(path.join(appObsDir, 'app.json'), '["not-an-object"]', 'utf8');
  await assert.rejects(
    () => deployVaultConfig(appVault, { fetch: makeFakeFetch() }),
    /Cannot merge .*app\.json: expected a JSON object/,
  );
  assert.equal(fs.readFileSync(path.join(appObsDir, 'app.json'), 'utf8'), '["not-an-object"]');

  const communityVault = tmpVault(t);
  const communityObsDir = path.join(communityVault, '.obsidian');
  fs.mkdirSync(communityObsDir, { recursive: true });
  fs.writeFileSync(path.join(communityObsDir, 'community-plugins.json'), '{"not":"an array"}', 'utf8');
  await assert.rejects(
    () => deployVaultConfig(communityVault, { fetch: makeFakeFetch() }),
    /Cannot merge .*community-plugins\.json: expected a JSON array of plugin ids/,
  );
  assert.equal(fs.readFileSync(path.join(communityObsDir, 'community-plugins.json'), 'utf8'), '{"not":"an array"}');
});
