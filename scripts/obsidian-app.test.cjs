'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const obsApp = require('./obsidian-app.cjs');

test('isObsidianRunning checks tasklist on win32 and pgrep on darwin/linux without invoking CLI', () => {
  const winYes = obsApp.isObsidianRunning({
    platform: 'win32',
    spawnSync: (cmd, args) => {
      assert.equal(cmd, 'tasklist');
      assert.ok(args.includes('IMAGENAME eq Obsidian.exe'));
      return { status: 0, stdout: '"Obsidian.exe","1234","Console","1","100,000 K"\r\n' };
    },
  });
  assert.equal(winYes, true);

  const winNo = obsApp.isObsidianRunning({
    platform: 'win32',
    spawnSync: () => ({ status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' }),
  });
  assert.equal(winNo, false);

  const macYes = obsApp.isObsidianRunning({
    platform: 'darwin',
    spawnSync: (cmd, args) => {
      assert.equal(cmd, 'pgrep');
      assert.deepEqual(args, ['-x', 'Obsidian']);
      return { status: 0, stdout: '999\n' };
    },
  });
  assert.equal(macYes, true);

  const linuxNo = obsApp.isObsidianRunning({
    platform: 'linux',
    spawnSync: (cmd, args) => {
      assert.equal(cmd, 'pgrep');
      assert.deepEqual(args, ['-x', 'obsidian']);
      return { status: 1, stdout: '' };
    },
  });
  assert.equal(linuxNo, false);
});

test('launchObsidianMinimized uses CreateProcessW with SW_SHOWMINNOACTIVE (7) on Windows', () => {
  const calls = [];
  const res = obsApp.launchObsidianMinimized('C:\\Fake\\Obsidian.exe', {
    platform: 'win32',
    spawnSync: (cmd, args) => {
      calls.push([cmd, args]);
      return { status: 0, stdout: '4321\r\n', stderr: '' };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.pid, 4321);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'powershell.exe');
  const script = calls[0][1][3];
  assert.match(script, /CreateProcess/);
  assert.match(script, /wShowWindow\s*=\s*7/);
  assert.match(script, /ShowWindowAsync\(hWnd,\s*7\)/);
});

test('launchObsidianMinimized falls back to Start-Process -WindowStyle Minimized if Add-Type fails on Windows', () => {
  const calls = [];
  const res = obsApp.launchObsidianMinimized('C:\\Fake\\Obsidian.exe', {
    platform: 'win32',
    spawnSync: (cmd, args) => {
      calls.push([cmd, args]);
      if (calls.length === 1) return { status: 1, stdout: '', stderr: 'Add-Type blocked' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.fallback, 'Start-Process');
  assert.equal(calls.length, 2);
  assert.match(calls[1][1][3], /Start-Process -FilePath 'C:\\Fake\\Obsidian\.exe' -WindowStyle Minimized/);
});

test('launchObsidianMinimized uses open -g -j -a Obsidian on macOS and detached spawn on Linux', () => {
  let macCall = null;
  const macRes = obsApp.launchObsidianMinimized('open', {
    platform: 'darwin',
    spawn: (cmd, args, opts) => {
      macCall = { cmd, args, opts };
      return { unref() {} };
    },
  });
  assert.equal(macRes.ok, true);
  assert.equal(macCall.cmd, 'open');
  assert.deepEqual(macCall.args, ['-g', '-j', '-a', 'Obsidian']);
  assert.equal(macCall.opts.detached, true);

  let linuxCall = null;
  const linuxRes = obsApp.launchObsidianMinimized('/usr/bin/obsidian', {
    platform: 'linux',
    spawn: (cmd, args, opts) => {
      linuxCall = { cmd, args, opts };
      return { unref() {} };
    },
  });
  assert.equal(linuxRes.ok, true);
  assert.equal(linuxCall.cmd, '/usr/bin/obsidian');
  assert.deepEqual(linuxCall.args, []);
  assert.equal(linuxCall.opts.detached, true);
});

test('ensureObsidianRunning never invokes Obsidian CLI when app is closed and noLaunch is true', () => {
  let cliCalled = false;
  const res = obsApp.ensureObsidianRunning('C:\\Fake\\Obsidian.com', {
    isRunning: () => false,
    noLaunch: true,
    runCli: () => {
      cliCalled = true;
      return { status: 0, stdout: '1.15.1' };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.launched, false);
  assert.equal(cliCalled, false);
});

test('ensureObsidianRunning launches minimized before calling CLI, then minimizes windows once ready', () => {
  const events = [];
  let running = false;
  const res = obsApp.ensureObsidianRunning('C:\\Fake\\Obsidian.com', {
    obsExe: 'C:\\Fake\\Obsidian.exe',
    isRunning: () => running,
    launchApp: (exe) => {
      events.push(`launch:${exe}`);
      running = true;
    },
    runCli: (cliPath, args) => {
      events.push(`cli:${args[0]}`);
      if (args[0] === 'version') {
        assert.equal(running, true, 'Obsidian.com must not be called before minimized launch');
        return { status: 0, stdout: '1.15.1 (installer 1.15.1)', stderr: '', out: '1.15.1' };
      }
      return { status: 0, stdout: '=> {"ok":true,"minimized":1,"total":1}', stderr: '', out: '' };
    },
    skipWin32Minimize: true,
    sleep: () => {},
    launchTimeoutMs: 50,
    pollMs: 1,
  });

  assert.equal(res.ok, true);
  assert.equal(res.launched, true);
  assert.equal(events[0], 'launch:C:\\Fake\\Obsidian.exe');
  assert.equal(events[1], 'cli:version');
  assert.equal(events[2], 'cli:eval');
});

test('openVaultMinimized skips obsidian://open when vault already responds to CLI eval', () => {
  let uriFired = false;
  const res = obsApp.openVaultMinimized(path.resolve('C:\\TestVaults\\Notes'), {
    cliPath: 'C:\\Fake\\Obsidian.com',
    isRunning: () => true,
    runCli: (_cli, args) => {
      if (args[0] === 'version') return { status: 0, stdout: '1.15.1', stderr: '', out: '1.15.1' };
      return { status: 0, stdout: '=> Notes', stderr: '', out: '=> Notes' };
    },
    openVault: () => {
      uriFired = true;
      return { status: 0 };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.alreadyOpen, true);
  assert.equal(uriFired, false);
});

test('openVaultMinimized launches Obsidian minimized before obsidian://open and re-minimizes after', () => {
  const events = [];
  let running = false;
  let vaultOpen = false;
  const res = obsApp.openVaultMinimized(path.resolve('C:\\TestVaults\\Work'), {
    cliPath: 'C:\\Fake\\Obsidian.com',
    obsExe: 'C:\\Fake\\Obsidian.exe',
    isRunning: () => running,
    launchApp: () => {
      events.push('launch');
      running = true;
    },
    runCli: (_cli, args) => {
      if (args[0] === 'version') {
        events.push('version');
        return { status: 0, stdout: '1.15.1', stderr: '', out: '1.15.1' };
      }
      const codeArg = args.find((a) => a.startsWith('code=')) || '';
      if (codeArg.includes('BrowserWindow')) {
        events.push('minimize-eval');
        return { status: 0, stdout: '=> {"ok":true,"minimized":1,"total":1}', stderr: '', out: '' };
      }
      if (!vaultOpen) {
        events.push('probe-unopened');
        // Real Obsidian.com behavior: exits 0 with Error text when vault is not open
        return { status: 0, stdout: 'Error: Command "eval" not found.', stderr: '', out: 'Error: Command "eval" not found.' };
      }
      return { status: 0, stdout: '=> Work', stderr: '', out: '=> Work' };
    },
    openVault: () => {
      assert.equal(running, true, 'Obsidian must be launched minimized before obsidian://open');
      events.push('open-uri');
      vaultOpen = true;
      return { status: 0 };
    },
    skipWin32Minimize: true,
    sleep: () => {},
    launchTimeoutMs: 50,
    minimizeTimeoutMs: 50,
    pollMs: 1,
  });

  assert.equal(res.ok, true);
  assert.equal(res.alreadyOpen, false);
  assert.deepEqual(events, ['launch', 'version', 'minimize-eval', 'probe-unopened', 'open-uri', 'minimize-eval']);
});

test('openVaultMinimized uses registered vault path and name casing from obsidian.json', () => {
  const registeredPath = path.resolve(path.join('vaults', 'Personal'));
  const lowerPath = path.resolve(path.join('vaults', 'personal'));
  const obsJson = {
    vaults: {
      a: { path: registeredPath, open: false },
    },
  };
  let openedPath = null;
  const cliVaultArgs = [];
  let vaultOpen = false;
  const res = obsApp.openVaultMinimized(lowerPath, {
    vaultName: 'personal',
    obsJson,
    cliPath: 'C:\\Fake\\Obsidian.com',
    isRunning: () => true,
    runCli: (_cli, args) => {
      if (args[0] === 'version') return { status: 0, stdout: '1.15.1', stderr: '', out: '1.15.1' };
      const vaultArg = args.find((a) => a.startsWith('vault='));
      if (vaultArg) cliVaultArgs.push(vaultArg);
      const codeArg = args.find((a) => a.startsWith('code=')) || '';
      if (codeArg.includes('BrowserWindow')) {
        return { status: 0, stdout: '=> {"ok":true,"minimized":1,"total":1}', stderr: '', out: '' };
      }
      return vaultOpen
        ? { status: 0, stdout: '=> Personal', stderr: '', out: '=> Personal' }
        : { status: 0, stdout: 'Error: Command "eval" not found.', stderr: '', out: '' };
    },
    openVault: (dir) => {
      openedPath = dir;
      vaultOpen = true;
      return { status: 0 };
    },
    skipWin32Minimize: true,
    sleep: () => {},
    minimizeTimeoutMs: 50,
    pollMs: 1,
  });

  assert.equal(res.ok, true);
  assert.equal(res.alreadyOpen, false);
  if (process.platform === 'win32') {
    assert.equal(openedPath, registeredPath);
    assert.ok(cliVaultArgs.every((a) => a === 'vault=Personal'), `expected vault=Personal, got ${cliVaultArgs.join(', ')}`);
  }
});

test('registeredVaults, openVaultPaths and findRegisteredVault read a fake obsidian.json registry', () => {
  const obsJson = {
    vaults: {
      a: { path: path.join('vaults', 'Notes'), open: true },
      b: { path: path.join('vaults', 'Work'), open: false },
      c: {},
    },
  };
  const list = obsApp.registeredVaults(obsJson);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], { id: 'a', path: path.resolve(path.join('vaults', 'Notes')), name: 'Notes', open: true });
  assert.deepEqual(obsApp.openVaultPaths(obsJson), [path.resolve(path.join('vaults', 'Notes'))]);
  assert.equal(obsApp.findRegisteredVault(path.join('vaults', 'Work'), obsJson).id, 'b');
  assert.equal(obsApp.findRegisteredVault(path.join('vaults', 'Nope'), obsJson), null);
  assert.deepEqual(obsApp.registeredVaults(null), []);
  assert.deepEqual(obsApp.openVaultPaths({}), []);
});

test('getObsidianJsonPath honours OBSIDIAN_JSON_PATH and the per-OS app config dir', () => {
  assert.equal(
    obsApp.getObsidianJsonPath({ env: { OBSIDIAN_JSON_PATH: '/x/obsidian.json' } }),
    '/x/obsidian.json',
  );
  assert.equal(
    obsApp.getObsidianJsonPath({ env: {}, platform: 'darwin', homedir: '/home/user' }),
    path.join('/home/user', 'Library', 'Application Support', 'obsidian', 'obsidian.json'),
  );
  assert.equal(
    obsApp.getObsidianJsonPath({ env: {}, platform: 'linux', homedir: '/home/user' }),
    path.join('/home/user', '.config', 'obsidian', 'obsidian.json'),
  );
});

test('evalInVault builds vault=/eval/code= args and delegates to runCli', () => {
  const seen = [];
  const res = obsApp.evalInVault('C:\\Fake\\Obsidian.com', 'Notes', 'app.vault.getName()', {
    runCli: (cli, args) => {
      seen.push([cli, args]);
      return { status: 0, stdout: '=> Notes' };
    },
  });
  assert.deepEqual(seen, [['C:\\Fake\\Obsidian.com', ['vault=Notes', 'eval', 'code=app.vault.getName()']]]);
  assert.equal(res.status, 0);

  const seenNoVault = [];
  obsApp.evalInVault('cli', null, '1+1', {
    runCli: (_cli, args) => {
      seenNoVault.push(args);
      return { status: 0 };
    },
  });
  assert.deepEqual(seenNoVault, [['eval', 'code=1+1']]);
});

test('findObsidianExe falls back to PATH on win32', () => {
  const exePath = path.win32.join('C:\\Tools', 'Obsidian.exe');
  const found = obsApp.findObsidianExe({
    platform: 'win32',
    env: { PATH: 'C:\\Tools' },
    existsSync: (p) => p === exePath,
  });
  assert.equal(found, exePath);
});

test('minimizeObsidianWindowsWin32 spawns the shared minimize script', () => {
  const calls = [];
  const res = obsApp.minimizeObsidianWindowsWin32({
    platform: 'win32',
    spawnSync: (cmd, args) => {
      calls.push([cmd, args]);
      return { status: 0, stdout: '2\n' };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.count, 2);
  const script = calls[0][1][3];
  assert.match(script, /\[ObsidianMinimizer\]::MinimizeAll\(\)/);
  assert.match(script, /ShowWindowAsync\(hWnd,\s*7\)/);
});

test('isObsidianRunning fails closed when the injected spawnSync reports an error (processLib normalisation)', () => {
  const res = obsApp.isObsidianRunning({
    platform: 'win32',
    spawnSync: () => ({ error: new Error('no tasklist'), stdout: '"Obsidian.exe","1"\r\n' }),
  });
  assert.equal(res, false);
});
