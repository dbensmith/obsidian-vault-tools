'use strict';
// Shared helper for discovering, launching (minimized, without stealing focus), and querying
// the Obsidian desktop app + official Obsidian CLI (`Obsidian.com` / `obsidian`).
//
// Invariants:
//   1. Never let `Obsidian.com` / `obsidian` CLI or an `obsidian://` URI be the thing that
//      launches Obsidian. Always check process state first (`isObsidianRunning()`).
//   2. When launching Obsidian because it is not running:
//      - Windows: CreateProcessW with STARTF_USESHOWWINDOW + SW_SHOWMINNOACTIVE (7) so the
//        process starts minimized without activating or stealing foreground focus, followed by
//        a best-effort Electron BrowserWindow.minimize() once CLI responds.
//      - macOS: `open -g -j -a Obsidian` (background + hidden).
//      - Linux: best-effort detached spawn (no universal X11/Wayland minimized-launch flag)
//        followed by Electron BrowserWindow.minimize() once CLI responds.
//   3. When opening a vault (`openVaultMinimized`), always ensure Obsidian is running first,
//      avoid `obsidian://open` if the vault already responds to CLI targeting, and re-minimize
//      via CLI `eval` if `obsidian://open` restored/focused a window.

const path = require('node:path');
const { spawn } = require('node:child_process');

const configLib = require('./lib/config.cjs');
const fsLib = require('./lib/fs.cjs');
const processLib = require('./lib/process.cjs');
const { parseEvalOutput } = require('./lib/obsidian-eval.cjs');

const SW_SHOWMINNOACTIVE = 7;

function getObsidianJsonPath(opts = {}) {
  const env = opts.env || process.env;
  const jsonPath = configLib.trimmedEnvValue(env, 'OBSIDIAN_JSON_PATH');
  if (jsonPath) return jsonPath;
  return path.join(configLib.appConfigDir({
    env,
    platform: opts.platform || process.platform,
    homedir: opts.homedir,
  }), 'obsidian.json');
}

function readObsidianJson(filePath = getObsidianJsonPath()) {
  return fsLib.tryReadJson(filePath).parsed ?? null;
}

// Every vault registered in obsidian.json: [{id, path, name, open}] with
// resolved absolute paths. An absent/unreadable registry yields [].
function registeredVaults(obsJson = readObsidianJson()) {
  if (!obsJson || typeof obsJson !== 'object' || !obsJson.vaults || typeof obsJson.vaults !== 'object') return [];
  return Object.entries(obsJson.vaults)
    .filter(([, entry]) => entry && entry.path)
    .map(([id, entry]) => ({
      id,
      path: path.resolve(entry.path),
      name: path.basename(entry.path),
      open: Boolean(entry.open),
    }));
}

function openVaultPaths(obsJson) {
  return registeredVaults(obsJson).filter((v) => v.open).map((v) => v.path);
}

function findRegisteredVault(vaultDir, obsJson = readObsidianJson()) {
  const target = configLib.pathKey(vaultDir);
  return registeredVaults(obsJson).find((v) => configLib.pathKey(v.path) === target) || null;
}

// Standard Windows install locations for one Obsidian binary name. The
// per-user base is lib/config's machineBaseDir('state') on win32
// ($LOCALAPPDATA or ~/AppData/Local, trimmed); joins are win32 throughout.
function obsidianInstallCandidates(env, opts, filename) {
  const win = path.win32;
  const localBase = configLib.machineBaseDir('state', { env, platform: 'win32', homedir: opts.homedir });
  const programFiles = configLib.trimmedEnvValue(env, 'ProgramFiles') || 'C:\\Program Files';
  return [
    win.join(localBase, 'Programs', 'Obsidian', filename),
    win.join(programFiles, 'Obsidian', filename),
  ];
}

