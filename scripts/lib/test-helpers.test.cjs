'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  tmpDir, cleanupDir, withTmpDir, fakeHomeOpts, writeNote, makeVault,
  installFakeLinter, installThrowingLinter, recordingRun, fakeRunBatch, collectLogs, opRef,
  readJson, writeJson, FAKE_LINTER_DIR,
} = require('./test-helpers.cjs');

describe('tmpDir / cleanupDir / withTmpDir', () => {
  it('tmpDir creates a directory; cleanupDir removes it', () => {
    const dir = tmpDir('helpers-tmp-');
    try {
      assert.ok(fs.existsSync(dir));
      assert.ok(path.basename(dir).startsWith('helpers-tmp-'));
    } finally { cleanupDir(dir); }
    assert.equal(fs.existsSync(dir), false);
  });

  it('withTmpDir cleans up after sync and async callbacks', async () => {
    let seenSync = null;
    const value = await withTmpDir('helpers-with-', (dir) => { seenSync = dir; return 41; });
    assert.equal(value, 41);
    assert.equal(fs.existsSync(seenSync), false);

    let seenAsync = null;
    await withTmpDir((dir) => { seenAsync = dir; });
    assert.equal(fs.existsSync(seenAsync), false);
  });

  it('withTmpDir cleans up when the callback throws', async () => {
    let seen = null;
    await assert.rejects(
      withTmpDir('helpers-throw-', (dir) => { seen = dir; throw new Error('boom'); }),
      /boom/,
    );
    assert.equal(fs.existsSync(seen), false);
  });
});

describe('fakeHomeOpts', () => {
  it('supplies homedir, a fake node path, the agent-hook script, and existsSync', () => {
    const home = '/home/user/fake-home';
    const opts = fakeHomeOpts(home);
    assert.equal(opts.homedir, home);
    assert.equal(opts.existsSync('/anything'), true);
    assert.ok(opts.nodePath.endsWith(process.platform === 'win32' ? 'node.exe' : 'bin/node'));
    assert.ok(String(opts.scriptPath).endsWith(path.join('hooks', 'agent-hook.cjs')));
    assert.equal(fs.existsSync(opts.scriptPath), true);
  });

  it('lets extra override individual keys', () => {
    const opts = fakeHomeOpts('/home/user', { nodePath: '/custom/node', check: true });
    assert.equal(opts.nodePath, '/custom/node');
    assert.equal(opts.check, true);
  });
});

describe('writeNote / makeVault', () => {
  it('writeNote creates nested notes with optional mtime and returns the path', async () => {
    await withTmpDir('helpers-note-', (dir) => {
      const abs = writeNote(dir, 'sub/Note.md', '# Hi\n', 1700000000000);
      assert.equal(abs, path.join(dir, 'sub', 'Note.md'));
      assert.equal(fs.readFileSync(abs, 'utf8'), '# Hi\n');
      assert.equal(Math.round(fs.statSync(abs).mtimeMs), 1700000000000);
      const plain = writeNote(dir, 'Plain.md');
      assert.equal(fs.readFileSync(plain, 'utf8'), '# Note\n\nBody\n');
    });
  });

  it('makeVault creates the directory and returns the config shape with overrides', async () => {
    await withTmpDir('helpers-vault-', (dir) => {
      const vault = makeVault(dir, 'Notes');
      assert.deepEqual(vault, {
        folder: 'Notes',
        remoteVault: 'Notes',
        path: path.join(dir, 'Notes'),
        sync: { mode: 'bidirectional', configs: ['app', 'community-plugin', 'community-plugin-data'] },
      });
      assert.ok(fs.existsSync(vault.path));
      const custom = makeVault(dir, 'Work', { remoteVault: 'Work Remote', sync: { mode: 'pull-only' } });
      assert.equal(custom.remoteVault, 'Work Remote');
      assert.equal(custom.sync.mode, 'pull-only');
      assert.deepEqual(custom.sync.configs, ['app', 'community-plugin', 'community-plugin-data']);
    });
  });
});

describe('installFakeLinter', () => {
  it('copies the fixture bundle into the vault plugin dir', async () => {
    await withTmpDir('helpers-linter-', (dir) => {
      const vault = path.join(dir, 'Vault');
      const pluginDir = installFakeLinter(vault);
      assert.equal(pluginDir, path.join(vault, '.obsidian', 'plugins', 'obsidian-linter'));
      for (const name of ['main.js', 'manifest.json', 'styles.css']) {
        assert.equal(
          fs.readFileSync(path.join(pluginDir, name), 'utf8'),
          fs.readFileSync(path.join(FAKE_LINTER_DIR, name), 'utf8'),
        );
      }
    });
  });

  it('installThrowingLinter patches runLinterFile to throw for the named file only', async () => {
    await withTmpDir('helpers-throwing-', (dir) => {
      const pluginDir = installThrowingLinter(dir, { file: 'Broken.md', message: 'YAML parse error: custom' });
      const main = fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8');
      assert.ok(main.includes('file.path === "Broken.md"'), 'guard keys on the named vault-relative path');
      assert.ok(main.includes('YAML parse error: custom'));
      // The rest of the fixture bundle is untouched.
      assert.ok(main.includes('async loadSettings()'));
      assert.ok(main.includes('shouldIgnoreFile(file)'));
    });
  });

  it('supports mutateData writing the canonical rules as data.json', async () => {
    await withTmpDir('helpers-linter-', (dir) => {
      const pluginDir = installFakeLinter(dir, {
        mutateData: (data) => { data.__testMarker = 'yes'; },
      });
      const data = JSON.parse(fs.readFileSync(path.join(pluginDir, 'data.json'), 'utf8'));
      assert.equal(data.__testMarker, 'yes');
    });
  });
});

