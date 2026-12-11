'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  checkDesktopSync,
  assertDesktopSyncDisconnected,
  disconnectDesktopSync,
  desktopSync,
  verifyAgentHooks,
  waitForVaultReady,
  syncVault,
  headlessSync,
} = require('./setup-machine.cjs');
const common = require('./obsidian-sync/common.cjs');
const configLib = require('./lib/config.cjs');
const { createSecrets } = require('./lib/secrets.cjs');
const { resolveNode } = require('./lib/process.cjs');
const { fakeRunBatch, tmpDir, cleanupDir, collectLogs } = require('./lib/test-helpers.cjs');
const { missingMiseTasks } = require('./test-guards.cjs');

// Run fn with a temporary config/sync.config.json holding cfg (the lib
// loader's one config input is a file path), and no local override.
function withConfig(cfg, fn) {
  const dir = tmpDir('setup-cfg-');
  const configFile = path.join(dir, 'sync.config.json');
  fs.writeFileSync(configFile, JSON.stringify(cfg), 'utf8');
  const opts = { configFile, localConfigFile: path.join(dir, 'missing.local.json') };
  return Promise.resolve()
    .then(() => fn(opts))
    .finally(() => cleanupDir(dir));
}
const {
  ensureGitHooksPath,
  ensureLocalConfig,
  resolveE2eeBatch,
} = require('./setup-machine.cjs');

// Fake `op run` batch runners come from lib/test-helpers fakeRunBatch
// ({byRef, calls} object spec); see the resolveE2eeBatch tests below.
function captureSteps(fn) {
  const { lines, log } = collectLogs();
  const orig = console.log;
  console.log = log;
  try { return { result: fn(), lines }; } finally { console.log = orig; }
}
const isObsCli = (cmd) => /(?:^|[/\\])Obsidian\.com$/i.test(cmd) || /(?:^|[/\\])obsidian$/i.test(cmd);

