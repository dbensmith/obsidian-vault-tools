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

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const SW_SHOWMINNOACTIVE = 7;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function getObsidianJsonPath() {
  if (process.env.OBSIDIAN_JSON_PATH) return process.env.OBSIDIAN_JSON_PATH;
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'obsidian', 'obsidian.json');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'obsidian', 'obsidian.json');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'obsidian', 'obsidian.json');
}

function readObsidianJson(filePath = getObsidianJsonPath()) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function findObsidianCli(opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const exists = opts.existsSync || fs.existsSync;
  const runSync = opts.spawnSync || spawnSync;

  if (env.OBSIDIAN_CLI && exists(env.OBSIDIAN_CLI)) {
    return env.OBSIDIAN_CLI;
  }
  if (platform === 'win32') {
    const candidates = [
      path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Obsidian', 'Obsidian.com'),
      path.join(env.ProgramFiles || 'C:\\Program Files', 'Obsidian', 'Obsidian.com'),
    ];
    for (const c of candidates) {
      if (exists(c)) return c;
    }
    const r = runSync('where', ['Obsidian.com'], { encoding: 'utf8', windowsHide: true });
    if (r && r.status === 0 && (r.stdout || '').trim()) return r.stdout.trim().split(/\r?\n/)[0].trim();
    return null;
  }
  if (platform === 'darwin') {
    const macBin = '/Applications/Obsidian.app/Contents/MacOS/obsidian';
    if (exists(macBin)) return macBin;
  }
  const r = runSync('which', ['obsidian'], { encoding: 'utf8' });
  if (r && r.status === 0 && (r.stdout || '').trim()) return r.stdout.trim().split(/\r?\n/)[0].trim();
  return null;
}

function findObsidianExe(opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const exists = opts.existsSync || fs.existsSync;

  if (env.OBSIDIAN_EXE && exists(env.OBSIDIAN_EXE)) {
    return env.OBSIDIAN_EXE;
  }
  if (platform === 'win32') {
    const candidates = [
      path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Obsidian', 'Obsidian.exe'),
      path.join(env.ProgramFiles || 'C:\\Program Files', 'Obsidian', 'Obsidian.exe'),
    ];
    for (const c of candidates) {
      if (exists(c)) return c;
    }
    return null;
  }
  if (platform === 'darwin') return 'open';
  return 'obsidian';
}

