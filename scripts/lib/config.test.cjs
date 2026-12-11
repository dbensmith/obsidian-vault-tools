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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-tools-config-'));
    try {
      const trackedFile = path.join(tmp, 'sync.config.json');
      fs.writeFileSync(trackedFile, JSON.stringify(tracked), 'utf8');
      const cfg = loadConfig({
        configFile: trackedFile,
        localConfigFile: path.join(tmp, 'sync.config.local.json'),
        homedir: path.join(tmp, 'home'),
        hostname: 'test-host',
      });
      assert.deepEqual(cfg.vaults, []);
      assert.equal(cfg.localConfigPresent, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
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
      const fakeHome = path.join(tmp, 'home');
      const cfg = loadConfig({ configFile: trackedFile, localConfigFile: localFile, homedir: fakeHome, hostname: 'my-host' });
      assert.equal(cfg.localConfigPresent, true);
      assert.equal(cfg.deviceName, 'my-host (headless)');
      assert.equal(cfg.rootPath, path.join(fakeHome, 'Obsidian'));
      assert.deepEqual(cfg.vaults.map((v) => v.path), [
        path.join(fakeHome, 'Obsidian', 'Notes'),
        path.join(fakeHome, 'Obsidian', 'Work'),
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
    const fakeHome = path.join(os.tmpdir(), 'ovt-expand-home');
    assert.equal(expandHome('~', { homedir: fakeHome }), fakeHome);
    assert.equal(expandHome('~/Obsidian', { homedir: fakeHome }), path.join(fakeHome, 'Obsidian'));
    assert.equal(expandHome('~\\Obsidian', { homedir: '/home/user' }), path.join('/home/user', 'Obsidian'));
    assert.equal(expandHome('/elsewhere', { homedir: fakeHome }), '/elsewhere');
  });

  it('resolves relative roots against the repo root and defaults to ~/Obsidian', () => {
    const repoRoot = path.join(os.tmpdir(), 'ovt-repo-root');
    const fakeHome = path.join(os.tmpdir(), 'ovt-home-user');
    assert.equal(
      resolveRootPath('vaults', { repoRoot, homedir: fakeHome }),
      path.join(repoRoot, 'vaults')
    );
    assert.equal(
      resolveRootPath(undefined, { repoRoot, homedir: fakeHome }),
      path.join(fakeHome, 'Obsidian')
    );
    assert.equal(
      resolveRootPath('~/Obsidian', { repoRoot, homedir: fakeHome }),
      path.join(fakeHome, 'Obsidian')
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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-tools-config-'));
    try {
      const trackedFile = path.join(tmp, 'sync.config.json');
      const localFile = path.join(tmp, 'sync.config.local.json');
      fs.writeFileSync(trackedFile, JSON.stringify({ root, vaults: [] }), 'utf8');
      fs.writeFileSync(localFile, JSON.stringify({ vaults: many }), 'utf8');
      const loaded = loadConfig({ configFile: trackedFile, localConfigFile: localFile });
      assert.equal(loaded.vaults.length, 7);
      assert.deepEqual(loaded.vaults.map((v) => v.path), many.map((_, i) => path.join(root, `Vault${i}`)));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('loadVaultPaths never throws on an unreadable config', () => {
    assert.deepEqual(lib.loadVaultPaths({ configFile: path.join(root, 'missing.json'), env: {} }), []);
  });
});

describe('homeDirOf / appConfigDir (wave-1 additions)', () => {
  const cfgLib = require('./config.cjs');

  it('homeDirOf accepts only homedir (string or function), never homeDir/home aliases', () => {
    const os = require('node:os');
    assert.equal(cfgLib.homeDirOf({ homedir: '/home/user' }), '/home/user');
    assert.equal(cfgLib.homeDirOf({ homedir: () => '/home/user' }), '/home/user');
    assert.equal(cfgLib.homeDirOf({}), os.homedir());
    assert.equal(cfgLib.homeDirOf({ homeDir: '/home/user' }), os.homedir(), 'homeDir is not an alias');
    assert.equal(cfgLib.homeDirOf({ home: '/home/user' }), os.homedir(), 'home is not an alias');
  });

  it('toPosixPath joins segments with forward slashes', () => {
    assert.equal(cfgLib.toPosixPath(path.join('a', 'b c.md')), 'a/b c.md');
    assert.equal(cfgLib.toPosixPath('plain.md'), 'plain.md');
  });

  it('appConfigDir follows platform conventions', () => {
    assert.equal(
      cfgLib.appConfigDir({ platform: 'win32', env: { APPDATA: 'C:\\Users\\user\\AppData\\Roaming' }, homedir: 'C:\\Users\\user' }),
      'C:\\Users\\user\\AppData\\Roaming\\obsidian',
    );
    assert.equal(
      cfgLib.appConfigDir({ platform: 'win32', env: {}, homedir: 'C:\\Users\\user' }),
      'C:\\Users\\user\\AppData\\Roaming\\obsidian',
    );
    assert.equal(
      cfgLib.appConfigDir({ platform: 'darwin', env: {}, homedir: '/Users/user' }),
      '/Users/user/Library/Application Support/obsidian',
    );
    assert.equal(
      cfgLib.appConfigDir({ platform: 'linux', env: { XDG_CONFIG_HOME: '/xdg' }, homedir: '/home/user' }),
      '/xdg/obsidian',
    );
    assert.equal(
      cfgLib.appConfigDir({ platform: 'linux', env: { XDG_CONFIG_HOME: '  ' }, homedir: '/home/user' }),
      '/home/user/.config/obsidian',
    );
  });
});

describe('loadConfigSafe / vaultKey / script constants (wave-3 additions)', () => {
  const cfgLib = require('./config.cjs');

  it('loadConfigSafe returns the loaded config when readable', async () => {
    const { withTmpDir } = require('./test-helpers.cjs');
    await withTmpDir('config-safe-', (root) => {
      fs.writeFileSync(path.join(root, 'tracked.json'), JSON.stringify({ vaults: [{ folder: 'Notes' }] }), 'utf8');
      const cfg = cfgLib.loadConfigSafe({
        configFile: path.join(root, 'tracked.json'),
        localConfigFile: path.join(root, 'local.json'),
        homedir: '/home/user',
        hostname: 'test-host',
        repoRoot: root,
      });
      assert.equal(cfg.vaults[0].folder, 'Notes');
    });
  });

  it('loadConfigSafe never throws: a bad config yields the defaults stub with hostname substituted', async () => {
    const { withTmpDir } = require('./test-helpers.cjs');
    await withTmpDir('config-safe-', (root) => {
      const cfg = cfgLib.loadConfigSafe({
        configFile: path.join(root, 'missing-tracked.json'),
        localConfigFile: path.join(root, 'missing-local.json'),
        homedir: '/home/user',
        hostname: 'test-host',
        repoRoot: root,
      });
      assert.deepEqual(cfg.vaults, []);
      assert.deepEqual(cfg.defaults, {});
      assert.equal(cfg.role, 'auto');
      assert.equal(cfg.root, cfgLib.DEFAULT_ROOT);
      assert.equal(cfg.deviceName, 'test-host (headless)');
      assert.equal(cfg.localConfigPresent, false);
      assert.ok(cfg.rootPath.endsWith(path.join('home', 'user', 'Obsidian')) || cfg.rootPath.includes('Obsidian'));
    });
  });

  it('vaultKey prefers folder, then remoteVault, then the path basename', () => {
    assert.equal(cfgLib.vaultKey({ folder: 'Notes', remoteVault: 'Remote', path: '/x/Other' }), 'Notes');
    assert.equal(cfgLib.vaultKey({ remoteVault: 'Remote', path: '/x/Other' }), 'Remote');
    assert.equal(cfgLib.vaultKey({ path: '/x/Other' }), path.basename('/x/Other'));
    assert.equal(cfgLib.vaultKey({}), '');
    assert.equal(cfgLib.vaultKey(null), '');
  });

  it('single-sources the 1Password install URL, plugin id, and script paths', () => {
    assert.equal(cfgLib.OP_INSTALL_URL, 'https://developer.1password.com/docs/cli/get-started/');
    assert.equal(cfgLib.LINTER_PLUGIN_ID, 'obsidian-linter');
    assert.equal(cfgLib.SCRIPT_PATHS, undefined, 'the SCRIPT_PATHS alias is gone; the four constants are the API');
    assert.ok(cfgLib.AGENT_HOOK_SCRIPT.endsWith(path.join('scripts', 'hooks', 'agent-hook.cjs')));
    assert.ok(cfgLib.OBSIDIAN_LINT_SCRIPT.endsWith(path.join('scripts', 'obsidian-linter', 'obsidian-lint.cjs')));
    assert.ok(cfgLib.LINTER_HEADLESS_SCRIPT.endsWith(path.join('scripts', 'obsidian-linter', 'lint.cjs')));
    assert.ok(cfgLib.LINT_THEN_SYNC_SCRIPT.endsWith(path.join('scripts', 'headless', 'lint-then-sync.cjs')));
  });

  it('pins config/sync.config.json root to the one DEFAULT_ROOT constant', () => {
    assert.equal(cfgLib.DEFAULT_ROOT, '~/Obsidian');
    const tracked = JSON.parse(fs.readFileSync(path.join(cfgLib.REPO_ROOT, 'config', 'sync.config.json'), 'utf8'));
    assert.equal(tracked.root, cfgLib.DEFAULT_ROOT);
  });

  it('trimmedEnvValue is the one blank-env trimmer', () => {
    assert.equal(cfgLib.trimmedEnvValue({ X: '  /xdg  ' }, 'X'), '/xdg');
    assert.equal(cfgLib.trimmedEnvValue({ X: '   ' }, 'X'), null);
    assert.equal(cfgLib.trimmedEnvValue({}, 'X'), null);
    assert.equal(cfgLib.trimmedEnvValue({ X: 42 }, 'X'), null);
    assert.equal(cfgLib.trimmedEnvValue(null, 'X'), null);
  });

  it('machineBaseDir selects per-machine bases (trimmed env, injectable platform/homedir)', () => {
    const win = { platform: 'win32', env: {}, homedir: 'C:\\Users\\user' };
    assert.equal(cfgLib.machineBaseDir('roaming', win), 'C:\\Users\\user\\AppData\\Roaming');
    assert.equal(
      cfgLib.machineBaseDir('roaming', { ...win, env: { APPDATA: ' D:\\AppData ' } }),
      'D:\\AppData',
    );
    assert.equal(cfgLib.machineBaseDir('state', win), 'C:\\Users\\user\\AppData\\Local');
    assert.equal(cfgLib.machineBaseDir('cache', { ...win, env: { LOCALAPPDATA: '  ' } }), 'C:\\Users\\user\\AppData\\Local');
    assert.equal(cfgLib.machineBaseDir('data', win), 'C:\\Users\\user\\AppData\\Local');
    // XDG_DATA_HOME wins on every platform for the data kind (mise rule).
    assert.equal(cfgLib.machineBaseDir('data', { ...win, env: { XDG_DATA_HOME: '/xdg-data' } }), '/xdg-data');

    const linux = { platform: 'linux', env: {}, homedir: '/home/user' };
    assert.equal(cfgLib.machineBaseDir('config', linux), '/home/user/.config');
    assert.equal(cfgLib.machineBaseDir('roaming', linux), '/home/user/.config');
    assert.equal(cfgLib.machineBaseDir('config', { ...linux, env: { XDG_CONFIG_HOME: ' /xdg ' } }), '/xdg');
    assert.equal(cfgLib.machineBaseDir('state', linux), '/home/user/.local/state');
    assert.equal(cfgLib.machineBaseDir('state', { ...linux, env: { XDG_STATE_HOME: '/xdg-state' } }), '/xdg-state');
    assert.equal(cfgLib.machineBaseDir('data', linux), '/home/user/.local/share');
    assert.equal(cfgLib.machineBaseDir('cache', linux), '/home/user/.cache');
    assert.equal(cfgLib.machineBaseDir('cache', { ...linux, env: { XDG_CACHE_HOME: '/xdg-cache' } }), '/xdg-cache');
    assert.equal(
      cfgLib.machineBaseDir('config', { ...linux, env: { XDG_CONFIG_HOME: '   ' } }),
      '/home/user/.config',
    );
    assert.throws(() => cfgLib.machineBaseDir('bogus', linux), /unknown machine base dir kind/);
  });
});

describe('resolveMachineRole (wave-1 addition)', () => {
  const cfgLib = require('./config.cjs');

  it('defaults to desktop on Windows/macOS and headless on GUI-less Linux', () => {
    assert.equal(cfgLib.resolveMachineRole({ role: 'auto' }, { platform: 'win32', env: {} }), 'desktop');
    assert.equal(cfgLib.resolveMachineRole({ role: 'auto' }, { platform: 'darwin', env: {} }), 'desktop');
    assert.equal(cfgLib.resolveMachineRole({ role: 'auto' }, { platform: 'linux', env: {} }), 'headless');
    assert.equal(cfgLib.resolveMachineRole({ role: 'auto' }, { platform: 'linux', env: { DISPLAY: ':0' } }), 'desktop');
  });

  it('precedence: explicit role > OBSIDIAN_MACHINE_ROLE > cfg.role > auto-detect', () => {
    assert.equal(
      cfgLib.resolveMachineRole({ role: 'desktop' }, { role: 'headless', platform: 'win32', env: { OBSIDIAN_MACHINE_ROLE: 'desktop' } }),
      'headless',
    );
    assert.equal(
      cfgLib.resolveMachineRole({ role: 'desktop' }, { platform: 'win32', env: { OBSIDIAN_MACHINE_ROLE: 'headless' } }),
      'headless',
    );
    assert.equal(
      cfgLib.resolveMachineRole({ role: 'headless' }, { platform: 'win32', env: {} }),
      'headless',
    );
    // A null/undefined explicit role (setup run without --role) and
    // a blank env value both mean "not set" and fall through.
    assert.equal(
      cfgLib.resolveMachineRole({ role: 'headless' }, { role: null, platform: 'win32', env: { OBSIDIAN_MACHINE_ROLE: '   ' } }),
      'headless',
    );
  });

  it('invalid explicit role or env value throws a usage error instead of falling through', () => {
    const { UsageError } = require('./cli.cjs');
    assert.throws(
      () => cfgLib.resolveMachineRole({ role: 'desktop' }, { role: 'bogus', platform: 'win32', env: {} }),
      (err) => err instanceof UsageError && err.isUsageError && /invalid role "bogus"/.test(err.message),
    );
    assert.throws(
      () => cfgLib.resolveMachineRole({ role: 'desktop' }, { role: '', platform: 'win32', env: {} }),
      /invalid role/,
    );
    assert.throws(
      () => cfgLib.resolveMachineRole({ role: 'desktop' }, { platform: 'win32', env: { OBSIDIAN_MACHINE_ROLE: 'bogus' } }),
      (err) => err instanceof UsageError && /invalid OBSIDIAN_MACHINE_ROLE "bogus"/.test(err.message),
    );
  });

  it('ignores the legacy watchdog local.json role lookup (opts.local / opts.localPath)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-tools-role-'));
    try {
      const localFile = path.join(tmp, 'local.json');
      fs.writeFileSync(localFile, JSON.stringify({ role: 'headless' }), 'utf8');
      // Neither the file nor the legacy object option outranks cfg.role any more.
      assert.equal(
        cfgLib.resolveMachineRole({ role: 'desktop' }, { platform: 'win32', env: {}, localPath: localFile }),
        'desktop',
      );
      assert.equal(
        cfgLib.resolveMachineRole({ role: 'desktop' }, { platform: 'win32', env: {}, local: { role: 'headless' } }),
        'desktop',
      );
      assert.equal(cfgLib.defaultLocalRoleFile, undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('resolveVaultDir and tiered findVaultByName (wave-1 additions)', () => {
  const cfgLib = require('./config.cjs');
  const root = path.resolve(os.tmpdir(), 'ovt-resolve-vault');
  const notes = { folder: 'Notes', remoteVault: 'Notes Remote', path: path.join(root, 'Notes') };
  const work = { folder: 'Work', remoteVault: 'Work', path: path.join(root, 'Work') };
  const cfg = { rootPath: root, vaults: [notes, work] };

  it('resolveVaultDir uses --vault by configured name (folder/remote, case-insensitive)', () => {
    assert.equal(cfgLib.resolveVaultDir('Notes', cfg), notes.path);
    assert.equal(cfgLib.resolveVaultDir('work', cfg), work.path);
    assert.equal(cfgLib.resolveVaultDir('NOTES REMOTE', cfg), notes.path);
  });

  it('resolveVaultDir expands ~ for adhoc --vault paths against the injected home', () => {
    assert.equal(
      cfgLib.resolveVaultDir('~/Elsewhere', cfg, { env: {}, homedir: '/home/user' }),
      path.resolve('/home/user/Elsewhere'),
    );
    assert.equal(
      cfgLib.resolveVaultDir(path.join(root, 'Adhoc'), cfg, { env: {} }),
      path.join(root, 'Adhoc'),
    );
  });

  it('OBSIDIAN_VAULT is a single-vault override with ~ expanded, behind --vault only', () => {
    assert.equal(
      cfgLib.resolveVaultDir(null, cfg, { env: { OBSIDIAN_VAULT: '~/EnvVault' }, homedir: '/home/user', targetPath: path.join(work.path, 'a.md') }),
      path.resolve('/home/user/EnvVault'),
    );
    assert.equal(
      cfgLib.resolveVaultDir('Notes', cfg, { env: { OBSIDIAN_VAULT: path.join(root, 'EnvVault') } }),
      notes.path,
    );
  });

  it('falls back to the configured vault containing targetPath, then cwd, else null', () => {
    assert.equal(
      cfgLib.resolveVaultDir(null, cfg, { env: {}, targetPath: path.join(notes.path, 'sub', 'a.md'), cwd: path.join(root, 'nowhere') }),
      notes.path,
    );
    assert.equal(
      cfgLib.resolveVaultDir(null, cfg, { env: {}, cwd: path.join(work.path, 'sub') }),
      work.path,
    );
    assert.equal(cfgLib.resolveVaultDir(null, cfg, { env: {}, cwd: path.join(root, 'nowhere') }), null);
    // Relative targets resolve against the injected cwd.
    assert.equal(
      cfgLib.resolveVaultDir(null, cfg, { env: {}, targetPath: 'a.md', cwd: path.join(notes.path, 'sub') }),
      notes.path,
    );
  });

  it('findVaultByName tiers exact folder above another vault\'s remote name', () => {
    const colliding = {
      vaults: [
        { folder: 'Other', remoteVault: 'Notes', path: path.join(root, 'Other') },
        { folder: 'Notes', remoteVault: 'Other Remote', path: path.join(root, 'Notes') },
      ],
    };
    assert.equal(cfgLib.findVaultByName(colliding, 'Notes').folder, 'Notes');
    assert.equal(cfgLib.findVaultByName(colliding, 'notes').folder, 'Notes');
  });

  it('loadHookVaultPaths unions OBSIDIAN_VAULT (expanded) with configured and extra vaults', () => {
    const scratch = path.join(root, 'Scratch');
    const extra = path.join(root, 'Extra');
    const env = {
      OBSIDIAN_VAULT: '~/Scratch',
      OBSIDIAN_LINT_EXTRA_VAULTS: extra,
    };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-tools-hook-paths-'));
    let paths;
    try {
      const trackedFile = path.join(tmp, 'sync.config.json');
      const localFile = path.join(tmp, 'sync.config.local.json');
      fs.writeFileSync(trackedFile, JSON.stringify({ root, vaults: [] }), 'utf8');
      fs.writeFileSync(localFile, JSON.stringify({ vaults: [{ folder: 'Notes' }, { folder: 'Work' }] }), 'utf8');
      paths = cfgLib.loadHookVaultPaths({
        env,
        homedir: root,
        configFile: trackedFile,
        localConfigFile: localFile,
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    assert.deepEqual(paths, [notes.path, work.path, extra, path.join(root, 'Scratch')]);
    // Plain loadVaultPaths ignores OBSIDIAN_VAULT (unchanged semantics).
    assert.deepEqual(
      cfgLib.loadHookVaultPaths({ env: { OBSIDIAN_VAULT: '' }, configFile: path.join(root, 'missing.json') }),
      [],
    );
  });
});