describe('setup-machine.cjs desktop-Sync guard & auto-disconnect', () => {
  const vault = {
    folder: 'Notes',
    remoteVault: 'Notes',
    path: path.resolve('C:\\Users\\user\\Obsidian\\Notes'),
    sync: {
      mode: 'bidirectional',
      conflictStrategy: 'merge',
      fileTypes: ['image'],
      configs: ['app'],
      excludedFolders: [],
    },
  };

  const cfg = {
    rootPath: path.resolve('C:\\Users\\user\\Obsidian'),
    deviceName: 'test-host',
    vaults: [vault],
  };

  const fastOpts = {
    timeoutMs: 20,
    pollMs: 1,
    sleep: async () => {},
    skipPluginDeploy: true,
    isRunning: () => true,
    skipWin32Minimize: true,
  };

  it('checkDesktopSync fails closed when vault is not open in Obsidian app', () => {
    const mockCommon = {
      run: () => { throw new Error('Obsidian.com should not be invoked when vault is not open'); },
      obLinked: () => false,
    };

    const status = checkDesktopSync(mockCommon, vault, [], fastOpts);
    assert.equal(status.status, 'unknown');
    assert.throws(
      () => assertDesktopSyncDisconnected(mockCommon, vault, [], fastOpts),
      /cannot verify desktop Sync is disconnected.*not open in the Obsidian desktop app/i
    );
  });

  it('checkDesktopSync fails closed without invoking Obsidian.com when Obsidian is not running', () => {
    const mockCommon = {
      run: () => { throw new Error('Obsidian.com must not be invoked when Obsidian is not running'); },
      obLinked: () => false,
    };

    const status = checkDesktopSync(mockCommon, vault, [path.resolve(vault.path)], { isRunning: () => false });
    assert.equal(status.status, 'unknown');
    assert.match(status.reason, /not running/i);
  });

  it('fails closed when Obsidian.com eval fails or returns non-ok', () => {
    const mockCommon = {
      run: (cmd) => {
        if (isObsCli(cmd)) {
          return { status: 1, out: 'The CLI is unable to find Obsidian.' };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
      obLinked: () => false,
    };

    const status = checkDesktopSync(mockCommon, vault, [path.resolve(vault.path)], fastOpts);
    assert.equal(status.status, 'unknown');
    assert.throws(
      () => assertDesktopSyncDisconnected(mockCommon, vault, [path.resolve(vault.path)], fastOpts),
      /cannot verify desktop Sync is disconnected.*Obsidian CLI eval failed/i
    );
  });

  it('assertDesktopSyncDisconnected fails closed when desktop Sync is connected', () => {
    const mockCommon = {
      run: () => ({ status: 0, out: '=> {"connected":true,"vaultName":"Notes"}' }),
      obLinked: () => false,
    };

    assert.throws(
      () => assertDesktopSyncDisconnected(mockCommon, vault, [path.resolve(vault.path)], fastOpts),
      /the Obsidian app still syncs this vault.*Settings → Sync → Disconnect/i
    );
  });

  it('disconnectDesktopSync returns without calling unsetup when already disconnected', async () => {
    const calls = [];
    const mockCommon = {
      run: (cmd, args) => {
        calls.push([cmd, ...args]);
        return { status: 0, out: '=> {"connected":false,"vaultName":""}' };
      },
    };

    const res = await disconnectDesktopSync(mockCommon, vault, [path.resolve(vault.path)], fastOpts);
    assert.deepEqual(res, { status: 'disconnected', disconnectedNow: false });
    assert.equal(calls.length, 1);
    assert.match(calls[0][3], /vaultId/);
  });

  it('disconnectDesktopSync calls unsetup(), re-verifies disconnected, and does not modify core-plugins.json', async () => {
    const tmpVaultDir = tmpDir('setup-vault-');
    try {
      const obsidianDir = path.join(tmpVaultDir, '.obsidian');
      fs.mkdirSync(obsidianDir, { recursive: true });
      const corePluginsPath = path.join(obsidianDir, 'core-plugins.json');
      const initialCorePlugins = `${JSON.stringify({ sync: true }, null, 2)}\n`;
      fs.writeFileSync(corePluginsPath, initialCorePlugins, 'utf8');

      const testVault = { ...vault, path: tmpVaultDir, folder: path.basename(tmpVaultDir) };
      let connected = true;
      const calls = [];
      const mockCommon = {
        run: (cmd, args) => {
          calls.push([cmd, ...args]);
          if (isObsCli(cmd)) {
            const codeArg = args.find((a) => a.startsWith('code=')) || '';
            if (codeArg.includes('unsetup')) {
              connected = false;
              return { status: 0, out: '=> false' };
            }
            return { status: 0, out: `=> ${JSON.stringify({ connected, vaultName: connected ? 'Notes' : '' })}` };
          }
          return { status: 0, out: 'ok' };
        },
        obLinked: () => true,
      };

      const res = await disconnectDesktopSync(mockCommon, testVault, [path.resolve(tmpVaultDir)], fastOpts);
      assert.deepEqual(res, { status: 'disconnected', disconnectedNow: true });
      assert.equal(calls.length, 3); // initial check connected, unsetup, re-verify disconnected
      assert.match(calls[1][3], /unsetup\(\)/);
      assert.equal(fs.readFileSync(corePluginsPath, 'utf8'), initialCorePlugins);
    } finally {
      cleanupDir(tmpVaultDir);
    }
  });

  it('opens closed vault automatically (minimized), disconnects Sync, and re-verifies before syncVault proceeds', async () => {
    let isOpen = false;
    let connected = true;
    let openedViaHelper = false;
    const calls = [];
    const mockCommon = {
      run: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (isObsCli(cmd)) {
          if (args[0] === 'version') return { status: 0, out: '1.15.1' };
          if (!isOpen) return { status: 1, out: 'Vault not open' };
          const codeArg = args.find((a) => a.startsWith('code=')) || '';
          if (codeArg.includes('metadataCache.initialized')) {
            return { status: 0, out: '=> {"init":true,"syncInit":true}' };
          }
          if (codeArg.includes('unsetup')) {
            connected = false;
            return { status: 0, out: '=> false' };
          }
          return { status: 0, out: `=> ${JSON.stringify({ connected, vaultName: connected ? 'Notes' : '' })}` };
        }
        return { status: 0, out: 'ok' };
      },
      obLinked: () => true,
    };

    await assert.doesNotReject(() => syncVault(mockCommon, cfg, vault, '"Notes"', [], {
      ...fastOpts,
      openVault: () => {
        openedViaHelper = true;
        isOpen = true;
        return { status: 0, out: '' };
      },
    }));
    assert.equal(openedViaHelper, true);
    assert.equal(calls.some((c) => c.some((a) => String(a).includes('unsetup()'))), true);
    assert.equal(calls.some((c) => c[0] === 'ob' && c[1] === 'sync-config'), true);
  });

  it('fails closed when post-disconnect re-verification still shows => true', async () => {
    const mockCommon = {
      run: (cmd, args) => {
        if (isObsCli(cmd)) {
          const codeArg = args.find((a) => a.startsWith('code=')) || '';
          if (codeArg.includes('unsetup')) return { status: 0, out: '=> false' };
          return { status: 0, out: '=> {"connected":true,"vaultName":"Notes"}' };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
      obLinked: () => true,
    };

    await assert.rejects(
      () => disconnectDesktopSync(mockCommon, vault, [path.resolve(vault.path)], fastOpts),
      /post-disconnect verification failed/i
    );
  });

  it('fails closed when disconnect eval throws or returns non-zero', async () => {
    const mockCommon = {
      run: (cmd, args) => {
        if (isObsCli(cmd)) {
          const codeArg = args.find((a) => a.startsWith('code=')) || '';
          if (codeArg.includes('unsetup')) return { status: 1, out: 'Error: unsetup failed' };
          return { status: 0, out: '=> {"connected":true,"vaultName":"Notes"}' };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    };

    await assert.rejects(
      () => disconnectDesktopSync(mockCommon, vault, [path.resolve(vault.path)], fastOpts),
      /desktop Sync disconnect failed/i
    );
  });

  it('aborts headlessSync before linking when vault cannot be opened/verified', async () => {
    const calls = [];
    const mockCommon = {
      obAccountCheck: () => ({ result: 'ok', out: '"Notes"' }),
      obLinked: () => false,
      run: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === 'cmd' || cmd === 'open' || cmd === 'xdg-open') return { status: 0, out: '' };
        return { status: 1, out: 'CLI disabled' };
      },
    };

    await withConfig(cfg, async (cfgOpts) => {
      await assert.rejects(
        () => headlessSync(mockCommon, [path.resolve(vault.path)], { ...fastOpts, ...cfgOpts, openVault: () => ({ status: 0, out: '' }) }),
        /cannot verify desktop Sync is disconnected/i
      );
    });
    assert.equal(calls.some((c) => c[0] === 'ob'), false);
    assert.equal(calls.some((c) => c[0] === 'schtasks' || c[0] === 'taskkill'), false);
  });

  it('allows syncVault when Obsidian.com eval confirms desktop Sync is disconnected', async () => {
    const calls = [];
    const mockCommon = {
      run: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (isObsCli(cmd)) return { status: 0, out: '=> {"connected":false,"vaultName":""}' };
        return { status: 0, out: 'ok' };
      },
      obLinked: () => true,
    };

    await assert.doesNotReject(() =>
      syncVault(mockCommon, cfg, vault, '"Notes"', [path.resolve(vault.path)], fastOpts)
    );
    assert.equal(calls.some((c) => c[0] === 'ob' && c[1] === 'sync-config'), true);
  });

  it('seeds missing plugins and app.json to a vault AFTER first download', async () => {
    const tmpVaultDir = tmpDir('setup-vault-');
    try {
      const testVault = { ...vault, folder: 'Notes', path: tmpVaultDir };
      const order = [];
      const mockCommon = {
        run: (cmd, args) => {
          order.push([cmd, ...args]);
          if (isObsCli(cmd)) return { status: 0, out: '=> {"connected":false,"vaultName":""}' };
          return { status: 0, out: 'ok' };
        },
        obLinked: () => false,
      };
      // Fake fetch for plugin seeding: serves latest-release assets for
      // whichever repos config/plugins.json lists (no network in tests).
      const pluginsFile = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'plugins.json'), 'utf8'));
      const idByRepo = new Map(pluginsFile.plugins.map((p) => [p.repo, p.id]));
      const fakeFetch = async (url) => {
        const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/latest\/download\/(.+)$/.exec(String(url));
        assert.ok(m, `unexpected fetch URL: ${url}`);
        const id = idByRepo.get(m[1]);
        assert.ok(id, `unknown repo in fetch URL: ${url}`);
        const body = m[2] === 'manifest.json'
          ? `${JSON.stringify({ id, version: '9.9.9', isDesktopOnly: false })}\n`
          : `// fake ${id} ${m[2]}\n`;
        const buf = Buffer.from(body, 'utf8');
        return {
          status: 200,
          ok: true,
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
          text: async () => buf.toString('utf8'),
        };
      };

      await assert.doesNotReject(() =>
        syncVault(mockCommon, cfg, testVault, '"Notes"', [path.resolve(tmpVaultDir)], {
          timeoutMs: 20,
          pollMs: 1,
          sleep: async () => {},
          isRunning: () => true,
          skipWin32Minimize: true,
          fetch: fakeFetch,
        })
      );

      // Verify first download happened before plugin deployment completed
      assert.equal(order.some((c) => c[0] === 'ob' && c[1] === 'sync'), true);
      // Missing plugins are seeded (Linter included) and canonical Linter
      // rules are deployed.
      assert.equal(fs.existsSync(path.join(tmpVaultDir, '.obsidian', 'plugins', 'obsidian-linter', 'main.js')), true);
      assert.equal(fs.existsSync(path.join(tmpVaultDir, '.obsidian', 'plugins', 'obsidian-linter', 'data.json')), true);
      assert.equal(fs.existsSync(path.join(tmpVaultDir, '.obsidian', 'plugins', 'obsidian-custom-attachment-location', 'data.json')), true);
      assert.equal(fs.existsSync(path.join(tmpVaultDir, '.obsidian', 'plugins', 'advanced-rename-and-delete-handler', 'data.json')), true);
      assert.equal(fs.existsSync(path.join(tmpVaultDir, '.obsidian', 'plugins', 'notebook-navigator', 'main.js')), true);
      assert.equal(fs.existsSync(path.join(tmpVaultDir, '.obsidian', 'plugins', 'fix-require-modules', 'manifest.json')), true);
      assert.equal(fs.existsSync(path.join(tmpVaultDir, 'scripts', 'codescript-toolkit', 'update-plugins-startup.js')), true);
    } finally {
      cleanupDir(tmpVaultDir);
    }
  });

  it('syncVault resolves the E2EE password from OBSIDIAN_E2EE_<FOLDER> only when linking', async () => {
    const tmpVaultDir = tmpDir('setup-vault-');
    try {
      const testVault = { ...vault, folder: 'my-vault', remoteVault: 'Notes', path: tmpVaultDir };
      const calls = [];
      const mockCommon = {
        run: (cmd, args) => {
          calls.push([cmd, ...args]);
          if (isObsCli(cmd)) return { status: 0, out: '=> {"connected":false,"vaultName":""}' };
          return { status: 0, out: 'ok' };
        },
        obLinked: () => false,
      };
      const secrets = createSecrets({
        env: { OBSIDIAN_E2EE_MY_VAULT: 'op://<vault>/<item>/password' },
        runBatch: fakeRunBatch({ byRef: { 'op://<vault>/<item>/password': 'e2ee-pass' } }),
      });

      await assert.doesNotReject(() =>
        syncVault(mockCommon, cfg, testVault, '"Notes"', [path.resolve(tmpVaultDir)], {
          ...fastOpts,
          secrets,
        })
      );
      const setupCall = calls.find((c) => c[0] === 'ob' && c[1] === 'sync-setup');
      assert.ok(setupCall, 'ob sync-setup must be called');
      assert.ok(setupCall.includes('e2ee-pass'), 'resolved E2EE password must be passed to sync-setup');
    } finally {
      cleanupDir(tmpVaultDir);
    }
  });

  it('syncVault fails (without linking) when a configured E2EE reference cannot be resolved', async () => {
    const tmpVaultDir = tmpDir('setup-vault-');
    try {
      const testVault = { ...vault, folder: 'my-vault', remoteVault: 'Notes', path: tmpVaultDir };
      const calls = [];
      const mockCommon = {
        run: (cmd, args) => {
          calls.push([cmd, ...args]);
          if (isObsCli(cmd)) return { status: 0, out: '=> {"connected":false,"vaultName":""}' };
          return { status: 0, out: 'ok' };
        },
        obLinked: () => false,
      };
      const secrets = createSecrets({
        env: { OBSIDIAN_E2EE_MY_VAULT: 'op://<vault>/<item>/password' },
        runBatch: () => ({ status: 0, out: JSON.stringify({ OBSIDIAN_E2EE_MY_VAULT: null }) }),
      });

      await syncVault(mockCommon, cfg, testVault, '"Notes"', [path.resolve(tmpVaultDir)], {
        ...fastOpts,
        secrets,
      });
      assert.equal(calls.some((c) => c[0] === 'ob' && c[1] === 'sync-setup'), false);
    } finally {
      cleanupDir(tmpVaultDir);
    }
  });

  it('syncVault links with a getSecret-only secrets fake (adaptSecrets synthesizes the rest)', async () => {
    const tmpVaultDir = tmpDir('setup-e2ee-getsecret-');
    try {
      const testVault = { ...vault, folder: 'my-vault', remoteVault: 'Notes', path: tmpVaultDir };
      const calls = [];
      const mockCommon = {
        run: (cmd, args) => {
          calls.push([cmd, ...args]);
          if (isObsCli(cmd)) return { status: 0, out: '=> {"connected":false,"vaultName":""}' };
          return { status: 0, out: 'ok' };
        },
        obLinked: () => false,
      };
      await syncVault(mockCommon, cfg, testVault, '"Notes"', [path.resolve(tmpVaultDir)], {
        ...fastOpts,
        secrets: {
          getSecret: (name) => (name === 'OBSIDIAN_E2EE_MY_VAULT' ? 'getsecret-pass' : null),
        },
      });
      const setupCall = calls.find((c) => c[0] === 'ob' && c[1] === 'sync-setup');
      assert.ok(setupCall, 'ob sync-setup must be called');
      assert.ok(setupCall.includes('getsecret-pass'), 'getSecret-only fake must resolve through adaptSecrets');
    } finally {
      cleanupDir(tmpVaultDir);
    }
  });
});

