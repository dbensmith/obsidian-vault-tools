'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir, cleanupDir } = require('../lib/test-helpers.cjs');
const systemd = require('./systemd.cjs');
const {
  renderUnits,
  renderServiceUnit,
  renderTimerUnit,
  resolveSyncInterval,
  quoteSystemdArg,
  systemdUserDir,
  checkLinger,
  ensureSystemdTimer,
} = systemd;

const NODE_WITH_SPACE = '/home/user/.local/share/mise/installs/node/26/bin/node';
const NODE_IN_SPACED_DIR = '/home/user/my tools/mise/node bin/node';
const SCRIPT = '/home/user/my tools/obsidian-vault-tools/scripts/headless/lint-then-sync.cjs';

// Stateful fake systemctl/loginctl: `enabled` flips on `enable --now`.
function fakeSystemctl({ linger = 'yes' } = {}) {
  const calls = [];
  let enabled = false;
  let active = false;
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'loginctl') {
      return { status: 0, out: args.includes('show-user') ? `Linger=${linger}` : '' };
    }
    if (cmd !== 'systemctl') return { status: 1, out: `unexpected command ${cmd}` };
    const action = args[1];
    if (action === 'daemon-reload') return { status: 0, out: '' };
    if (action === 'enable') { enabled = true; active = true; return { status: 0, out: '' }; }
    if (action === 'is-enabled') return enabled ? { status: 0, out: 'enabled' } : { status: 1, out: 'disabled' };
    if (action === 'is-active') return active ? { status: 0, out: 'active' } : { status: 3, out: 'inactive' };
    return { status: 1, out: `unexpected systemctl ${action}` };
  };
  return { calls, run, state: () => ({ enabled, active }) };
}

function installOpts(home, fake, extra = {}) {
  return {
    homedir: home,
    env: {},
    user: 'alice',
    systemdRunning: true,
    nodePath: NODE_WITH_SPACE,
    scriptPath: '/home/user/obsidian-vault-tools/scripts/headless/lint-then-sync.cjs',
    run: fake.run,
    ...extra,
  };
}