describe('recordingRun', () => {
  it('records [cmd, ...args] and delegates to a function handler', () => {
    const { run, calls } = recordingRun((cmd, args) => ({ status: 0, out: `${cmd}:${args.join(',')}` }));
    assert.equal(run('ob', ['sync']).out, 'ob:sync');
    assert.deepEqual(calls, [['ob', 'sync']]);
  });

  it('returns a plain-object handler spec and a default success', () => {
    const specRun = recordingRun({ status: 3, out: 'spec' });
    assert.deepEqual(specRun.run('x', []), { status: 3, out: 'spec' });
    assert.deepEqual(specRun.calls, [['x']]);
    const def = recordingRun();
    assert.equal(def.run('x', ['a']).status, 0);
    assert.deepEqual(def.calls, [['x', 'a']]);
  });

  it('propagates handler throws after recording', () => {
    const { run, calls } = recordingRun(() => { throw new Error('runner boom'); });
    assert.throws(() => run('x', []), /runner boom/);
    assert.deepEqual(calls, [['x']]);
  });
});

describe('fakeRunBatch / opRef', () => {
  const emailRef = opRef('<vault>', '<item>', 'username');
  const passRef = opRef('<vault>', '<item>', 'password');

  function envFile(dir, entries) {
    const file = path.join(dir, 'batch.env');
    fs.writeFileSync(file, `${entries.map(([k, v]) => `${k}=${v}`).join('\n')}\n`, 'utf8');
    return file;
  }

  it('opRef builds placeholder references', () => {
    assert.equal(emailRef, 'op://<vault>/<item>/username');
  });

  it('resolves byRef from the temp env file and records the call', async () => {
    await withTmpDir('helpers-batch-', (dir) => {
      const calls = [];
      const runBatch = fakeRunBatch({ byRef: { [passRef]: 'resolved-pass' }, calls });
      const tmpFile = envFile(dir, [['OBSIDIAN_PASSWORD', passRef], ['OBSIDIAN_EMAIL', emailRef]]);
      const result = runBatch(tmpFile, ['OBSIDIAN_PASSWORD', 'OBSIDIAN_EMAIL']);
      assert.equal(result.status, 0);
      assert.deepEqual(JSON.parse(result.out), { OBSIDIAN_PASSWORD: 'resolved-pass', OBSIDIAN_EMAIL: null });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].names, ['OBSIDIAN_PASSWORD', 'OBSIDIAN_EMAIL']);
      assert.ok(calls[0].content.includes(passRef));
    });
  });

  it('resolves byName references and direct values, with overrides winning', async () => {
    await withTmpDir('helpers-batch-', (dir) => {
      const runBatch = fakeRunBatch({
        byRef: { [passRef]: 'by-ref' },
        byName: { OBSIDIAN_EMAIL: 'direct-mail', OBSIDIAN_MFA: passRef },
        overrides: { OBSIDIAN_PASSWORD: 'override-wins' },
      });
      const tmpFile = envFile(dir, [['OBSIDIAN_PASSWORD', passRef]]);
      const result = runBatch(tmpFile, ['OBSIDIAN_PASSWORD', 'OBSIDIAN_EMAIL', 'OBSIDIAN_MFA', 'UNSET']);
      assert.deepEqual(JSON.parse(result.out), {
        OBSIDIAN_PASSWORD: 'override-wins',
        OBSIDIAN_EMAIL: 'direct-mail',
        OBSIDIAN_MFA: 'by-ref',
        UNSET: null,
      });
    });
  });
});

describe('collectLogs / readJson / writeJson', () => {
  it('collectLogs captures log and error lines together', () => {
    const c = collectLogs();
    c.log('one');
    c.error('two');
    assert.deepEqual(c.lines, ['one', 'two']);
    assert.equal(c.text(), 'one\ntwo');
  });

  it('writeJson/readJson round-trip in the shared serialized form', async () => {
    await withTmpDir('helpers-json-', (dir) => {
      const file = path.join(dir, 'deep', 'data.json');
      writeJson(file, { vaults: [] });
      assert.equal(fs.readFileSync(file, 'utf8'), '{\n  "vaults": []\n}\n');
      assert.deepEqual(readJson(file), { vaults: [] });
    });
  });
});
