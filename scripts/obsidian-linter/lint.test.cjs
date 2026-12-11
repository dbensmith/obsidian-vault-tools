'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  tmpDir, cleanupDir, installFakeLinter, writeNote,
} = require('../lib/test-helpers.cjs');
const configLib = require('../lib/config.cjs');
const { collectTargetFiles } = require('../lib/vault-files.cjs');
const { extractHookFilePaths } = require('../lib/hook-payload.cjs');
const { formatTimestampsWithLinter } = require('./lint.cjs');

const LINT_CJS = path.join(__dirname, 'lint.cjs');

const cleanEnv = { ...process.env, OBSIDIAN_VAULT: '', OBSIDIAN_LINT_EXTRA_VAULTS: '' };

test('lint.cjs --vault lints a vault using its own plugin, with canonical rules as data.json fallback', () => {
  const tmpVault = tmpDir('lint-ext-vault-');
  try {
    // Plugin bundle present, but no data.json in the vault: settings must fall
    // back to this repo's rules/obsidian-linter/data.json.
    installFakeLinter(tmpVault);
    const notePath = path.join(tmpVault, 'Sample Note.md');
    fs.writeFileSync(notePath, '# Sample Note\n\nBody text   \n', 'utf8');

    const r1 = spawnSync(process.execPath, [LINT_CJS, '--vault', tmpVault], { encoding: 'utf8', env: cleanEnv });
    assert.equal(r1.status, 0, `lint failed: ${r1.stdout}${r1.stderr}`);

    const content = fs.readFileSync(notePath, 'utf8');
    assert.match(content, /^---\ntitle: Sample Note\n/);
    assert.match(content, /updated: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}"/);

    // Bumping mtime by +1 hour must NOT trigger a rewrite
    const futureSec = Math.floor(Date.now() / 1000) + 3600;
    fs.utimesSync(notePath, futureSec, futureSec);

    const r2 = spawnSync(process.execPath, [LINT_CJS, '--vault', tmpVault, '--check'], { encoding: 'utf8', env: cleanEnv });
    assert.equal(r2.status, 0, `expected 0 changes after mtime drift, got: ${r2.stdout}${r2.stderr}`);
  } finally {
    cleanupDir(tmpVault);
  }
});

