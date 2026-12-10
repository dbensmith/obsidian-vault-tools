'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const obsLint = require('./obsidian-lint.cjs');
const LINT_CJS = path.join(__dirname, 'lint.cjs');
const OBS_LINT_CJS = path.join(__dirname, 'obsidian-lint.cjs');
const FAKE_LINTER_DIR = path.join(__dirname, 'fixtures', 'fake-linter');

function installFakeLinter(vaultDir) {
  const pluginDir = path.join(vaultDir, '.obsidian', 'plugins', 'obsidian-linter');
  fs.mkdirSync(pluginDir, { recursive: true });
  for (const name of ['main.js', 'manifest.json', 'styles.css']) {
    fs.copyFileSync(path.join(FAKE_LINTER_DIR, name), path.join(pluginDir, name));
  }
  return pluginDir;
}

test('lint.cjs fallback reads TARGET vault data.json instead of canonical rules when present', () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-target-data-'));
  try {
    const pluginDir = installFakeLinter(tmpVault);
    // Start from the canonical rules and customize filesToIgnore to ignore CustomIgnored.md
    const canonicalData = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', '..', 'rules', 'obsidian-linter', 'data.json'), 'utf8')
    );
    canonicalData.filesToIgnore = [
      ...(canonicalData.filesToIgnore || []),
      { label: 'custom', match: 'CustomIgnored\\.md$', flags: 'i' },
    ];
    fs.writeFileSync(path.join(pluginDir, 'data.json'), JSON.stringify(canonicalData, null, 2), 'utf8');

    const ignoredNote = path.join(tmpVault, 'CustomIgnored.md');
    fs.writeFileSync(ignoredNote, '# CustomIgnored\n\nTrailing spaces   \n', 'utf8');

    const r = spawnSync(process.execPath, [LINT_CJS, '--vault', tmpVault, '--check'], {
      encoding: 'utf8',
      env: { ...process.env, OBSIDIAN_VAULT: '' },
    });
    assert.equal(r.status, 0, `expected CustomIgnored.md to be ignored via target vault data.json, got: ${r.stdout}${r.stderr}`);
    assert.equal(fs.readFileSync(ignoredNote, 'utf8'), '# CustomIgnored\n\nTrailing spaces   \n');
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test('obsidian-lint.cjs lintVaultViaCli launches app minimized when not running, runs batched eval, and supports --check', () => {
  const calls = [];
  let launched = false;
  let versionCalls = 0;

  const mockRunCli = (cliPath, args) => {
    calls.push([cliPath, ...args]);
    assert.equal(launched, true, 'Obsidian.com must not be invoked before minimized launch');
    if (args[0] === 'version') {
      versionCalls++;
      return { status: 0, stdout: '1.15.1 (installer 1.15.1)', stderr: '', out: '1.15.1' };
    }
    const codeArg = args.find((a) => a.startsWith('code=')) || '';
    if (codeArg.includes('BrowserWindow')) {
      return { status: 0, stdout: '=> {"ok":true,"minimized":1,"total":1}', stderr: '', out: '' };
    }
    if (codeArg.includes('metadataCache.initialized')) {
      return { status: 0, stdout: '=> {"meta":true,"linter":true,"ver":"1.35.0"}', stderr: '', out: '' };
    }
    assert.match(codeArg, /const check=true;/);
    return {
      status: 0,
      stdout: '=> {"considered":2,"changed":["NoteA.md"],"diffs":{"NoteA.md":{"before":"# A  \\n","after":"# A\\n"}},"errors":[],"version":"1.35.0"}',
      stderr: '',
      out: '',
    };
  };

  const vaultDir = path.resolve('C:\\TestVaults\\Personal');
  const obsJson = {
    cli: true,
    vaults: { abc: { path: vaultDir, ts: 1, open: true } },
  };

  const res = obsLint.lintVaultViaCli(vaultDir, ['NoteA.md', 'NoteB.md'], {
    cliPath: 'C:\\Fake\\Obsidian.com',
    obsExe: 'C:\\Fake\\Obsidian.exe',
    obsJson,
    check: true,
    diff: true,
    isRunning: () => launched,
    runCli: mockRunCli,
    launchApp: () => { launched = true; },
    skipWin32Minimize: true,
    sleep: () => {},
    launchTimeoutMs: 50,
    readyTimeoutMs: 50,
    pollMs: 1,
  });

  assert.equal(res.fallback, false);
  assert.equal(launched, true);
  assert.equal(versionCalls >= 1, true);
  assert.equal(res.exitCode, 1);
  assert.equal(res.considered, 2);
  assert.deepEqual(res.changed, ['NoteA.md']);
  assert.equal(res.version, '1.35.0');
  assert.equal(calls.some((c) => c[1] === 'vault=Personal' && c[2] === 'eval'), true);
});

test('obsidian-lint.cjs falls back cleanly to lint.cjs when vault is not registered in obsidian.json', () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-lint-fallback-'));
  try {
    installFakeLinter(tmpVault);
    const notePath = path.join(tmpVault, 'FallbackNote.md');
    fs.writeFileSync(notePath, '# FallbackNote\n\nBody   \n', 'utf8');

    const r = spawnSync(process.execPath, [OBS_LINT_CJS, '--vault', tmpVault, '--quiet'], {
      encoding: 'utf8',
      env: { ...process.env, OBSIDIAN_VAULT: '', OBSIDIAN_JSON_PATH: path.join(tmpVault, 'missing-obsidian.json') },
    });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.match(fs.readFileSync(notePath, 'utf8'), /^---\ntitle: FallbackNote\n/);
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test('obsidian-lint.cjs --hook works with OBSIDIAN_LINT_EXTRA_VAULTS for scratch hook verification', () => {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-lint-hook-scratch-'));
  try {
    installFakeLinter(tmpVault);
    const notePath = path.join(tmpVault, 'Scratch.md');
    fs.writeFileSync(notePath, '# Scratch\n\nHello   \n', 'utf8');

    const r = spawnSync(process.execPath, [OBS_LINT_CJS, '--hook'], {
      input: JSON.stringify({ tool_input: { file_path: notePath } }),
      encoding: 'utf8',
      env: {
        ...process.env,
        OBSIDIAN_VAULT: '',
        OBSIDIAN_LINT_EXTRA_VAULTS: tmpVault,
        OBSIDIAN_LINT_BACKEND: 'headless',
      },
    });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.match(fs.readFileSync(notePath, 'utf8'), /^---\ntitle: Scratch\n/);
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

test('obsidian-lint.cjs resolveVaultDir uses --vault, OBSIDIAN_VAULT, then the configured vault containing the target/cwd', () => {
  const notes = { folder: 'Notes', remoteVault: 'Notes', path: path.resolve('C:\\Users\\user\\Obsidian\\Notes') };
  const work = { folder: 'Work', remoteVault: 'Work', path: path.resolve('C:\\Users\\user\\Obsidian\\Work') };
  const cfg = { vaults: [notes, work] };

  assert.equal(obsLint.resolveVaultDir('Notes', cfg), notes.path);
  assert.equal(obsLint.resolveVaultDir('work', cfg), work.path);
  assert.equal(obsLint.resolveVaultDir('C:\\Elsewhere\\Vault', cfg), path.resolve('C:\\Elsewhere\\Vault'));
  assert.equal(obsLint.resolveVaultDir(null, cfg, { env: { OBSIDIAN_VAULT: 'C:\\Env\\Vault' } }), path.resolve('C:\\Env\\Vault'));
  assert.equal(
    obsLint.resolveVaultDir(null, cfg, { env: {}, targetPath: path.join(notes.path, 'sub', 'a.md'), cwd: 'C:\\elsewhere' }),
    notes.path
  );
  assert.equal(obsLint.resolveVaultDir(null, cfg, { env: {}, cwd: path.join(work.path, 'sub') }), work.path);
  assert.equal(obsLint.resolveVaultDir(null, cfg, { env: {}, cwd: 'C:\\elsewhere' }), null);
});