describe('systemd unit rendering', () => {
  it('renders the service as a oneshot Nice=10 unit running the absolute node + script paths', () => {
    const service = renderServiceUnit({
      nodePath: NODE_WITH_SPACE,
      scriptPath: SCRIPT,
      workingDirectory: '/home/user/my tools/obsidian-vault-tools',
    });
    assert.match(service, /^\[Unit\]/m);
    assert.match(service, /^Type=oneshot$/m);
    assert.match(service, /^Nice=10$/m);
    assert.match(service, /^ExecStart=/m);
    // Paths are double-quoted so spaces survive systemd's Exec parsing.
    assert.ok(service.includes(`ExecStart="${NODE_WITH_SPACE}" "${SCRIPT}"`), service);
    assert.ok(service.includes(`WorkingDirectory="/home/user/my tools/obsidian-vault-tools"`), service);
    assert.ok(!service.includes('{{'), 'no placeholders left');
    assert.ok(!service.includes('--continuous'));
  });

  it('renders the timer with OnBootSec=2min, Persistent=true, and the configured interval', () => {
    const custom = renderTimerUnit({
      cfg: { headless: { syncInterval: '7min' } },
      nodePath: NODE_WITH_SPACE,
      scriptPath: SCRIPT,
    });
    assert.match(custom, /^OnBootSec=2min$/m);
    assert.match(custom, /^OnUnitActiveSec=7min$/m);
    assert.match(custom, /^Persistent=true$/m);
    assert.match(custom, /^Unit=obsidian-vault-tools-sync\.service$/m);
    assert.match(custom, /^WantedBy=timers\.target$/m);
    assert.ok(!custom.includes('{{'));

    const fallback = renderTimerUnit({ nodePath: NODE_WITH_SPACE, scriptPath: SCRIPT });
    assert.match(fallback, /^OnUnitActiveSec=3min$/m);

    // The timer alone needs no node resolution.
    assert.match(
      renderTimerUnit({ cfg: { headless: { syncInterval: '9min' } } }),
      /^OnUnitActiveSec=9min$/m,
    );
  });

  it('resolveSyncInterval reads headless.syncInterval, defaults to 3min, and rejects unit injection', () => {
    assert.equal(resolveSyncInterval({ headless: { syncInterval: '5min' } }), '5min');
    assert.equal(resolveSyncInterval({}), '3min');
    assert.equal(resolveSyncInterval({ headless: {} }), '3min');
    assert.equal(resolveSyncInterval({}, { syncInterval: '45s' }), '45s');
    assert.throws(
      () => resolveSyncInterval({ headless: { syncInterval: '3min\nEvil=1' } }),
      /invalid headless\.syncInterval/,
    );
    assert.throws(() => resolveSyncInterval({ headless: { syncInterval: 'soonish' } }), /invalid headless\.syncInterval/);
  });

  it('quotes absolute paths correctly (spaces, quotes, %, backslashes) and rejects relative/newline paths', () => {
    assert.equal(quoteSystemdArg('/home/user/plain/node'), '"/home/user/plain/node"');
    assert.equal(quoteSystemdArg(NODE_IN_SPACED_DIR), `"${NODE_IN_SPACED_DIR}"`);
    assert.equal(quoteSystemdArg('/home/user/100%/node'), '"/home/user/100%%/node"');
    assert.equal(quoteSystemdArg('/home/user/a"b/node'), '"/home/user/a\\"b/node"');
    assert.throws(() => quoteSystemdArg('/home/user/a\nb/node'), /must not contain a newline/);
    assert.throws(
      () => renderUnits({ nodePath: 'relative/node', scriptPath: SCRIPT }),
      /nodePath must be an absolute path/,
    );
    assert.throws(
      () => renderUnits({ nodePath: NODE_WITH_SPACE, scriptPath: 'relative/script.cjs' }),
      /scriptPath must be an absolute path/,
    );
  });

  it('renders units into ~/.config/systemd/user by default', () => {
    const home = tmpDir('systemd-home-');
    try {
      assert.equal(
        systemdUserDir({ homedir: home, env: {} }),
        path.join(home, '.config', 'systemd', 'user'),
      );
      // DOC-10: a set (trimmed) XDG_CONFIG_HOME is honoured under every
      // platform; a blank one falls back to ~/.config.
      assert.equal(
        systemdUserDir({ homedir: home, env: { XDG_CONFIG_HOME: ' /xdg-config ' } }),
        path.join('/xdg-config', 'systemd', 'user'),
      );
      assert.equal(
        systemdUserDir({ homedir: home, env: { XDG_CONFIG_HOME: '   ' } }),
        path.join(home, '.config', 'systemd', 'user'),
      );
    } finally {
      cleanupDir(home);
    }
  });

  it('the tracked templates on disk are the ones being rendered', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const serviceTemplate = fs.readFileSync(path.join(repoRoot, 'systemd', 'obsidian-vault-tools-sync.service'), 'utf8');
    const timerTemplate = fs.readFileSync(path.join(repoRoot, 'systemd', 'obsidian-vault-tools-sync.timer'), 'utf8');
    assert.match(serviceTemplate, /\{\{nodePath\}\}/);
    assert.match(serviceTemplate, /\{\{scriptPath\}\}/);
    assert.match(timerTemplate, /\{\{syncInterval\}\}/);
    assert.match(timerTemplate, /^Unit=\{\{serviceUnit\}\}$/m);
    assert.match(timerTemplate, /^OnBootSec=2min$/m);
    assert.match(timerTemplate, /^Persistent=true$/m);
    // The tracked config carries the default interval and the sync-safety defaults.
    const cfg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config', 'sync.config.json'), 'utf8'));
    assert.equal(cfg.headless.syncInterval, '3min');
    assert.ok(cfg.defaults.configs.includes('community-plugin'));
    assert.ok(cfg.defaults.configs.includes('community-plugin-data'));
  });
});