function isObsidianRunning(opts = {}) {
  if (typeof opts.isRunning === 'function') return Boolean(opts.isRunning());
  const platform = opts.platform || process.platform;
  const runSync = opts.spawnSync || spawnSync;

  if (platform === 'win32') {
    const r = runSync('tasklist', ['/FI', 'IMAGENAME eq Obsidian.exe', '/NH', '/FO', 'CSV'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (!r || r.error || r.status !== 0) return false;
    return /"Obsidian\.exe"/i.test(r.stdout || '');
  }
  if (platform === 'darwin') {
    const r = runSync('pgrep', ['-x', 'Obsidian'], { encoding: 'utf8', timeout: 5000 });
    return Boolean(r && !r.error && r.status === 0);
  }
  const r = runSync('pgrep', ['-x', 'obsidian'], { encoding: 'utf8', timeout: 5000 });
  return Boolean(r && !r.error && r.status === 0);
}

function runObsidianCli(cliPath, args, opts = {}) {
  const runSync = opts.spawnSync || spawnSync;
  const r = runSync(cliPath, args, {
    encoding: 'utf8',
    timeout: opts.timeout || 30000,
    windowsHide: true,
  });
  return {
    status: r.error ? -1 : r.status,
    stdout: (r.stdout || '').trim(),
    stderr: (r.stderr || '').trim(),
    out: `${r.stdout || ''}${r.stderr || ''}`.trim(),
    error: r.error || null,
  };
}

function buildWindowsMinimizedLaunchScript(exePath) {
  const escaped = String(exePath).replace(/'/g, "''");
  return `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
public static class ObsidianLauncher {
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
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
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
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

    public static int MinimizeObsidianWindows() {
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
            if (MinimizeObsidianWindows() > 0) {
                Thread.Sleep(250);
                MinimizeObsidianWindows();
                break;
            }
            Thread.Sleep(50);
        }
        return pid;
    }
}
'@
[ObsidianLauncher]::StartMinimizedNoActivate('${escaped}')
`.trim();
}

function buildWindowsMinimizeScript() {
  return `
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class ObsidianMinimizer {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
    public static int MinimizeAll() {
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
}
'@
[ObsidianMinimizer]::MinimizeAll()
`.trim();
}

function minimizeObsidianWindowsWin32(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return { ok: true, count: 0 };
  if (typeof opts.minimizeWin32 === 'function') return opts.minimizeWin32();
  const runSync = opts.spawnSync || spawnSync;
  const psExe = opts.psExe || 'powershell.exe';
  const r = runSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', buildWindowsMinimizeScript()], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  return { ok: Boolean(r && !r.error && r.status === 0), count: Number((r && r.stdout || '0').trim()) || 0 };
}

function launchObsidianMinimized(exePath, opts = {}) {
  if (typeof opts.launchApp === 'function') {
    opts.launchApp(exePath);
    return { ok: true };
  }
  const platform = opts.platform || process.platform;
  const runSync = opts.spawnSync || spawnSync;
  const spawnFn = opts.spawn || spawn;

  if (platform === 'win32') {
    const psExe = opts.psExe || 'powershell.exe';
    const script = buildWindowsMinimizedLaunchScript(exePath);
    const r = runSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    if (r && !r.error && r.status === 0) {
      const pid = Number((r.stdout || '').trim());
      return { ok: true, pid: Number.isFinite(pid) && pid > 0 ? pid : undefined };
    }
    // Fallback to Start-Process -WindowStyle Minimized if Add-Type is blocked by policy
    const escaped = String(exePath).replace(/'/g, "''");
    const fb = runSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath '${escaped}' -WindowStyle Minimized`], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    if (fb && !fb.error && fb.status === 0) return { ok: true, fallback: 'Start-Process' };
    return {
      ok: false,
      reason: `${(r && (r.stderr || r.stdout)) || (r && r.error && r.error.message) || 'CreateProcess failed'}`.trim(),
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
  const runner = opts.runCli || runObsidianCli;
  const code = '(()=>{try{const {remote}=require("electron");const wins=remote?.BrowserWindow?.getAllWindows?.()||[];let n=0;for(const w of wins){if(!w.isMinimized()){w.minimize();n++;}}return JSON.stringify({ok:true,minimized:n,total:wins.length});}catch(e){return JSON.stringify({ok:false,error:String(e)});}})()';
  const args = [];
  if (vaultName) args.push(`vault=${vaultName}`);
  args.push('eval', `code=${code}`);
  const cliRes = runner(cliPath, args, { timeout: 10000 });
  if ((opts.platform || process.platform) === 'win32' && !opts.skipWin32Minimize) {
    minimizeObsidianWindowsWin32(opts);
  }
  return cliRes;
}

function ensureObsidianRunning(cliPath, opts = {}) {
  const runner = opts.runCli || runObsidianCli;
  const wait = opts.sleep || sleepSync;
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
    const timeoutMs = opts.launchTimeoutMs ?? 30000;
    const pollMs = opts.pollMs ?? 500;
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      wait(pollMs);
      const r = runner(cliPath, ['version'], { timeout: 10000 });
      if (r.status === 0 && r.stdout) return { ok: true, launched: false, version: r.stdout };
    }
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

  const timeoutMs = opts.launchTimeoutMs ?? 30000;
  const pollMs = opts.pollMs ?? 500;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    wait(pollMs);
    const r = runner(cliPath, ['version'], { timeout: 10000 });
    if (r.status === 0 && r.stdout) {
      if (opts.minimizeAfterLaunch !== false) {
        minimizeObsidianWindows(cliPath, null, opts);
      }
      return { ok: true, launched: true, version: r.stdout };
    }
  }
  return { ok: false, launched: true, reason: 'timed out waiting for Obsidian CLI after minimized launch' };
}

function openVaultUriRaw(vaultDir, opts = {}) {
  if (typeof opts.openVault === 'function') return opts.openVault(vaultDir);
  const platform = opts.platform || process.platform;
  const runSync = opts.spawnSync || spawnSync;
  const uri = `obsidian://open?path=${encodeURIComponent(path.resolve(vaultDir))}`;
  if (platform === 'win32') return runSync('cmd', ['/c', 'start', '', uri], { encoding: 'utf8', windowsHide: true });
  if (platform === 'darwin') return runSync('open', ['-g', uri], { encoding: 'utf8' });
  return runSync('xdg-open', [uri], { encoding: 'utf8' });
}

function openVaultMinimized(vaultDir, opts = {}) {
  const cliPath = opts.cliPath || findObsidianCli(opts);
  const vaultName = opts.vaultName || path.basename(path.resolve(vaultDir));
  const runner = opts.runCli || runObsidianCli;
  const wait = opts.sleep || sleepSync;

  // Never let obsidian://open be the thing that launches Obsidian.
  if (cliPath) {
    const running = ensureObsidianRunning(cliPath, opts);
    if (!running.ok) {
      return { ok: false, status: 1, launched: running.launched, reason: running.reason, out: running.reason };
    }
    // If the vault is already open and reachable via CLI, do not fire obsidian://open at all.
    // Note: Obsidian.com exits 0 even when printing "Error: ..." on an unopened vault, so
    // require a real "=> " eval response.
    const probe = runner(cliPath, [`vault=${vaultName}`, 'eval', 'code=app.vault.getName()'], { timeout: 10000 });
    if (probe.status === 0 && /(?:^|\r?\n)=> /.test(probe.stdout || '')) {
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

  const r = openVaultUriRaw(vaultDir, opts);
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
    const timeoutMs = opts.minimizeTimeoutMs ?? 15000;
    const pollMs = opts.pollMs ?? 250;
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const m = minimizeObsidianWindows(cliPath, vaultName, opts);
      if (m.status === 0 && /(?:^|\r?\n)=> /.test(m.stdout || '')) break;
      wait(pollMs);
    }
  } else if (opts.keepMinimized !== false && (opts.platform || process.platform) === 'win32' && !opts.skipWin32Minimize) {
    minimizeObsidianWindowsWin32(opts);
  }
  return { ok: true, status: 0, alreadyOpen: false, out: '' };
}

function stopObsidian(opts = {}) {
  const platform = opts.platform || process.platform;
  const runSync = opts.spawnSync || spawnSync;
  if (platform === 'win32') {
    return runSync('taskkill', ['/IM', 'Obsidian.exe', '/F'], { encoding: 'utf8', windowsHide: true });
  }
  if (platform === 'darwin') {
    return runSync('pkill', ['-x', 'Obsidian'], { encoding: 'utf8' });
  }
  return runSync('pkill', ['-x', 'obsidian'], { encoding: 'utf8' });
}

module.exports = {
  SW_SHOWMINNOACTIVE,
  sleepSync,
  getObsidianJsonPath,
  readObsidianJson,
  findObsidianCli,
  findObsidianExe,
  isObsidianRunning,
  runObsidianCli,
  buildWindowsMinimizedLaunchScript,
  buildWindowsMinimizeScript,
  minimizeObsidianWindowsWin32,
  launchObsidianMinimized,
  minimizeObsidianWindows,
  ensureObsidianRunning,
  openVaultUriRaw,
  openVaultMinimized,
  stopObsidian,
};