describe('setup-machine.cjs desktop role and hook verification', () => {
  it('resolveMachineRole defaults to desktop on Windows/macOS and headless on GUI-less Linux', () => {
    assert.equal(configLib.resolveMachineRole({ role: 'auto' }, { platform: 'win32', env: {} }), 'desktop');
    assert.equal(configLib.resolveMachineRole({ role: 'auto' }, { platform: 'darwin', env: {} }), 'desktop');
    assert.equal(configLib.resolveMachineRole({ role: 'auto' }, { platform: 'linux', env: {} }), 'headless');
    assert.equal(configLib.resolveMachineRole({ role: 'auto' }, { platform: 'linux', env: { DISPLAY: ':0' } }), 'desktop');
    assert.equal(configLib.resolveMachineRole({ role: 'auto' }, { platform: 'win32', env: { OBSIDIAN_MACHINE_ROLE: 'headless' } }), 'headless');
    assert.equal(configLib.resolveMachineRole({ role: 'auto' }, { role: 'headless', platform: 'win32', env: {} }), 'headless');
  });

  it('legacy repo-local Claude hook cleanup is gone', () => {
    const setupMachine = require('./setup-machine.cjs');
    assert.equal(setupMachine.cleanupLegacyRepoClaudeHook, undefined);
  });

  it('desktopSync refuses when ob is linked for any configured vault', async () => {
    const vault = { folder: 'Notes', remoteVault: 'Notes', path: path.resolve('C:\\Users\\user\\Obsidian\\Notes') };
    const mockCommon = {
      obLinked: () => true,
    };
    await withConfig(
      { rootPath: path.resolve('C:\\Users\\user\\Obsidian'), vaults: [vault] },
      (cfgOpts) => assert.rejects(
        () => desktopSync(mockCommon, [vault.path], { skipPluginDeploy: true, ...cfgOpts }),
        /Desktop role refuses to proceed while `ob` Headless Sync is linked/i
      ),
    );
  });

  it('desktopSync verifies CLI Sync status on desktop role', async () => {
    const calls = [];
    const vault = { folder: 'Notes', remoteVault: 'Notes', path: path.resolve('C:\\Users\\user\\Obsidian\\Notes') };
    const mockCommon = {
      obLinked: () => false,
      run: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd.includes('Obsidian')) {
          const codeArg = args.find((a) => a.startsWith('code=')) || '';
          if (codeArg.includes('metadataCache.initialized')) return { status: 0, out: '=> {"init":true,"syncInit":true}' };
          return { status: 0, out: '=> {"connected":true,"vaultName":"Notes"}' };
        }
        return { status: 0, out: 'ok' };
      },
    };

    await withConfig(
      { rootPath: path.resolve('C:\\Users\\user\\Obsidian'), vaults: [vault] },
      (cfgOpts) => assert.doesNotReject(() => desktopSync(mockCommon, [vault.path], {
        check: false,
        cliPath: 'C:\\Fake\\Obsidian.com',
        obsJson: { cli: true, vaults: { id1: { path: vault.path, open: true } } },
        skipPluginDeploy: true,
        isRunning: () => true,
        skipWin32Minimize: true,
        ...cfgOpts,
      })),
    );

    assert.equal(calls.some((c) => c[0].includes('Obsidian') && c.includes('vault=Notes')), true);
  });

  it('desktopSync check mode skips (not drift) a vault that is not open; apply mode still tries to open it and reports drift', async () => {
    const { reporter } = require('./setup-machine.cjs');
    const vault = {
      folder: 'Notes',
      remoteVault: 'Notes',
      path: path.resolve('C:\\Users\\user\\Obsidian\\Notes'),
      sync: { configs: ['app', 'community-plugin', 'community-plugin-data'] },
    };
    const cfg = { rootPath: path.resolve('C:\\Users\\user\\Obsidian'), vaults: [vault] };

    async function runDesktopSync(check) {
      const calls = [];
      let openAttempts = 0;
      const mockCommon = {
        obLinked: () => false,
        run: (cmd, args) => {
          calls.push([cmd, ...(args || [])]);
          return { status: 1, out: 'fake CLI must not be invoked for a vault that is not open' };
        },
      };
      const lines = [];
      reporter.reset();
      const originalLog = console.log;
      console.log = (m) => lines.push(String(m));
      try {
        await withConfig(cfg, (cfgOpts) => desktopSync(mockCommon, [], {
          check,
          cliPath: 'C:\\Fake\\Obsidian.com',
          obsJson: { cli: true, vaults: { id1: { path: vault.path, open: false } } },
          skipPluginDeploy: true,
          isRunning: () => true,
          skipWin32Minimize: true,
          secrets: { getSecret: () => null },
          openVault: () => { openAttempts += 1; return { status: 1, out: 'cannot open (fake)' }; },
          ...cfgOpts,
        }));
      } finally {
        console.log = originalLog;
      }
      return { lines, counts: reporter.counts(), calls, openAttempts };
    }

    // Check mode never opens a vault, so a vault that is not open (desktop
    // status unknown) is unverified: a skip step, not drift.
    const checked = await runDesktopSync(true);
    const checkedLine = checked.lines.find((l) => l.includes('Vault Notes'));
    assert.ok(checkedLine, checked.lines.join('\n'));
    assert.match(checkedLine, /^\[skip {3}\] Vault Notes — .*is not open in the Obsidian desktop app.*Sync was not checked/);
    assert.equal(checked.counts.skip, 1, checked.lines.join('\n'));
    assert.equal(checked.counts.drift, 0, checked.lines.join('\n'));
    assert.equal(checked.openAttempts, 0, 'check mode never opens a vault');
    assert.deepEqual(checked.calls, []);

    // Apply mode is unchanged: it tries to open the vault, and the still
    // unknown status is reported as drift with the one-time connect step.
    const applied = await runDesktopSync(false);
    const appliedLine = applied.lines.find((l) => l.includes('Vault Notes'));
    assert.ok(appliedLine, applied.lines.join('\n'));
    assert.match(appliedLine, /^\[DRIFT {2}\] Vault Notes — .*is not open in the Obsidian desktop app.*One-time step: In Obsidian, open vault "Notes"/);
    assert.match(appliedLine, /Connect to remote vault "Notes"/);
    assert.equal(applied.counts.drift, 1, applied.lines.join('\n'));
    assert.equal(applied.counts.skip, 0, applied.lines.join('\n'));
    assert.equal(applied.openAttempts, 1, 'apply mode still tries to open the vault');
    assert.deepEqual(applied.calls, []);
  });

  it('verifyAgentHooks writes hooks for a fake HOME and is idempotent', () => {
    const home = tmpDir('setup-home-');
    try {
      const opts = {
        homedir: home,
        check: false,
        harnesses: ['claude'],
        nodePath: process.execPath,
        scriptPath: path.join(__dirname, 'hooks', 'agent-hook.cjs'),
        existsSync: () => true,
      };
      const first = verifyAgentHooks(opts);
      assert.equal(first.find((r) => r.harness === 'claude').status, 'changed', JSON.stringify(first));
      assert.equal(first.find((r) => r.harness === 'agy').status, 'skip');
      const settingsFile = path.join(home, '.claude', 'settings.json');
      assert.equal(fs.existsSync(settingsFile), true);
      const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      assert.match(settings.hooks.PostToolUse[0].hooks[0].command, /agent-hook\.cjs/);
      const second = verifyAgentHooks(opts);
      assert.equal(second.find((r) => r.harness === 'claude').status, 'ok', JSON.stringify(second));
    } finally { cleanupDir(home); }
  });

  it('verifyAgentHooks --check reports drift without writing, then verifies installed hooks on a scratch note', () => {
    const home = tmpDir('setup-home-');
    try {
      const base = {
        homedir: home,
        harnesses: ['claude'],
        nodePath: process.execPath,
        scriptPath: path.join(__dirname, 'hooks', 'agent-hook.cjs'),
        pluginSourceDir: path.join(__dirname, 'obsidian-linter', 'fixtures', 'fake-linter'),
      };
      // Nothing installed yet: drift, and no file is created.
      const missing = verifyAgentHooks({ ...base, check: true });
      assert.equal(missing.find((r) => r.harness === 'claude').status, 'drift', JSON.stringify(missing));
      assert.equal(fs.existsSync(path.join(home, '.claude', 'settings.json')), false);

      verifyAgentHooks({ ...base, check: false });
      // Installed: check mode runs the real Claude commands (PostToolUse + Stop)
      // against scratch notes in a temporary vault and reports ok.
      const checked = verifyAgentHooks({ ...base, check: true });
      assert.equal(checked.find((r) => r.harness === 'claude').status, 'ok', JSON.stringify(checked));
    } finally { cleanupDir(home); }
  });

  it('setup-machine CLI --check --harness reports Claude drift, then ok once installed (fake HOME)', () => {
    const { spawnSync } = require('node:child_process');
    const home = tmpDir('setup-home-');
    try {
      const base = {
        homedir: home,
        harnesses: ['claude'],
        nodePath: resolveNode({}),
        scriptPath: path.join(__dirname, 'hooks', 'agent-hook.cjs'),
        pluginSourceDir: path.join(__dirname, 'obsidian-linter', 'fixtures', 'fake-linter'),
      };
      // The CLI child runs with a fake HOME, which on Linux would move
      // mise's data dir (and with it resolveNode's stable-path answer)
      // away from the parent's, baking a "stale" node path into the
      // scratch comparison. Pin MISE_DATA_DIR to the parent's effective
      // mise data dir so both processes resolve the same node binary.
      const miseDataDir = configLib.trimmedEnvValue(process.env, 'MISE_DATA_DIR')
        || path.join(configLib.machineBaseDir('data'), 'mise');
      const env = {
        ...process.env,
        USERPROFILE: home,
        HOME: home,
        MISE_DATA_DIR: miseDataDir,
        OBSIDIAN_LINTER_DEPS: require('./obsidian-linter/deps-dir.cjs'),
      };
      const runCli = () => spawnSync(process.execPath, [
        path.join(__dirname, 'setup-machine.cjs'), '--check', '--no-sync', '--harness', 'claude',
      ], { encoding: 'utf8', env, timeout: 120000 });

      const missing = runCli();
      assert.equal(missing.status, 1, `${missing.stdout}${missing.stderr}`);
      assert.match(missing.stdout, /Claude Code hooks \(claude\).*DRIFT|DRIFT.*Claude Code hooks/);
      assert.equal(fs.existsSync(path.join(home, '.claude', 'settings.json')), false);

      verifyAgentHooks({ ...base, check: false });
      const installed = runCli();
      assert.match(installed.stdout, /Claude Code hooks \(claude\)/);
      assert.match(installed.stdout, /\[ok {5}\] Claude Code hooks/);
    } finally { cleanupDir(home); }
  });

  // The direct scratch-note unit test for setup's old copy is gone with
  // that copy (SETUP-6): scratch verification coverage lives in the
  // verifyAgentHooks --check test above, which runs the installed Claude
  // hooks on a scratch note through writers.verifyInstalledHookOnScratch.

  it('waitForVaultReady parses the last => marker in eval output', async () => {
    const vault = { folder: 'Notes', remoteVault: 'Notes', path: path.resolve('C:\\Users\\user\\Obsidian\\Notes') };
    const mockCommon = {
      run: (cmd, args) => {
        const codeArg = args.find((a) => String(a).startsWith('code=')) || '';
        if (codeArg.includes('metadataCache.initialized')) {
          // An earlier '=> ' must not shadow the real JSON result.
          return { status: 0, out: 'noise => not-json => {"init":true,"syncInit":true}' };
        }
        return { status: 1, out: 'unexpected command' };
      },
    };
    await assert.doesNotReject(
      () => waitForVaultReady(mockCommon, vault, { timeoutMs: 50, pollMs: 1, sleep: async () => {} }),
    );
  });
});