function findOnPath(name, opts, platform, env, exists) {
  // PATH walk only: the mise fallback of lib/process.which is disabled so
  // discovery never spawns `mise which` for the Obsidian binaries.
  return processLib.which(name, {
    env,
    platform,
    homedir: opts.homedir,
    existsSync: exists,
    spawnSync: opts.spawnSync,
    misePath: null,
  });
}

function findObsidianCli(opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const exists = processLib.existsOf(opts);

  const cliOverride = configLib.trimmedEnvValue(env, 'OBSIDIAN_CLI');
  if (cliOverride && exists(cliOverride)) {
    return cliOverride;
  }
  if (platform === 'win32') {
    for (const c of obsidianInstallCandidates(env, opts, 'Obsidian.com')) {
      if (exists(c)) return c;
    }
    return findOnPath('Obsidian.com', opts, platform, env, exists);
  }
  if (platform === 'darwin') {
    const macBin = '/Applications/Obsidian.app/Contents/MacOS/obsidian';
    if (exists(macBin)) return macBin;
  }
  return findOnPath('obsidian', opts, platform, env, exists);
}

function findObsidianExe(opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const exists = processLib.existsOf(opts);

  const exeOverride = configLib.trimmedEnvValue(env, 'OBSIDIAN_EXE');
  if (exeOverride && exists(exeOverride)) {
    return exeOverride;
  }
  if (platform === 'win32') {
    for (const c of obsidianInstallCandidates(env, opts, 'Obsidian.exe')) {
      if (exists(c)) return c;
    }
    // Same PATH fallback as the CLI finder: an Obsidian on PATH but not in
    // a standard install dir must still be launchable.
    return findOnPath('Obsidian.exe', opts, platform, env, exists);
  }
  if (platform === 'darwin') return 'open';
  return 'obsidian';
}

function isObsidianRunning(opts = {}) {
  if (typeof opts.isRunning === 'function') return Boolean(opts.isRunning());
  const platform = opts.platform || process.platform;
  const run = (cmd, args) => processLib.runSync(cmd, args, {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    spawnSync: opts.spawnSync,
  });

  if (platform === 'win32') {
    const r = run('tasklist', ['/FI', 'IMAGENAME eq Obsidian.exe', '/NH', '/FO', 'CSV']);
    if (r.status !== 0) return false;
    return /"Obsidian\.exe"/i.test(r.stdout || '');
  }
  if (platform === 'darwin') {
    return run('pgrep', ['-x', 'Obsidian']).status === 0;
  }
  return run('pgrep', ['-x', 'obsidian']).status === 0;
}

function runObsidianCli(cliPath, args, opts = {}) {
  return processLib.runSync(cliPath, args, {
    timeout: opts.timeout || 30000,
    ...(typeof opts.spawnSync === 'function' ? { spawnSync: opts.spawnSync } : {}),
  });
}

// Run `eval` code in one vault through the Obsidian CLI:
// [vault=<name>, 'eval', 'code=<code>'] (the vault argument is omitted
// when vaultName is falsy). opts.runCli (the (cliPath, args, opts) runner
// shape used across this module) replaces runObsidianCli in tests/callers
// that inject their own transport.
function evalInVault(cliPath, vaultName, code, opts = {}) {
  const runner = typeof opts.runCli === 'function' ? opts.runCli : runObsidianCli;
  const args = [];
  if (vaultName) args.push(`vault=${vaultName}`);
  args.push('eval', `code=${code}`);
  return runner(cliPath, args, { timeout: opts.timeout });
}