describe('systemd timer install/check (fake systemctl)', () => {
  it('installs both units, reloads, and enables the timer; a second run rewrites nothing', () => {
    const home = tmpDir('systemd-install-');
    try {
      const fake = fakeSystemctl();
      const first = ensureSystemdTimer(installOpts(home, fake));
      assert.equal(first.status, 'changed', JSON.stringify(first));
      const dir = systemdUserDir({ homedir: home, env: {} });
      const serviceFile = path.join(dir, 'obsidian-vault-tools-sync.service');
      const timerFile = path.join(dir, 'obsidian-vault-tools-sync.timer');
      assert.ok(fs.existsSync(serviceFile));
      assert.ok(fs.existsSync(timerFile));
      assert.match(fs.readFileSync(timerFile, 'utf8'), /^OnUnitActiveSec=3min$/m);
      assert.match(fs.readFileSync(serviceFile, 'utf8'), /^Type=oneshot$/m);
      assert.deepEqual(
        fake.calls.filter((c) => c[0] === 'systemctl').map((c) => c.slice(1)),
        [['--user', 'daemon-reload'], ['--user', 'enable', '--now', 'obsidian-vault-tools-sync.timer']],
      );

      // Backdate both files: an idempotent re-run must not rewrite them.
      const past = new Date(Date.now() - 86400000);
      fs.utimesSync(serviceFile, past, past);
      fs.utimesSync(timerFile, past, past);
      const callsBefore = fake.calls.length;
      const second = ensureSystemdTimer(installOpts(home, fake));
      assert.equal(second.status, 'ok', JSON.stringify(second));
      assert.deepEqual(second.changedFiles, []);
      assert.equal(Math.floor(fs.statSync(serviceFile).mtimeMs), past.getTime());
      assert.equal(Math.floor(fs.statSync(timerFile).mtimeMs), past.getTime());
      const secondRun = fake.calls.slice(callsBefore);
      assert.ok(!secondRun.some((c) => c.includes('daemon-reload')), 'no reload when nothing changed');
      assert.ok(secondRun.some((c) => c[0] === 'systemctl' && c.includes('enable')), 'timer still ensured enabled');
    } finally {
      cleanupDir(home);
    }
  });

  it('warns about linger with the sudo command and never runs sudo', () => {
    const home = tmpDir('systemd-linger-');
    try {
      const fake = fakeSystemctl({ linger: 'no' });
      const res = ensureSystemdTimer(installOpts(home, fake));
      assert.equal(res.linger.enabled, false);
      assert.equal(res.linger.command, 'sudo loginctl enable-linger alice');
      assert.match(JSON.stringify(res.reasons), /sudo loginctl enable-linger alice/);
      assert.ok(fake.calls.some((c) => c[0] === 'loginctl' && c.includes('show-user')));
      assert.ok(!fake.calls.some((c) => c[0] === 'sudo'), 'setup must never run sudo');

      const direct = checkLinger({ user: 'alice', run: fake.run });
      assert.equal(direct.enabled, false);
      assert.equal(direct.command, 'sudo loginctl enable-linger alice');
    } finally {
      cleanupDir(home);
    }
  });

  it('skips cleanly (writing nothing, calling nothing) when systemd is not running', () => {
    const home = tmpDir('systemd-absent-');
    try {
      const fake = fakeSystemctl();
      const res = ensureSystemdTimer(installOpts(home, fake, { systemdRunning: false }));
      assert.equal(res.status, 'skip');
      assert.match(res.reason, /systemd is not running/);
      assert.match(res.reason, /\[boot\] systemd=true/);
      assert.deepEqual(fake.calls, []);
      assert.equal(fs.existsSync(path.join(home, '.config')), false);

      const checked = ensureSystemdTimer(installOpts(home, fake, { systemdRunning: false, check: true }));
      assert.equal(checked.status, 'skip', 'check mode skips too, instead of reporting drift');
    } finally {
      cleanupDir(home);
    }
  });

  it('check mode reports missing/different units, disabled/inactive timer, and linger off as drift', () => {
    const home = tmpDir('systemd-drift-');
    try {
      const fake = fakeSystemctl({ linger: 'no' });
      const missing = ensureSystemdTimer(installOpts(home, fake, { check: true }));
      assert.equal(missing.status, 'drift');
      assert.match(missing.driftReasons.join('\n'), /obsidian-vault-tools-sync\.service is missing/);
      assert.match(missing.driftReasons.join('\n'), /obsidian-vault-tools-sync\.timer is missing/);
      assert.match(missing.driftReasons.join('\n'), /timer is not enabled/);
      assert.match(missing.driftReasons.join('\n'), /timer is not active/);
      assert.match(missing.driftReasons.join('\n'), /linger is off/);
      assert.equal(fs.existsSync(path.join(home, '.config')), false, 'check mode writes nothing');

      ensureSystemdTimer(installOpts(home, fake));
      const dir = systemdUserDir({ homedir: home, env: {} });
      const timerFile = path.join(dir, 'obsidian-vault-tools-sync.timer');
      fs.appendFileSync(timerFile, '# tampered\n', 'utf8');
      const tampered = ensureSystemdTimer(installOpts(home, fake, { check: true }));
      assert.equal(tampered.status, 'drift');
      assert.match(tampered.driftReasons.join('\n'), /obsidian-vault-tools-sync\.timer differs/);
      assert.ok(!tampered.driftReasons.some((r) => /not enabled/.test(r)), 'timer is enabled after install');
    } finally {
      cleanupDir(home);
    }
  });

  it('uses headless.syncInterval from cfg for the installed timer', () => {
    const home = tmpDir('systemd-interval-');
    try {
      const fake = fakeSystemctl();
      const res = ensureSystemdTimer(installOpts(home, fake, { cfg: { headless: { syncInterval: '10min' } } }));
      assert.equal(res.syncInterval, '10min');
      const timerFile = path.join(
        systemdUserDir({ homedir: home, env: {} }),
        'obsidian-vault-tools-sync.timer',
      );
      assert.match(fs.readFileSync(timerFile, 'utf8'), /^OnUnitActiveSec=10min$/m);
    } finally {
      cleanupDir(home);
    }
  });
});

