'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig, mergeConfig, expandHome, resolveRootPath, requireVaults, NO_VAULTS_MESSAGE } = require('./config.cjs');

describe('config merge (tracked + local)', () => {
  const tracked = {
    role: 'auto',
    root: '~/Obsidian',
    deviceName: '{hostname} (headless)',
    defaults: { mode: 'bidirectional', conflictStrategy: 'merge', fileTypes: ['image'], configs: ['app'], excludedFolders: [] },
    vaults: [],
  };

  it('top-level keys replace and defaults merge shallowly', () => {
    const merged = mergeConfig(tracked, {
      root: '~/Elsewhere',
      defaults: { mode: 'pull-only' },
      vaults: [{ folder: 'Notes', remoteVault: 'Notes' }],
    });
    assert.equal(merged.root, '~/Elsewhere');
    assert.equal(merged.role, 'auto');
    assert.deepEqual(merged.defaults, {
      mode: 'pull-only', conflictStrategy: 'merge', fileTypes: ['image'], configs: ['app'], excludedFolders: [],
    });
    assert.deepEqual(merged.vaults, [{ folder: 'Notes', remoteVault: 'Notes' }]);
  });

  it('missing local file means no vaults and localConfigPresent=false', () => {
    const cfg = loadConfig({ tracked, local: null, homedir: 'C:\\Users\\user', hostname: 'test-host' });
    assert.deepEqual(cfg.vaults, []);
    assert.equal(cfg.localConfigPresent, false);
  });

  it('loads tracked + local files from disk and resolves vault paths', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-tools-config-'));
    try {
      const trackedFile = path.join(tmp, 'config', 'sync.config.json');
      const localFile = path.join(tmp, 'config', 'sync.config.local.json');
      fs.mkdirSync(path.dirname(trackedFile), { recursive: true });
      fs.writeFileSync(trackedFile, JSON.stringify(tracked), 'utf8');
      fs.writeFileSync(localFile, JSON.stringify({
        vaults: [
          { folder: 'Notes', remoteVault: 'Notes' },
          { folder: 'Work', remoteVault: 'Work', sync: { mode: 'pull-only' } },
        ],
      }), 'utf8');
      const cfg = loadConfig({ configFile: trackedFile, localConfigFile: localFile, homedir: 'C:\\Users\\user', hostname: 'my-host' });
      assert.equal(cfg.localConfigPresent, true);
      assert.equal(cfg.deviceName, 'my-host (headless)');
      assert.equal(cfg.rootPath, path.resolve('C:\\Users\\user\\Obsidian'));
      assert.deepEqual(cfg.vaults.map((v) => v.path), [
        path.resolve('C:\\Users\\user\\Obsidian\\Notes'),
        path.resolve('C:\\Users\\user\\Obsidian\\Work'),
      ]);
      assert.equal(cfg.vaults[0].sync.mode, 'bidirectional');
      assert.equal(cfg.vaults[1].sync.mode, 'pull-only');
      assert.equal(cfg.vaults[1].sync.conflictStrategy, 'merge');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('drops legacy secrets / e2eePassword keys from merged config', () => {
    const merged = mergeConfig({ ...tracked, secrets: { x: 'y' } }, {
      vaults: [{ folder: 'Notes', remoteVault: 'Notes', e2eePassword: 'op://<vault>/<item>/password' }],
    });
    assert.equal(merged.secrets, undefined);
    assert.equal(merged.vaults[0].e2eePassword, undefined);
  });
});

describe('~ expansion and root resolution', () => {
  it('expands a leading ~ with the home directory', () => {
    assert.equal(expandHome('~', { homedir: 'C:\\Users\\user' }), 'C:\\Users\\user');
    assert.equal(expandHome('~/Obsidian', { homedir: 'C:\\Users\\user' }), path.join('C:\\Users\\user', 'Obsidian'));
    assert.equal(expandHome('~\\Obsidian', { homedir: '/home/user' }), path.join('/home/user', 'Obsidian'));
    assert.equal(expandHome('/elsewhere', { homedir: 'C:\\Users\\user' }), '/elsewhere');
  });

  it('resolves relative roots against the repo root and defaults to ~/Obsidian', () => {
    assert.equal(
      resolveRootPath('vaults', { repoRoot: 'C:\\repo', homedir: 'C:\\Users\\user' }),
      path.resolve('C:\\repo\\vaults')
    );
    assert.equal(
      resolveRootPath(undefined, { repoRoot: 'C:\\repo', homedir: 'C:\\Users\\user' }),
      path.resolve('C:\\Users\\user\\Obsidian')
    );
    assert.equal(
      resolveRootPath('~/Obsidian', { repoRoot: 'C:\\repo', homedir: 'C:\\Users\\user' }),
      path.resolve('C:\\Users\\user\\Obsidian')
    );
  });
});

describe('requireVaults', () => {
  it('throws a message naming the local config file and its example', () => {
    assert.throws(() => requireVaults({ vaults: [] }), (err) => {
      assert.equal(err.message, NO_VAULTS_MESSAGE);
      assert.match(err.message, /config\/sync\.config\.local\.json/);
      assert.match(err.message, /config\/sync\.config\.local\.example\.json/);
      return true;
    });
    assert.doesNotThrow(() => requireVaults({ vaults: [{ folder: 'Notes' }] }));
  });
});

describe('vault helpers', () => {
  const lib = require('./config.cjs');
  const root = path.resolve(os.tmpdir(), 'ovt-vaults');
  const cfg = {
    vaults: [
      { folder: 'Notes', remoteVault: 'Notes Remote', path: path.join(root, 'Notes') },
      { folder: 'Work', remoteVault: 'Work', path: path.join(root, 'Work') },
      { folder: 'Inner', remoteVault: 'Inner', path: path.join(root, 'Work', 'Inner') },
    ],
  };

  it('vaultPaths lists every configured vault plus deduplicated extras', () => {
    const extra = path.join(root, 'Scratch');
    const env = { OBSIDIAN_LINT_EXTRA_VAULTS: [extra, path.join(root, 'Notes')].join(path.delimiter) };
    assert.deepEqual(lib.vaultPaths(cfg, { env }), [...cfg.vaults.map((v) => v.path), extra]);
    assert.deepEqual(lib.vaultPaths(null, { env: {} }), []);
  });

  it('findVaultForPath picks the innermost vault and ignores look-alike siblings', () => {
    const paths = lib.vaultPaths(cfg, { env: {} });
    assert.equal(lib.findVaultForPath(path.join(root, 'Work', 'Inner', 'a.md'), paths), path.join(root, 'Work', 'Inner'));
    assert.equal(lib.findVaultForPath(path.join(root, 'Work', 'a.md'), paths), path.join(root, 'Work'));
    assert.equal(lib.findVaultForPath(path.join(root, 'Workshop', 'a.md'), paths), null);
    assert.equal(lib.findVaultForPath(path.join(root, 'Notes', '..notes', 'a.md'), paths), path.join(root, 'Notes'));
    assert.equal(lib.findVaultForPath(null, paths), null);
  });

  it('findVaultForPath ignores case on Windows only', () => {
    const upper = path.join(root.toUpperCase(), 'NOTES', 'a.md');
    const expected = process.platform === 'win32' ? path.join(root, 'Notes') : null;
    assert.equal(lib.findVaultForPath(upper, lib.vaultPaths(cfg, { env: {} })), expected);
  });

  it('findVaultByName matches folder, remote name or path basename, case-insensitively', () => {
    assert.equal(lib.findVaultByName(cfg, 'notes').folder, 'Notes');
    assert.equal(lib.findVaultByName(cfg, 'NOTES REMOTE').folder, 'Notes');
    assert.equal(lib.findVaultByName(cfg, 'inner').folder, 'Inner');
    assert.equal(lib.findVaultByName(cfg, 'missing'), null);
    assert.equal(lib.findVaultByName({ vaults: [] }, 'Notes'), null);
  });

  it('loadConfig accepts any number of vaults, including bare folder strings', () => {
    const many = Array.from({ length: 7 }, (_, i) => (i % 2 ? `Vault${i}` : { folder: `Vault${i}` }));
    const loaded = loadConfig({ tracked: { root: root, vaults: [] }, local: { vaults: many } });
    assert.equal(loaded.vaults.length, 7);
    assert.deepEqual(loaded.vaults.map((v) => v.path), many.map((_, i) => path.join(root, `Vault${i}`)));
  });

  it('loadVaultPaths never throws on an unreadable config', () => {
    assert.deepEqual(lib.loadVaultPaths({ configFile: path.join(root, 'missing.json'), env: {} }), []);
  });
});
