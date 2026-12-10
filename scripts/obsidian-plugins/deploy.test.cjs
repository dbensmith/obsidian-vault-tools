'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  REQUIRED_COMMUNITY_PLUGINS,
  B1_SAFE_APP_SETTINGS,
  verifyPinnedPlugins,
  deployVaultConfig,
} = require('./deploy.cjs');

const FAKE_LINTER_DIR = path.join(__dirname, '..', 'obsidian-linter', 'fixtures', 'fake-linter');
const CANONICAL_RULES = path.join(__dirname, '..', '..', 'rules', 'obsidian-linter', 'data.json');

test('verifyPinnedPlugins validates all recorded SHA-256 checksums', () => {
  const checksums = verifyPinnedPlugins();
  assert.equal(checksums['obsidian-custom-attachment-location'].version, '17.4.1');
  assert.equal(checksums['advanced-rename-and-delete-handler'].version, '3.5.2');
  assert.equal(checksums['notebook-navigator'].version, '3.5.1');
});

test('deployVaultConfig deploys Linter rules + B1-safe plugins and settings idempotently', () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-vault-'));
  try {
    // Pre-existing unrelated app.json key and community plugin must be preserved
    const obsDir = path.join(tmpVault, '.obsidian');
    fs.mkdirSync(obsDir, { recursive: true });
    fs.writeFileSync(path.join(obsDir, 'app.json'), '{"readableLineLength":false}\n', 'utf8');
    fs.writeFileSync(path.join(obsDir, 'community-plugins.json'), '["custom-other"]\n', 'utf8');

    // Check mode reports drift without writing
    const checkRes = deployVaultConfig(tmpVault, { check: true });
    assert.equal(checkRes.status, 'drift');
    assert.ok(checkRes.drifts.length > 0);
    assert.equal(fs.existsSync(path.join(obsDir, 'plugins', 'obsidian-linter', 'data.json')), false);

    // Apply mode deploys all plugins & settings
    const applyRes = deployVaultConfig(tmpVault);
    assert.equal(applyRes.status, 'changed');

    const community = JSON.parse(fs.readFileSync(path.join(obsDir, 'community-plugins.json'), 'utf8'));
    assert.ok(community.includes('custom-other'));
    for (const id of REQUIRED_COMMUNITY_PLUGINS) {
      assert.ok(community.includes(id), `missing plugin ${id} in community-plugins.json`);
    }
    // Bundled plugins are copied for the pinned three. Obsidian Linter's bundle is
    // installed per vault by Obsidian itself, so only its canonical data.json is deployed.
    for (const id of ['obsidian-custom-attachment-location', 'advanced-rename-and-delete-handler', 'notebook-navigator']) {
      assert.ok(fs.existsSync(path.join(obsDir, 'plugins', id, 'main.js')), `missing ${id}/main.js`);
      assert.ok(fs.existsSync(path.join(obsDir, 'plugins', id, 'manifest.json')), `missing ${id}/manifest.json`);
      assert.ok(fs.existsSync(path.join(obsDir, 'plugins', id, 'styles.css')), `missing ${id}/styles.css`);
    }
    assert.equal(fs.existsSync(path.join(obsDir, 'plugins', 'obsidian-linter', 'main.js')), false);

    const appJson = JSON.parse(fs.readFileSync(path.join(obsDir, 'app.json'), 'utf8'));
    assert.equal(appJson.readableLineLength, false);
    for (const [k, v] of Object.entries(B1_SAFE_APP_SETTINGS)) {
      assert.equal(appJson[k], v, `app.json.${k} mismatch`);
    }

    const ardhData = JSON.parse(
      fs.readFileSync(path.join(obsDir, 'plugins', 'advanced-rename-and-delete-handler', 'data.json'), 'utf8')
    );
    assert.equal(ardhData.shouldHandleRenames, true);
    assert.equal(ardhData.shouldHandleDeletions, false);
    assert.equal(ardhData.shouldRenameAttachmentFolder, true);

    const calData = JSON.parse(
      fs.readFileSync(path.join(obsDir, 'plugins', 'obsidian-custom-attachment-location', 'data.json'), 'utf8')
    );
    assert.equal(calData.attachmentFolderPath, './attachments/{{noteFileName}}');

    // Canonical Linter rules are deployed verbatim
    assert.equal(
      fs.readFileSync(path.join(obsDir, 'plugins', 'obsidian-linter', 'data.json'), 'utf8'),
      fs.readFileSync(CANONICAL_RULES, 'utf8')
    );
    const linterData = JSON.parse(
      fs.readFileSync(path.join(obsDir, 'plugins', 'obsidian-linter', 'data.json'), 'utf8')
    );
    assert.equal(linterData.ruleConfigs['yaml-timestamp']['date-modified-source-of-truth'], 'user or Linter edits');
    assert.equal(linterData.lintOnFileChange, true);

    // Second run is a no-op
    const rerunRes = deployVaultConfig(tmpVault);
    assert.equal(rerunRes.status, 'ok');
    assert.equal(rerunRes.changes.length, 0);
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test('deployVaultConfig copies a Linter bundle when a source directory is supplied', () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-vault-linter-'));
  try {
    const res = deployVaultConfig(tmpVault, { linterDir: FAKE_LINTER_DIR });
    assert.equal(res.status, 'changed');
    const pluginDir = path.join(tmpVault, '.obsidian', 'plugins', 'obsidian-linter');
    assert.equal(fs.existsSync(path.join(pluginDir, 'main.js')), true);
    assert.equal(fs.existsSync(path.join(pluginDir, 'manifest.json')), true);
    // data.json still comes from the canonical rules, not the bundle directory
    assert.equal(
      fs.readFileSync(path.join(pluginDir, 'data.json'), 'utf8'),
      fs.readFileSync(CANONICAL_RULES, 'utf8')
    );
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test('deployVaultConfig treats every vault the same (no special vault is refused or skipped)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-vault-any-'));
  try {
    const vault = path.join(tmp, 'Anything');
    fs.mkdirSync(vault, { recursive: true });
    const res = deployVaultConfig(vault, { linterDir: FAKE_LINTER_DIR });
    assert.equal(res.status, 'changed');
    assert.equal(fs.existsSync(path.join(vault, '.obsidian', 'plugins', 'obsidian-linter', 'data.json')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