describe('setup-machine.cjs sync settings safety (plugin settings must keep syncing)', () => {
  const setupMachine = require('./setup-machine.cjs');
  const baseVault = {
    folder: 'Notes',
    remoteVault: 'Notes',
    path: path.resolve('C:\\Users\\user\\Obsidian\\Notes'),
    sync: {
      mode: 'bidirectional',
      conflictStrategy: 'merge',
      fileTypes: ['image'],
      configs: ['app'],
      excludedFolders: [],
    },
  };

  it('findSyncConfigDrift flags effective configs that drop community-plugin(-data)', () => {
    const cfg = {
      defaults: { configs: ['app', 'community-plugin', 'community-plugin-data'] },
      vaults: [baseVault],
    };
    const problems = setupMachine.findSyncConfigDrift(cfg);
    assert.equal(problems.length, 1);
    assert.equal(problems[0].folder, 'Notes');
    assert.deepEqual(problems[0].missing, ['community-plugin', 'community-plugin-data']);

    const okCfg = {
      ...cfg,
      vaults: [{ ...baseVault, sync: { ...baseVault.sync, configs: ['app', 'community-plugin', 'community-plugin-data'] } }],
    };
    assert.deepEqual(setupMachine.findSyncConfigDrift(okCfg), []);

    // No per-vault override: the tracked defaults carry both entries.
    const defaultsOnly = { defaults: cfg.defaults, vaults: [{ folder: 'Notes', path: baseVault.path, sync: { mode: 'bidirectional' } }] };
    assert.deepEqual(setupMachine.findSyncConfigDrift(defaultsOnly), []);
  });

  it('reportSyncConfigDrift emits a DRIFT step in check mode naming the missing entries', () => {
    const cfg = { defaults: { configs: ['app'] }, vaults: [baseVault] };
    const lines = [];
    const originalLog = console.log;
    console.log = (m) => lines.push(String(m));
    try {
      setupMachine.reportSyncConfigDrift(cfg, { check: true });
    } finally {
      console.log = originalLog;
    }
    const text = lines.join('\n');
    assert.match(text, /DRIFT/);
    assert.match(text, /Vault Notes Sync configs/);
    assert.match(text, /community-plugin, community-plugin-data/);
  });

  it('applySyncConfig re-adds community-plugin(-data) even when the effective configs drop them', async () => {
    const calls = [];
    const cfg = { rootPath: path.resolve('C:\\Users\\user\\Obsidian'), deviceName: 'test-host', vaults: [baseVault] };
    const mockCommon = {
      run: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (isObsCli(cmd)) return { status: 0, out: '=> {"connected":false,"vaultName":""}' };
        return { status: 0, out: 'ok' };
      },
      obLinked: () => true,
    };
    await syncVault(mockCommon, cfg, baseVault, '"Notes"', [path.resolve(baseVault.path)], {
      timeoutMs: 20,
      pollMs: 1,
      sleep: async () => {},
      isRunning: () => true,
      skipWin32Minimize: true,
      skipPluginDeploy: true,
    });
    const syncConfigCall = calls.find((c) => c[0] === 'ob' && c[1] === 'sync-config');
    assert.ok(syncConfigCall, 'ob sync-config must be called for a linked vault');
    const configsArg = syncConfigCall[syncConfigCall.indexOf('--configs') + 1];
    assert.equal(configsArg, 'app,community-plugin,community-plugin-data');
  });

  it('the tracked defaults keep community-plugin and community-plugin-data', () => {
    const tracked = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'sync.config.json'), 'utf8'));
    assert.ok(tracked.defaults.configs.includes('community-plugin'));
    assert.ok(tracked.defaults.configs.includes('community-plugin-data'));
  });
});

