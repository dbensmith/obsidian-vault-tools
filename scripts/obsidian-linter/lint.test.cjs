'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LINT_CJS = path.join(__dirname, 'lint.cjs');
const FAKE_LINTER_DIR = path.join(__dirname, 'fixtures', 'fake-linter');
const {
  findVaultForPath,
  resolveTargetVault,
  extractHookFilePath,
  formatTimestampsWithLinter,
} = require('./lint.cjs');

// The real Obsidian Linter bundle is installed per vault by Obsidian; tests seed
// the fixture plugin (same plugin surface) into the temporary vault.
function installFakeLinter(vaultDir, mutateData) {
  const pluginDir = path.join(vaultDir, '.obsidian', 'plugins', 'obsidian-linter');
  fs.mkdirSync(pluginDir, { recursive: true });
  for (const name of ['main.js', 'manifest.json', 'styles.css']) {
    fs.copyFileSync(path.join(FAKE_LINTER_DIR, name), path.join(pluginDir, name));
  }
  if (mutateData) {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'rules', 'obsidian-linter', 'data.json'), 'utf8'));
    mutateData(data);
    fs.writeFileSync(path.join(pluginDir, 'data.json'), JSON.stringify(data, null, 2), 'utf8');
  }
  return pluginDir;
}

const cleanEnv = { ...process.env, OBSIDIAN_VAULT: '', OBSIDIAN_LINT_EXTRA_VAULTS: '' };

test('lint.cjs --vault lints a vault using its own plugin, with canonical rules as data.json fallback', () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-ext-vault-'));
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
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test('lint.cjs fails with exit 2 and a clear message when the vault has no Linter plugin main.js', () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-no-plugin-'));
  try {
    const notePath = path.join(tmpVault, 'Note.md');
    fs.writeFileSync(notePath, '# Note\n\nBody   \n', 'utf8');
    const r = spawnSync(process.execPath, [LINT_CJS, '--vault', tmpVault], { encoding: 'utf8', env: cleanEnv });
    assert.equal(r.status, 2, `expected exit 2, got: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /main\.js not found/);
    assert.equal(fs.readFileSync(notePath, 'utf8'), '# Note\n\nBody   \n');
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test('lint.cjs --hook lints target .md inside --vault and ignores files outside configured vaults', () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-hook-vault-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-outside-'));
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
    fs.rmSync(tmpVault, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('helper functions: findVaultForPath, resolveTargetVault, extractHookFilePath, and formatTimestampsWithLinter', () => {
  const v1 = path.resolve('/tmp/vaults/Notes');
  const v2 = path.resolve('/tmp/vaults/Work');
  assert.equal(findVaultForPath(path.join(v2, 'sub', 'a.md'), [v1, v2]), v2);
  assert.equal(findVaultForPath(path.resolve('/tmp/other/a.md'), [v1, v2]), null);

  // --vault wins, then OBSIDIAN_VAULT, then a configured vault containing the
  // target path, then the one containing the cwd.
  assert.equal(resolveTargetVault({ vaultArg: '/tmp/vaults/Other', targets: [path.join(v1, 'a.md')], vaults: [v1, v2], env: {} }), path.resolve('/tmp/vaults/Other'));
  assert.equal(resolveTargetVault({ targets: [path.join(v1, 'a.md')], vaults: [v1, v2], env: { OBSIDIAN_VAULT: '/tmp/vaults/EnvVault' } }), path.resolve('/tmp/vaults/EnvVault'));
  assert.equal(resolveTargetVault({ targets: ['relative-in-cwd.md'], cwd: path.join(v2, 'sub'), vaults: [v1, v2], env: {} }), v2);
  assert.equal(resolveTargetVault({ targets: [path.resolve('/tmp/elsewhere/a.md')], cwd: '/tmp/elsewhere', vaults: [v1, v2], env: {} }), null);

  assert.equal(extractHookFilePath({ tool_input: { file_path: 'a.md' } }), 'a.md');
  assert.equal(extractHookFilePath({ tool_input: { Path: 'b.md' } }), 'b.md');
  assert.equal(extractHookFilePath({ tool_input: { command: 'echo hi' } }), undefined);

  const formatted = formatTimestampsWithLinter(['2026-04-25T23:21:37Z']);
  assert.equal(formatted.length, 1);
  assert.match(formatted[0].formatted, /^2026-04-25T\d{2}:21:37[+-]\d{2}:\d{2}$/);
  assert.equal(formatted[0].epochMs, Date.parse('2026-04-25T23:21:37Z'));
});
