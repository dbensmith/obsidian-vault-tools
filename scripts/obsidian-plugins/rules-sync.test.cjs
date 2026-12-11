'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, cleanupDir } = require('../lib/test-helpers.cjs');
const { checkLinterRulesSync, syncLinterRules } = require('./rules-sync.cjs');
const { LINTER_DATA_REL } = require('./deploy.cjs');

test('rules-sync pushes the canonical data.json to EVERY configured vault', async () => {
  const tmp = tmpDir('rules-sync-');
  try {
    const notes = path.join(tmp, 'Notes');
    const work = path.join(tmp, 'Work');
    const archive = path.join(tmp, 'Archive');
    for (const dir of [notes, work, archive]) {
      fs.mkdirSync(path.join(dir, path.dirname(LINTER_DATA_REL)), { recursive: true });
    }

    const canonicalFile = path.join(tmp, 'canonical-data.json');
    const canonical = '{"lintOnFileChange":true,"ruleConfigs":{}}\n';
    const diverged = '{"lintOnFileChange":false,"ruleConfigs":{}}\n';
    fs.writeFileSync(canonicalFile, canonical, 'utf8');
    fs.writeFileSync(path.join(notes, LINTER_DATA_REL), diverged, 'utf8');
    fs.writeFileSync(path.join(work, LINTER_DATA_REL), canonical, 'utf8');
    // Archive has no data.json yet (missing, not diverged)

    const cfg = {
      vaults: [
        { folder: 'Notes', path: notes },
        { folder: 'Work', path: work },
        { folder: 'Archive', path: archive },
      ],
    };

    const chk = checkLinterRulesSync(cfg, { canonicalPath: canonicalFile });
    assert.deepEqual(
      chk.results.map((r) => [r.folder, r.status]),
      [['Notes', 'diverged'], ['Work', 'ok'], ['Archive', 'missing']]
    );

    const res = await syncLinterRules(cfg, { canonicalPath: canonicalFile });

    assert.equal(res.status, 'changed');
    assert.deepEqual(res.diverged, ['Notes']);
    assert.deepEqual(res.missing, ['Archive']);
    assert.deepEqual(res.pushed, ['Archive', 'Notes']);
    assert.equal(fs.readFileSync(path.join(notes, LINTER_DATA_REL), 'utf8'), canonical);
    assert.equal(fs.readFileSync(path.join(work, LINTER_DATA_REL), 'utf8'), canonical);
    assert.equal(fs.readFileSync(path.join(archive, LINTER_DATA_REL), 'utf8'), canonical);
  } finally {
    cleanupDir(tmp);
  }
});

test('rules-sync --check reports drift without writing, and defaults to the repo canonical rules', async () => {
  const tmp = tmpDir('rules-sync-');
  try {
    const vault = path.join(tmp, 'Notes');
    fs.mkdirSync(path.join(vault, path.dirname(LINTER_DATA_REL)), { recursive: true });
    fs.writeFileSync(path.join(vault, LINTER_DATA_REL), '{"stale":true}\n', 'utf8');

    const cfg = { vaults: [{ folder: 'Notes', path: vault }] };
    const res = await syncLinterRules(cfg, { check: true });
    assert.equal(res.status, 'drift');
    assert.deepEqual(res.diverged, ['Notes']);
    assert.deepEqual(res.pushed, []);
    assert.equal(fs.readFileSync(path.join(vault, LINTER_DATA_REL), 'utf8'), '{"stale":true}\n');
    // Default canonical path is this repo's tracked rules file
    assert.match(res.canonicalPath, /rules[/\\]obsidian-linter[/\\]data\.json$/);
  } finally {
    cleanupDir(tmp);
  }
});

test('rules-sync treats formatting-only Linter differences as ok and never rewrites them', async () => {
  const tmp = tmpDir('rules-sync-format-');
  try {
    const vault = path.join(tmp, 'Notes');
    fs.mkdirSync(path.join(vault, path.dirname(LINTER_DATA_REL)), { recursive: true });

    const canonicalFile = path.join(tmp, 'canonical-data.json');
    const canonical = '{"a":1,"b":{"x":1,"y":2}}\n';
    // Same value as canonical, different bytes: 4-space indent, keys
    // reordered at both levels, no trailing newline.
    const vaultCopy = JSON.stringify({ b: { y: 2, x: 1 }, a: 1 }, null, 4);
    fs.writeFileSync(canonicalFile, canonical, 'utf8');
    fs.writeFileSync(path.join(vault, LINTER_DATA_REL), vaultCopy, 'utf8');

    const cfg = { vaults: [{ folder: 'Notes', path: vault }] };
    const chk = checkLinterRulesSync(cfg, { canonicalPath: canonicalFile });
    assert.deepEqual(chk.results.map((r) => [r.folder, r.status]), [['Notes', 'ok']]);

    const res = await syncLinterRules(cfg, { canonicalPath: canonicalFile });
    assert.equal(res.status, 'ok');
    assert.deepEqual(res.diverged, []);
    assert.deepEqual(res.missing, []);
    assert.deepEqual(res.pushed, []);
    assert.equal(
      fs.readFileSync(path.join(vault, LINTER_DATA_REL), 'utf8'),
      vaultCopy,
      'push mode leaves a value-equal (formatting-only) copy byte-for-byte alone',
    );
  } finally {
    cleanupDir(tmp);
  }
});

test('rules-sync reports vault-missing and throws on a missing canonical file', async () => {
  const tmp = tmpDir('rules-sync-missing-');
  try {
    const cfg = { vaults: [{ folder: 'Ghost', path: path.join(tmp, 'Ghost') }] };
    const res = await syncLinterRules(cfg, { check: true });
    assert.deepEqual(res.vaultMissing, ['Ghost']);
    assert.equal(res.status, 'drift');
    assert.throws(
      () => checkLinterRulesSync(cfg, { canonicalPath: path.join(tmp, 'absent.json') }),
      /Canonical Linter data\.json missing/,
    );
  } finally {
    cleanupDir(tmp);
  }
});