describe('setup-machine.cjs batched E2EE resolution (one op process per batch)', () => {
  const vaultA = { folder: 'Notes', remoteVault: 'Notes', path: path.resolve('C:\\Users\\user\\Obsidian\\Notes') };
  const vaultB = { folder: 'Work', remoteVault: 'Work', path: path.resolve('C:\\Users\\user\\Obsidian\\Work') };
  const refs = {
    OBSIDIAN_E2EE_NOTES: 'op://<vault>/<item-notes>/password',
    OBSIDIAN_E2EE_WORK: 'op://<vault>/<item-work>/password',
  };

  it('resolveE2eeBatch resolves every vault in one runner call', () => {
    const calls = [];
    const secrets = createSecrets({
      env: { ...refs },
      runBatch: fakeRunBatch({
        byRef: {
          [refs.OBSIDIAN_E2EE_NOTES]: 'pass-notes',
          [refs.OBSIDIAN_E2EE_WORK]: 'pass-work',
        },
        calls,
      }),
    });
    const out = resolveE2eeBatch([vaultA, vaultB], { secrets });
    assert.deepEqual(out, { OBSIDIAN_E2EE_NOTES: 'pass-notes', OBSIDIAN_E2EE_WORK: 'pass-work' });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].names, ['OBSIDIAN_E2EE_NOTES', 'OBSIDIAN_E2EE_WORK']);
    assert.equal(fs.existsSync(calls[0].tmpFile), false, 'temp env file must be removed');
  });

  it('headlessSync resolves all linking passwords in one batch before the linking loop', async () => {
    const tmpA = tmpDir('setup-batch-a-');
    const tmpB = tmpDir('setup-batch-b-');
    try {
      const sync = {
        mode: 'bidirectional',
        conflictStrategy: 'merge',
        fileTypes: ['image'],
        configs: ['app'],
        excludedFolders: [],
      };
      const vaults = [
        { ...vaultA, path: tmpA, sync },
        { ...vaultB, path: tmpB, sync },
      ];
      const cfg2 = { rootPath: tmpA, deviceName: 'test-host', vaults, defaults: {} };
      const events = [];
      const mockCommon = {
        obAccountCheck: () => ({ result: 'ok', out: '"Notes" "Work"' }),
        obLinked: () => false,
        run: (cmd, args) => {
          if (isObsCli(cmd)) return { status: 0, out: '=> {"connected":false,"vaultName":""}' };
          events.push(`ob:${args[0]}:${args.includes('pass-notes') || args.includes('pass-work') ? 'with-e2ee' : 'plain'}`);
          return { status: 0, out: 'ok' };
        },
        };
      const batchCalls = [];
      const secrets = createSecrets({
        env: { ...refs },
        runBatch: (tmpFile, names) => {
          batchCalls.push([...names]);
          events.push('batch');
          return fakeRunBatch({
            byRef: {
              [refs.OBSIDIAN_E2EE_NOTES]: 'pass-notes',
              [refs.OBSIDIAN_E2EE_WORK]: 'pass-work',
            },
          })(tmpFile, names);
        },
      });
      const cfgDir = tmpDir('setup-cfg-');
      const configFile = path.join(cfgDir, 'sync.config.json');
      fs.writeFileSync(configFile, JSON.stringify(cfg2), 'utf8');
      try {
        await headlessSync(mockCommon, [path.resolve(tmpA), path.resolve(tmpB)], {
          timeoutMs: 20,
          pollMs: 1,
          sleep: async () => {},
          isRunning: () => true,
          skipWin32Minimize: true,
          skipPluginDeploy: true,
          skipSystemdTimer: true,
          secrets,
          configFile,
          localConfigFile: path.join(cfgDir, 'missing.local.json'),
        });
      } finally {
        cleanupDir(cfgDir);
      }
      assert.equal(batchCalls.length, 1, 'exactly one batch for all vaults needing linking');
      assert.deepEqual(batchCalls[0], ['OBSIDIAN_E2EE_NOTES', 'OBSIDIAN_E2EE_WORK']);
      const batchIdx = events.indexOf('batch');
      const firstLinkIdx = events.indexOf('ob:sync-setup:with-e2ee');
      assert.ok(batchIdx !== -1 && firstLinkIdx !== -1 && batchIdx < firstLinkIdx, `batch must precede linking: ${events.join(',')}`);
      assert.equal(events.filter((e) => e === 'ob:sync-setup:with-e2ee').length, 2, 'both vaults link with their batch-resolved password');
    } finally {
      cleanupDir(tmpA);
      cleanupDir(tmpB);
    }
  });
});