// One PowerShell/C# template for both Windows helpers; they differ only in
// the extra launch method (launch kind) and the final entry-point call.
function buildWindowsScript(kind, exePath) {
  const isLaunch = kind === 'launch';
  const className = isLaunch ? 'ObsidianLauncher' : 'ObsidianMinimizer';
  const minimizeMethod = isLaunch ? 'MinimizeObsidianWindows' : 'MinimizeAll';
  const escaped = String(exePath || '').replace(/'/g, "''");
  const launchMembers = isLaunch ? `
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcess(
        string lpApplicationName,
        string lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);
` : '';
  const launchMethod = isLaunch ? `
    public static int StartMinimizedNoActivate(string exePath) {
        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(si);
        si.dwFlags = 0x00000001; // STARTF_USESHOWWINDOW
        si.wShowWindow = ${SW_SHOWMINNOACTIVE}; // SW_SHOWMINNOACTIVE
        PROCESS_INFORMATION pi;
        bool ok = CreateProcess(exePath, null, IntPtr.Zero, IntPtr.Zero, false, 0x00000008, IntPtr.Zero, null, ref si, out pi);
        if (!ok) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        int pid = pi.dwProcessId;
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        // Electron ignores STARTUPINFO.wShowWindow when creating its BrowserWindow;
        // catch the window as soon as it appears and minimize without activating.
        for (int i = 0; i < 60; i++) {
            if (${minimizeMethod}() > 0) {
                Thread.Sleep(250);
                ${minimizeMethod}();
                break;
            }
            Thread.Sleep(50);
        }
        return pid;
    }
` : '';
  const finalCall = isLaunch
    ? `[ObsidianLauncher]::StartMinimizedNoActivate('${escaped}')`
    : '[ObsidianMinimizer]::MinimizeAll()';
  return `
${isLaunch ? `$ErrorActionPreference = 'Stop'\n` : ''}Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
${isLaunch ? 'using System.Threading;\n' : ''}public static class ${className} {
${launchMembers}    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

    public static int ${minimizeMethod}() {
        var pids = new HashSet<uint>();
        foreach (var p in Process.GetProcessesByName("Obsidian")) pids.Add((uint)p.Id);
        int count = 0;
        if (pids.Count == 0) return 0;
        EnumWindows((hWnd, lParam) => {
            uint pid = 0;
            GetWindowThreadProcessId(hWnd, out pid);
            if (pids.Contains(pid) && IsWindowVisible(hWnd) && !IsIconic(hWnd)) {
                ShowWindowAsync(hWnd, ${SW_SHOWMINNOACTIVE});
                count++;
            }
            return true;
        }, IntPtr.Zero);
        return count;
    }
${launchMethod}}
'@
${finalCall}
`.trim();
}

function buildWindowsMinimizedLaunchScript(exePath) {
  return buildWindowsScript('launch', exePath);
}

function buildWindowsMinimizeScript() {
  return buildWindowsScript('minimize');
}

function minimizeObsidianWindowsWin32(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return { ok: true, count: 0 };
  if (typeof opts.minimizeWin32 === 'function') return opts.minimizeWin32();
  const psExe = opts.psExe || 'powershell.exe';
  const r = processLib.runSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', buildWindowsMinimizeScript()], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    spawnSync: opts.spawnSync,
  });
  return { ok: r.status === 0, count: Number((r.stdout || '0').trim()) || 0 };
}

function launchObsidianMinimized(exePath, opts = {}) {
  if (typeof opts.launchApp === 'function') {
    opts.launchApp(exePath);
    return { ok: true };
  }
  const platform = opts.platform || process.platform;
  const spawnFn = opts.spawn || spawn;

  if (platform === 'win32') {
    const psExe = opts.psExe || 'powershell.exe';
    const runPs = (script) => processLib.runSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      spawnSync: opts.spawnSync,
    });
    const r = runPs(buildWindowsMinimizedLaunchScript(exePath));
    if (r.status === 0) {
      const pid = Number((r.stdout || '').trim());
      return { ok: true, pid: Number.isFinite(pid) && pid > 0 ? pid : undefined };
    }
    // Fallback to Start-Process -WindowStyle Minimized if Add-Type is blocked by policy
    const escaped = String(exePath).replace(/'/g, "''");
    const fb = runPs(`Start-Process -FilePath '${escaped}' -WindowStyle Minimized`);
    if (fb.status === 0) return { ok: true, fallback: 'Start-Process' };
    return {
      ok: false,
      reason: (r.stderr || r.stdout || (r.error ? fsLib.errorText(r.error) : '') || 'CreateProcess failed').trim(),
    };
  }

  if (platform === 'darwin') {
    // -g: do not bring application to the foreground; -j: launch app hidden.
    const c = spawnFn('open', ['-g', '-j', '-a', 'Obsidian'], { detached: true, stdio: 'ignore' });
    if (c && typeof c.unref === 'function') c.unref();
    return { ok: true };
  }

  // Linux: best effort — X11/Wayland compositors have no universal minimized-launch flag;
  // callers follow up with minimizeObsidianWindows() once the CLI responds.
  const c = spawnFn(exePath, [], { detached: true, stdio: 'ignore' });
  if (c && typeof c.unref === 'function') c.unref();
  return { ok: true };
}