describe('setup-machine headless timer integration', () => {
  it('ensureHeadlessSyncTimer installs via setup-machine and warns (without sudo) when linger is off', () => {
    const home = tmpDir('systemd-setup-');
    try {
      const setupMachine = require('../setup-machine.cjs');
      const fake = fakeSystemctl({ linger: 'no' });
      const lines = [];
      const originalLog = console.log;
      console.log = (m) => lines.push(String(m));
      let res;
      try {
        res = setupMachine.ensureHeadlessSyncTimer({
          cfg: { headless: { syncInterval: '4min' } },
          homedir: home,
          env: {},
          user: 'alice',
          systemdRunning: true,
          nodePath: NODE_WITH_SPACE,
          run: fake.run,
          check: false,
        });
      } finally {
        console.log = originalLog;
      }
      assert.equal(res.status, 'changed', JSON.stringify(res));
      const text = lines.join('\n');
      assert.match(text, /Headless sync timer/);
      assert.match(text, /sudo loginctl enable-linger alice/);
      assert.ok(!fake.calls.some((c) => c[0] === 'sudo'));
      const timerFile = path.join(
        systemdUserDir({ homedir: home, env: {} }),
        'obsidian-vault-tools-sync.timer',
      );
      assert.match(fs.readFileSync(timerFile, 'utf8'), /^OnUnitActiveSec=4min$/m);

      // Check mode against the installed units: no drift except linger.
      const checked = setupMachine.ensureHeadlessSyncTimer({
        cfg: { headless: { syncInterval: '4min' } },
        homedir: home,
        env: {},
        user: 'alice',
        systemdRunning: true,
        nodePath: NODE_WITH_SPACE,
        run: fake.run,
        check: true,
      });
      assert.equal(checked.status, 'drift');
      assert.equal(checked.linger.enabled, false);
    } finally {
      cleanupDir(home);
    }
  });

  it('headlessSync installs the timer; desktopSync does not', async () => {
    const home = tmpDir('systemd-roles-');
    try {
      const setupMachine = require('../setup-machine.cjs');
      // Platform-built vault path under the fake home: the configured
      // vault path must string-match [vaultPath] (the open-vault list) on
      // the host, or setup thinks the vault is closed and tries to open
      // it for real (xdg-open on Linux).
      const vaultPath = path.join(home, 'Obsidian', 'Notes');
      const fakeCliPath = path.join(home, 'Fake', 'Obsidian.com');
      // Fake Obsidian CLI transport: readiness probes and Sync-status
      // probes get their distinct canned answers; anything else succeeds.
      const fakeCliRun = (connected) => (cmd, args = []) => {
        if (!String(cmd).includes('Obsidian')) return { status: 0, out: 'ok' };
        const joined = args.join(' ');
        if (joined.includes('metadataCache.initialized')) {
          return { status: 0, out: '=> {"init":true,"syncInit":true}' };
        }
        return { status: 0, out: `=> {"connected":${connected},"vaultName":"Notes"}` };
      };
      const vault = {
        folder: 'Notes',
        remoteVault: 'Notes',
        path: vaultPath,
        sync: {
          mode: 'bidirectional',
          conflictStrategy: 'merge',
          fileTypes: ['image'],
          configs: ['app', 'community-plugin', 'community-plugin-data'],
          excludedFolders: [],
        },
      };
      const { path: _p, ...vaultEntry } = vault;
      const configFile = path.join(home, 'sync.config.json');
      fs.writeFileSync(configFile, JSON.stringify({
        root: path.join(home, 'Obsidian'),
        deviceName: 'test-host',
        vaults: [vaultEntry],
      }), 'utf8');
      const cfgFiles = { configFile, localConfigFile: path.join(home, 'missing.local.json') };
      const fastOpts = {
        timeoutMs: 20,
        pollMs: 1,
        sleep: async () => {},
        skipPluginDeploy: true,
        isRunning: () => true,
        skipWin32Minimize: true,
        // Injected opener guard: setup must take the vault opener from
        // opts in tests; no test may launch a real program (xdg-open).
        openVault: () => ({ status: 0, out: '' }),
        cliPath: fakeCliPath,
      };
      const unitsDir = () => path.join(home, '.config', 'systemd', 'user');

      // Desktop first: no timer units may appear.
      const desktopCommon = {
        obLinked: () => false,
        run: fakeCliRun(true),
      };
      await setupMachine.desktopSync(desktopCommon, [vaultPath], {
        ...fastOpts,
        ...cfgFiles,
        check: false,
        obsJson: { cli: true, vaults: { id1: { path: vaultPath, open: true } } },
        systemdRunning: true,
        homedir: home,
        env: {},
        user: 'alice',
        nodePath: NODE_WITH_SPACE,
        run: fakeSystemctl().run,
      });
      assert.equal(fs.existsSync(unitsDir()), false, 'desktop role must not install the timer');

      // Headless: timer installed after the vault sync steps.
      const fake = fakeSystemctl();
      const headlessCommon = {
        obAccountCheck: () => ({ result: 'ok', out: '"Notes"' }),
        obLinked: () => true,
        run: fakeCliRun(false),
      };
      await setupMachine.headlessSync(headlessCommon, [vaultPath], {
        ...fastOpts,
        ...cfgFiles,
        check: false,
        systemdRunning: true,
        homedir: home,
        env: {},
        user: 'alice',
        nodePath: NODE_WITH_SPACE,
        run: fake.run,
      });
      assert.ok(fs.existsSync(path.join(unitsDir(), 'obsidian-vault-tools-sync.timer')));
      assert.ok(fs.existsSync(path.join(unitsDir(), 'obsidian-vault-tools-sync.service')));
      assert.ok(fake.calls.some((c) => c[0] === 'systemctl' && c.includes('enable')));
    } finally {
      cleanupDir(home);
    }
  });
});
