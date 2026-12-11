'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { tmpDir, cleanupDir, installFakeLinter } = require('../lib/test-helpers.cjs');
const configLib = require('../lib/config.cjs');
const obsLint = require('./obsidian-lint.cjs');
const LINT_CJS = path.join(__dirname, 'lint.cjs');
const OBS_LINT_CJS = path.join(__dirname, 'obsidian-lint.cjs');

test('lint.cjs fallback reads TARGET vault data.json instead of canonical rules when present', () => {
  const tmpVault = tmpDir('lint-target-data-');
  try {
    // Start from the canonical rules and customize filesToIgnore to ignore CustomIgnored.md
    installFakeLinter(tmpVault, {
      mutateData(data) {
        data.filesToIgnore = [
          ...(data.filesToIgnore || []),
          { label: 'custom', match: 'CustomIgnored\\.md$', flags: 'i' },
        ];
      },
    });

    const ignoredNote = path.join(tmpVault, 'CustomIgnored.md');
    fs.writeFileSync(ignoredNote, '# CustomIgnored\n\nTrailing spaces   \n', 'utf8');

    const r = spawnSync(process.execPath, [LINT_CJS, '--vault', tmpVault, '--check'], {
      encoding: 'utf8',
      env: { ...process.env, OBSIDIAN_VAULT: '' },
    });
    assert.equal(r.status, 0, `expected CustomIgnored.md to be ignored via target vault data.json, got: ${r.stdout}${r.stderr}`);
    assert.equal(fs.readFileSync(ignoredNote, 'utf8'), '# CustomIgnored\n\nTrailing spaces   \n');
  } finally {
    cleanupDir(tmpVault);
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

  // Platform-built vault path: the registered name is the path basename,
  // which is only "Notes" when the separators are the host's (a Windows
  // path string is one literal segment under POSIX basename).
  const vaultDir = path.join(os.tmpdir(), 'ovt-test-vaults', 'Notes');
  const obsJson = {
    cli: true,
    vaults: { abc: { path: vaultDir, ts: 1, open: true } },
  };

  const res = obsLint.lintVaultViaCli(vaultDir, ['NoteA.md', 'NoteB.md'], {
    cliPath: path.join(os.tmpdir(), 'ovt-fake', 'Obsidian.com'),
    obsExe: path.join(os.tmpdir(), 'ovt-fake', 'Obsidian.exe'),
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
  assert.equal(calls.some((c) => c[1] === 'vault=Notes' && c[2] === 'eval'), true);
});

test('obsidian-lint.cjs falls back cleanly to lint.cjs when vault is not registered in obsidian.json', () => {
  const tmpVault = tmpDir('obs-lint-fallback-');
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
    cleanupDir(tmpVault);
  }
});

test('obsidian-lint.cjs --hook works with OBSIDIAN_LINT_EXTRA_VAULTS for scratch hook verification', () => {
  const tmpVault = tmpDir('obs-lint-hook-scratch-');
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
    cleanupDir(tmpVault);
  }
});

test('config resolveVaultDir uses --vault, OBSIDIAN_VAULT, then the configured vault containing the target/cwd', () => {
  const root = path.join(os.tmpdir(), 'ovt-obsidian-lint-vaults');
  const elsewhere = path.join(os.tmpdir(), 'ovt-elsewhere');
  const notes = { folder: 'Notes', remoteVault: 'Notes', path: path.join(root, 'Notes') };
  const work = { folder: 'Work', remoteVault: 'Work', path: path.join(root, 'Work') };
  const cfg = { vaults: [notes, work] };

  assert.equal(configLib.resolveVaultDir('Notes', cfg), notes.path);
  assert.equal(configLib.resolveVaultDir('work', cfg), work.path);
  assert.equal(configLib.resolveVaultDir(path.join(elsewhere, 'Vault'), cfg), path.join(elsewhere, 'Vault'));
  assert.equal(configLib.resolveVaultDir(null, cfg, { env: { OBSIDIAN_VAULT: path.join(elsewhere, 'EnvVault') } }), path.join(elsewhere, 'EnvVault'));
  assert.equal(
    configLib.resolveVaultDir(null, cfg, { env: {}, targetPath: path.join(notes.path, 'sub', 'a.md'), cwd: elsewhere }),
    notes.path
  );
  assert.equal(configLib.resolveVaultDir(null, cfg, { env: {}, cwd: path.join(work.path, 'sub') }), work.path);
  assert.equal(configLib.resolveVaultDir(null, cfg, { env: {}, cwd: elsewhere }), null);
});

test('obsidian-lint.cjs strict parsing exits 2 on unknown flags', () => {
  const r = spawnSync(process.execPath, [OBS_LINT_CJS, '--bogus'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown option: --bogus/);
});