function minimizeObsidianWindows(cliPath, vaultName = null, opts = {}) {
  const code = '(()=>{try{const {remote}=require("electron");const wins=remote?.BrowserWindow?.getAllWindows?.()||[];let n=0;for(const w of wins){if(!w.isMinimized()){w.minimize();n++;}}return JSON.stringify({ok:true,minimized:n,total:wins.length});}catch(e){return JSON.stringify({ok:false,error:String(e)});}})()';
  const cliRes = evalInVault(cliPath, vaultName, code, { runCli: opts.runCli, timeout: 10000 });
  if ((opts.platform || process.platform) === 'win32' && !opts.skipWin32Minimize) {
    minimizeObsidianWindowsWin32(opts);
  }
  return cliRes;
}

function ensureObsidianRunning(cliPath, opts = {}) {
  const runner = opts.runCli || runObsidianCli;
  const wait = opts.sleep || processLib.sleep;
  const runningNow = isObsidianRunning(opts);

  if (runningNow) {
    const ping = runner(cliPath, ['version'], { timeout: 10000 });
    if (ping.status === 0 && ping.stdout) {
      return { ok: true, launched: false, version: ping.stdout };
    }
    if (opts.noLaunch) {
      return { ok: false, launched: false, reason: ping.out || 'Obsidian process is running but CLI did not respond (--no-launch)' };
    }
    // Process is running (possibly still starting up); wait briefly for CLI before giving up.
    const found = processLib.pollUntil(() => {
      const r = runner(cliPath, ['version'], { timeout: 10000 });
      return r.status === 0 && r.stdout ? { version: r.stdout } : null;
    }, { timeoutMs: opts.launchTimeoutMs ?? 30000, intervalMs: opts.pollMs ?? 500, sleep: wait });
    if (found) return { ok: true, launched: false, version: found.version };
    return { ok: false, launched: false, reason: ping.out || 'Obsidian process is running but CLI timed out' };
  }

  if (opts.noLaunch) {
    return { ok: false, launched: false, reason: 'Obsidian app is not running (--no-launch)' };
  }

  const exe = opts.obsExe || findObsidianExe(opts);
  if (!exe) return { ok: false, launched: false, reason: 'Obsidian executable not found' };

  const launchRes = launchObsidianMinimized(exe, opts);
  if (!launchRes.ok) {
    return { ok: false, launched: false, reason: `failed to launch Obsidian minimized: ${launchRes.reason}` };
  }

  const found = processLib.pollUntil(() => {
    const r = runner(cliPath, ['version'], { timeout: 10000 });
    if (r.status !== 0 || !r.stdout) return null;
    if (opts.minimizeAfterLaunch !== false) {
      minimizeObsidianWindows(cliPath, null, opts);
    }
    return { version: r.stdout };
  }, { timeoutMs: opts.launchTimeoutMs ?? 30000, intervalMs: opts.pollMs ?? 500, sleep: wait });
  if (found) return { ok: true, launched: true, version: found.version };
  return { ok: false, launched: true, reason: 'timed out waiting for Obsidian CLI after minimized launch' };
}