describe('setup-machine.cjs local config seeding and git hooks path', () => {
  it('ensureLocalConfig --check reports missing local config as drift and creates nothing', () => {
    let initCalls = 0;
    const { result, lines } = captureSteps(() => ensureLocalConfig({
      check: true,
      secretsPath: path.join(os.tmpdir(), 'definitely-missing-secrets.env.tpl'),
      localConfigPath: path.join(os.tmpdir(), 'definitely-missing-sync.json'),
      configInit: () => { initCalls++; },
    }));
    assert.equal(result.status, 'drift');
    assert.equal(result.missing.length, 2);
    assert.equal(initCalls, 0, 'check mode must never seed local config');
    assert.match(lines.join('\n'), /Local config.*DRIFT|DRIFT.*Local config/);
  });

  it('ensureLocalConfig seeds missing files once (outside check mode) and is ok when present', () => {
    let initCalls = 0;
    const fakeInit = () => { initCalls++; return { written: ['x'] }; };
    const missing = { secretsPath: '/no/such/secrets.env.tpl', localConfigPath: '/no/such/sync.json' };
    const seeded = captureSteps(() => ensureLocalConfig({ check: false, ...missing, configInit: fakeInit }));
    assert.equal(seeded.result.status, 'changed');
    assert.equal(initCalls, 1);
    const present = captureSteps(() => ensureLocalConfig({
      check: false,
      existsSync: () => true,
      ...missing,
      configInit: fakeInit,
    }));
    assert.equal(present.result.status, 'ok');
    assert.equal(initCalls, 1, 'no seeding when both files exist');
  });

  it('ensureGitHooksPath sets core.hooksPath only when unset', () => {
    const calls = [];
    const runGit = (args) => {
      calls.push([...args]);
      if (args[1] === '--get') return { status: 1, out: '' };
      return { status: 0, out: '' };
    };
    const res = captureSteps(() => ensureGitHooksPath({ check: false, runGit }));
    assert.equal(res.result.status, 'changed');
    assert.deepEqual(calls, [
      ['config', '--get', 'core.hooksPath'],
      ['config', 'core.hooksPath', '.githooks'],
    ]);
  });

  it('ensureGitHooksPath leaves an existing value unchanged and reports drift in check mode', () => {
    const calls = [];
    const runSet = (args) => {
      calls.push([...args]);
      if (args[1] === '--get') return { status: 0, out: 'C:/some/other/hooks' };
      return { status: 0, out: '' };
    };
    const existing = captureSteps(() => ensureGitHooksPath({ check: false, runGit: runSet }));
    assert.equal(existing.result.status, 'ok');
    assert.equal(existing.result.hooksPath, 'C:/some/other/hooks');
    assert.deepEqual(calls, [['config', '--get', 'core.hooksPath']], 'never overwrite an existing hooksPath');

    const driftCalls = [];
    const runUnset = (args) => { driftCalls.push([...args]); return { status: 1, out: '' }; };
    const drift = captureSteps(() => ensureGitHooksPath({ check: true, runGit: runUnset }));
    assert.equal(drift.result.status, 'drift');
    assert.deepEqual(driftCalls, [['config', '--get', 'core.hooksPath']], 'check mode must not write git config');
  });

  it('setup usage documents the new-machine flow and headless op signing', () => {
    const { usage } = require('./setup-machine.cjs');
    const text = usage();
    assert.match(text, /mise run config:init/);
    assert.match(text, /mise run setup:check/);
    assert.match(text, /OP_SERVICE_ACCOUNT_TOKEN/);
    assert.match(text, /one `op.*\\process|single `op` process|one batch/i);
  });

  it('reporter counters are resettable between runs', () => {
    const setupMachine = require('./setup-machine.cjs');
    setupMachine.reporter.reset();
    const drifted = captureSteps(() => ensureGitHooksPath({ check: true, runGit: () => ({ status: 1, out: '' }) }));
    assert.equal(drifted.result.status, 'drift');
    assert.equal(setupMachine.reporter.counts().drift, 1);
    setupMachine.reporter.reset();
    assert.deepEqual(setupMachine.reporter.counts(), { ok: 0, changed: 0, drift: 0, skip: 0, fail: 0 });
  });

  it('every mise task named by setup-machine and rules-sync exists in mise.toml', () => {
    const files = ['setup-machine.cjs', path.join('obsidian-plugins', 'rules-sync.cjs')]
      .map((file) => path.join(__dirname, file));
    assert.deepEqual(missingMiseTasks(files), []);
  });
});