test('lint.cjs fails with exit 2 and a clear message when the vault has no Linter plugin main.js', () => {
  const tmpVault = tmpDir('lint-no-plugin-');
  try {
    const notePath = path.join(tmpVault, 'Note.md');
    fs.writeFileSync(notePath, '# Note\n\nBody   \n', 'utf8');
    const r = spawnSync(process.execPath, [LINT_CJS, '--vault', tmpVault], { encoding: 'utf8', env: cleanEnv });
    assert.equal(r.status, 2, `expected exit 2, got: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /main\.js not found/);
    assert.equal(fs.readFileSync(notePath, 'utf8'), '# Note\n\nBody   \n');
  } finally {
    cleanupDir(tmpVault);
  }
});

test('lint.cjs --hook lints target .md inside --vault and ignores files outside configured vaults', () => {
  const tmpVault = tmpDir('lint-hook-vault-');
  const outsideDir = tmpDir('lint-outside-');
  try {
    installFakeLinter(tmpVault);
    const inVaultNote = path.join(tmpVault, 'HookNote.md');
    fs.writeFileSync(inVaultNote, '# HookNote\n\nHello  \n', 'utf8');

    const rIn = spawnSync(process.execPath, [LINT_CJS, '--hook', '--vault', tmpVault], {
      input: JSON.stringify({ tool_input: { file_path: inVaultNote } }),
      encoding: 'utf8',
      env: cleanEnv,
    });
    assert.equal(rIn.status, 0, rIn.stderr);
    assert.match(fs.readFileSync(inVaultNote, 'utf8'), /^---\ntitle: HookNote\n/);

    // Multi-file payloads lint every .md path, not just the first.
    const secondNote = path.join(tmpVault, 'HookNote2.md');
    fs.writeFileSync(secondNote, '# HookNote2\n\nHello  \n', 'utf8');
    const rMulti = spawnSync(process.execPath, [LINT_CJS, '--hook', '--vault', tmpVault], {
      input: JSON.stringify({
        tool_input: { file_path: inVaultNote },
        toolInput: { filePath: secondNote },
      }),
      encoding: 'utf8',
      env: cleanEnv,
    });
    assert.equal(rMulti.status, 0, rMulti.stderr);
    assert.match(fs.readFileSync(secondNote, 'utf8'), /^---\ntitle: HookNote2\n/);

    // Outside any configured vault: must exit 0 and leave file untouched
    const outsideNote = path.join(outsideDir, 'Outside.md');
    fs.writeFileSync(outsideNote, '# Unchanged\n', 'utf8');
    const rOut = spawnSync(process.execPath, [LINT_CJS, '--hook'], {
      input: JSON.stringify({ tool_input: { file_path: outsideNote } }),
      encoding: 'utf8',
      env: cleanEnv,
    });
    assert.equal(rOut.status, 0, rOut.stderr);
    assert.equal(fs.readFileSync(outsideNote, 'utf8'), '# Unchanged\n');

    // Sweep mode with --vault lints recently modified .md files
    const sweepNote = path.join(tmpVault, 'SweepNote.md');
    fs.writeFileSync(sweepNote, '# SweepNote\n\nSwept  \n', 'utf8');
    const rSweep = spawnSync(process.execPath, [LINT_CJS, '--hook', '--sweep', '--vault', tmpVault], {
      input: JSON.stringify({ cwd: tmpVault }),
      encoding: 'utf8',
      env: cleanEnv,
    });
    assert.equal(rSweep.status, 0, rSweep.stderr);
    assert.match(fs.readFileSync(sweepNote, 'utf8'), /^---\ntitle: SweepNote\n/);
  } finally {
    cleanupDir(tmpVault);
    cleanupDir(outsideDir);
  }
});

test('lint.cjs --json prints the machine result and strict parsing exits 2 on bad flags', () => {
  const tmpVault = tmpDir('lint-json-');
  try {
    installFakeLinter(tmpVault);
    writeNote(tmpVault, 'JsonNote.md', '# JsonNote\n\nBody   \n');

    const r = spawnSync(process.execPath, [LINT_CJS, '--vault', tmpVault, '--check', '--json'], {
      encoding: 'utf8',
      env: cleanEnv,
    });
    assert.equal(r.status, 1, `expected check-changes exit 1, got ${r.status}: ${r.stdout}${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.considered, 1);
    assert.deepEqual(parsed.changed, ['JsonNote.md']);
    assert.deepEqual(parsed.errors, []);

    const badFlag = spawnSync(process.execPath, [LINT_CJS, '--bogus'], { encoding: 'utf8', env: cleanEnv });
    assert.equal(badFlag.status, 2);
    assert.match(badFlag.stderr, /unknown option: --bogus/);

    const missingValue = spawnSync(process.execPath, [LINT_CJS, '--vault'], { encoding: 'utf8', env: cleanEnv });
    assert.equal(missingValue.status, 2);
    assert.match(missingValue.stderr, /--vault requires a value/);
  } finally {
    cleanupDir(tmpVault);
  }
});

test('helper functions: config findVaultForPath/resolveVaultDir, extractHookFilePaths, formatTimestampsWithLinter', () => {
  const v1 = path.resolve('/tmp/vaults/Notes');
  const v2 = path.resolve('/tmp/vaults/Work');
  const cfg = {
    vaults: [
      { folder: 'Notes', remoteVault: 'Notes', path: v1 },
      { folder: 'Work', remoteVault: 'Work', path: v2 },
    ],
  };
  assert.equal(configLib.findVaultForPath(path.join(v2, 'sub', 'a.md'), [v1, v2]), v2);
  assert.equal(configLib.findVaultForPath(path.resolve('/tmp/other/a.md'), [v1, v2]), null);

  // --vault wins, then OBSIDIAN_VAULT, then a configured vault containing the
  // target path, then the one containing the cwd.
  assert.equal(
    configLib.resolveVaultDir('/tmp/vaults/Other', cfg, { targetPath: path.join(v1, 'a.md'), env: {} }),
    path.resolve('/tmp/vaults/Other'),
  );
  assert.equal(
    configLib.resolveVaultDir(null, cfg, { targetPath: path.join(v1, 'a.md'), env: { OBSIDIAN_VAULT: '/tmp/vaults/EnvVault' } }),
    path.resolve('/tmp/vaults/EnvVault'),
  );
  assert.equal(
    configLib.resolveVaultDir(null, cfg, { targetPath: 'relative-in-cwd.md', cwd: path.join(v2, 'sub'), env: {} }),
    v2,
  );
  assert.equal(
    configLib.resolveVaultDir(null, cfg, { targetPath: path.resolve('/tmp/elsewhere/a.md'), cwd: '/tmp/elsewhere', env: {} }),
    null,
  );

  assert.deepEqual(extractHookFilePaths({ tool_input: { file_path: 'a.md' } }), ['a.md']);
  assert.deepEqual(extractHookFilePaths({ tool_input: { Path: 'b.md' } }), ['b.md']);
  assert.deepEqual(extractHookFilePaths({ toolInput: { filePath: 'c.md' } }), ['c.md']);
  assert.deepEqual(extractHookFilePaths({ tool_input: { command: 'echo hi' } }), []);

  const formatted = formatTimestampsWithLinter(['2026-04-25T23:21:37Z']);
  assert.equal(formatted.length, 1);
  assert.match(formatted[0].formatted, /^2026-04-25T\d{2}:21:37[+-]\d{2}:\d{2}$/);
  assert.equal(formatted[0].epochMs, Date.parse('2026-04-25T23:21:37Z'));
});

test('collectTargetFiles resolves relative targets cwd-first and dedupes', () => {
  const root = tmpDir('lint-collect-');
  try {
    const vault = path.join(root, 'vault');
    const cwd = path.join(root, 'cwd');
    fs.mkdirSync(vault, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const cwdNote = writeNote(cwd, 'Shared.md', '# Cwd\n');
    writeNote(vault, 'Shared.md', '# Vault\n');

    assert.deepEqual(collectTargetFiles(vault, ['Shared.md'], { cwd }), [cwdNote]);
    assert.deepEqual(collectTargetFiles(vault, ['Shared.md', 'Shared.md'], { cwd }), [cwdNote]);
    // Vault-relative fallback when the cwd path does not exist.
    const vaultOnly = writeNote(vault, 'OnlyVault.md', '# Only\n');
    assert.deepEqual(collectTargetFiles(vault, ['OnlyVault.md'], { cwd }), [vaultOnly]);
  } finally {
    cleanupDir(root);
  }
});