function openVaultUriRaw(vaultDir, opts = {}) {
  if (typeof opts.openVault === 'function') return opts.openVault(vaultDir);
  const platform = opts.platform || process.platform;
  const uri = `obsidian://open?path=${encodeURIComponent(path.resolve(vaultDir))}`;
  const run = (cmd, args) => processLib.runSync(cmd, args, {
    encoding: 'utf8',
    windowsHide: true,
    spawnSync: opts.spawnSync,
  });
  if (platform === 'win32') return run('cmd', ['/c', 'start', '', uri]);
  if (platform === 'darwin') return run('open', ['-g', uri]);
  return run('xdg-open', [uri]);
}

function openVaultMinimized(vaultDir, opts = {}) {
  const cliPath = opts.cliPath || findObsidianCli(opts);
  const obsJson = opts.obsJson !== undefined ? opts.obsJson : readObsidianJson(getObsidianJsonPath(opts));
  const registered = findRegisteredVault(vaultDir, obsJson);
  const resolvedDir = registered ? registered.path : vaultDir;
  const vaultName = registered ? registered.name : (opts.vaultName || path.basename(path.resolve(resolvedDir)));
  const runner = opts.runCli || runObsidianCli;
  const wait = opts.sleep || processLib.sleep;

  // Never let obsidian://open be the thing that launches Obsidian.
  if (cliPath) {
    const running = ensureObsidianRunning(cliPath, opts);
    if (!running.ok) {
      return { ok: false, status: 1, launched: running.launched, reason: running.reason, out: running.reason };
    }
    // If the vault is already open and reachable via CLI, do not fire obsidian://open at all.
    // Note: Obsidian.com exits 0 even when printing "Error: ..." on an unopened vault, so
    // require a real "=> " eval response.
    const probe = evalInVault(cliPath, vaultName, 'app.vault.getName()', { runCli: runner, timeout: 10000 });
    if (probe.status === 0 && parseEvalOutput(probe.stdout) !== null) {
      return { ok: true, status: 0, alreadyOpen: true, launched: running.launched, out: probe.stdout };
    }
  } else if (!isObsidianRunning(opts)) {
    const exe = opts.obsExe || findObsidianExe(opts);
    if (!exe) return { ok: false, status: 1, launched: false, reason: 'Obsidian executable not found', out: 'Obsidian executable not found' };
    const launchRes = launchObsidianMinimized(exe, opts);
    if (!launchRes.ok) {
      return { ok: false, status: 1, launched: false, reason: launchRes.reason, out: launchRes.reason };
    }
  }

  const r = openVaultUriRaw(resolvedDir, opts);
  const status = r && typeof r.status === 'number' ? r.status : (r && r.error ? 1 : 0);
  if (status !== 0) {
    return {
      ok: false,
      status,
      out: `${(r && r.stdout) || ''}${(r && r.stderr) || ''}`.trim() || 'obsidian://open failed',
    };
  }

  // Re-minimize via CLI + Win32 once the vault responds, in case obsidian://open restored/focused the window.
  if (cliPath && opts.keepMinimized !== false) {
    processLib.pollUntil(() => {
      const m = minimizeObsidianWindows(cliPath, vaultName, opts);
      return m.status === 0 && parseEvalOutput(m.stdout) !== null ? true : null;
    }, { timeoutMs: opts.minimizeTimeoutMs ?? 15000, intervalMs: opts.pollMs ?? 250, sleep: wait });
  } else if (opts.keepMinimized !== false && (opts.platform || process.platform) === 'win32' && !opts.skipWin32Minimize) {
    minimizeObsidianWindowsWin32(opts);
  }
  return { ok: true, status: 0, alreadyOpen: false, out: '' };
}

module.exports = {
  getObsidianJsonPath,
  readObsidianJson,
  registeredVaults,
  openVaultPaths,
  findRegisteredVault,
  findObsidianCli,
  findObsidianExe,
  isObsidianRunning,
  runObsidianCli,
  evalInVault,
  minimizeObsidianWindowsWin32,
  launchObsidianMinimized,
  ensureObsidianRunning,
  openVaultMinimized,
};
