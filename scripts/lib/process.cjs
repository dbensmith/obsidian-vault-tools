'use strict';
// Shared process layer: one spawnSync wrapper, one result normaliser, PATH
// lookup, mise-backed node resolution, and polling. Node builtins only
// (plus lib/config.cjs home lookup).
//
// Result contract: { status, stdout, stderr, out, error }. A
// null/undefined exit status (killed by signal, or a bare fake result) is
// FAILURE (-1), never success: the fail-closed variant from CORE-1/SETUP-7.
// Fakes that relied on null-as-success must return a numeric status.
// stdout/stderr are trimmed unless { trim: false }; Buffer stdout/stderr
// (encoding: 'buffer') are preserved untouched for binary-safe callers.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync: defaultSpawnSync } = require('node:child_process');
const { homeDirOf } = require('./config.cjs');

function errText(err) {
  return err && err.message ? String(err.message) : String(err);
}

function toText(v) {
  if (v === null || v === undefined) return '';
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  return String(v);
}

function trimField(v, trim) {
  return trim && typeof v === 'string' ? v.trim() : v;
}

// Normalise spawnSync results and the fake-runner shapes used across this
// repo (numbers, strings, {status|exitCode|code, stdout, stderr, out,
// error}) to the one contract above. `out` is the first non-empty of an
// explicit `out`, else stdout+stderr: a fake returning {out:'',
// stdout:'{}'} must parse '{}' (systemd.cjs variant, CORE-1).
function normalizeRunResult(raw, opts = {}) {
  const trim = opts.trim !== false;
  const build = (status, stdout, stderr, out, error) => ({
    status,
    stdout: trimField(stdout, trim),
    stderr: trimField(stderr, trim),
    out: trimField(out, trim),
    error: error || null,
  });
  if (typeof raw === 'number' && Number.isFinite(raw)) return build(raw, '', '', '', null);
  if (typeof raw === 'string') return build(0, raw, '', raw, null);
  if (!raw || typeof raw !== 'object') return build(-1, '', '', '', null);

  const error = raw.error || null;
  let status;
  if (error) status = -1;
  else if (typeof raw.status === 'number' && Number.isFinite(raw.status)) status = raw.status;
  else if (typeof raw.exitCode === 'number' && Number.isFinite(raw.exitCode)) status = raw.exitCode;
  else if (typeof raw.code === 'number' && Number.isFinite(raw.code)) status = raw.code;
  else status = -1;

  const stdout = raw.stdout !== undefined ? raw.stdout : '';
  const stderr = raw.stderr !== undefined ? raw.stderr : '';
  const explicitOut = raw.out !== undefined && raw.out !== null ? toText(raw.out) : '';
  const out = explicitOut !== '' ? explicitOut : `${toText(stdout)}${toText(stderr)}`;
  return build(status, stdout, stderr, out, error);
}

// Spawn a command synchronously; never throws. A spawn failure is preserved
// on `error` with status -1. Injectable `spawnSync` stands in for
// child_process.spawnSync in tests (the one runner-injection name).
function runSync(cmd, args = [], opts = {}) {
  const spawn = typeof opts.spawnSync === 'function' ? opts.spawnSync : defaultSpawnSync;
  const o = {
    cwd: opts.cwd,
    env: opts.env,
    input: opts.input,
    timeout: opts.timeout !== undefined ? opts.timeout : 120000,
    windowsHide: opts.windowsHide !== false,
    shell: opts.shell || false,
  };
  if (opts.stdio !== undefined) o.stdio = opts.stdio;
  const encoding = opts.encoding !== undefined ? opts.encoding : 'utf8';
  if (encoding !== 'buffer') o.encoding = encoding;
  try {
    return normalizeRunResult(spawn(cmd, args, o), { trim: opts.trim !== false });
  } catch (err) {
    return { status: -1, stdout: '', stderr: '', out: '', error: err };
  }
}

function pathMod(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function existsOf(opts) {
  return typeof opts.existsSync === 'function' ? opts.existsSync : (p) => fs.existsSync(p);
}

function isExecutable(candidate, platform, opts, existsSync) {
  try {
    if (!existsSync(candidate)) return false;
  } catch { return false; }
  if (platform !== 'win32' && typeof opts.existsSync !== 'function') {
    try { fs.accessSync(candidate, fs.constants.X_OK); } catch { return false; }
  }
  return true;
}

// Candidate file names for one PATH entry: on Windows the bare name first,
// then the name plus each PATHEXT extension (default .COM;.EXE;.BAT;.CMD).
function candidateNames(name, platform, env) {
  if (platform !== 'win32') return [name];
  const p = path.win32;
  if (p.extname(name)) return [name];
  const rawExts = String(env.PATHEXT || env.pathext || '.COM;.EXE;.BAT;.CMD');
  const exts = [];
  for (const part of rawExts.split(';')) {
    const e = part.trim();
    if (!e) continue;
    const dotted = e.startsWith('.') ? e : `.${e}`;
    if (!exts.some((x) => x.toLowerCase() === dotted.toLowerCase())) exts.push(dotted);
  }
  return [name, ...exts.map((e) => `${name}${e}`)];
}

function walkPath(name, opts, platform, existsSync) {
  const env = opts.env || process.env;
  const p = pathMod(platform);
  const pathEnv = String(env.PATH || env.Path || '');
  if (!pathEnv) return null;
  const names = candidateNames(name, platform, env);
  for (const dir of pathEnv.split(platform === 'win32' ? ';' : ':')) {
    if (!dir.trim()) continue;
    for (const n of names) {
      const candidate = p.join(dir.trim(), n);
      if (isExecutable(candidate, platform, opts, existsSync)) return candidate;
    }
  }
  return null;
}

function userMiseCandidates(opts, platform) {
  const p = pathMod(platform);
  const home = homeDirOf(opts);
  const names = platform === 'win32' ? ['mise.exe', 'mise'] : ['mise'];
  return names.map((n) => p.join(home, '.local', 'bin', n));
}

// Locate the mise binary without spawning `mise which` (no recursion):
// explicit opts.misePath, then PATH, then ~/.local/bin/mise[.exe].
// opts.misePath === null disables the mise fallback entirely.
function findMiseBinary(opts, platform, existsSync) {
  if (typeof opts.misePath === 'string' && opts.misePath) return opts.misePath;
  if (opts.misePath === null) return null;
  const walked = walkPath('mise', opts, platform, existsSync);
  if (walked) return walked;
  for (const c of userMiseCandidates(opts, platform)) {
    if (isExecutable(c, platform, opts, existsSync)) return c;
  }
  return null;
}

// Find an executable by name: PATH walk first (PATHEXT-aware on Windows),
// then the user-level mise install when looking for `mise` itself, then
// `mise which <tool>` via the located mise binary. Returns null when not
// found. A tool containing a path separator is checked directly (relative
// to opts.cwd) and never PATH-walked.
function which(tool, opts = {}) {
  const name = String(tool || '');
  if (!name) return null;
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const p = pathMod(platform);
  const existsSync = existsOf(opts);

  if (name.includes('/') || name.includes('\\')) {
    const cwd = opts.cwd || process.cwd();
    for (const n of candidateNames(name, platform, env)) {
      const candidate = p.isAbsolute(n) ? n : p.join(cwd, n);
      if (isExecutable(candidate, platform, opts, existsSync)) return candidate;
    }
    return null;
  }

  const walked = walkPath(name, opts, platform, existsSync);
  if (walked) return walked;

  if (name === 'mise' || name === 'mise.exe') {
    for (const c of userMiseCandidates(opts, platform)) {
      if (isExecutable(c, platform, opts, existsSync)) return c;
    }
    return null;
  }

  if (opts.misePath !== null) {
    const mise = findMiseBinary(opts, platform, existsSync);
    if (mise) {
      const spawn = typeof opts.spawnSync === 'function' ? opts.spawnSync : defaultSpawnSync;
      try {
        const r = spawn(mise, ['which', name], {
          encoding: 'utf8', windowsHide: true, timeout: opts.timeout || 15000, env,
        });
        const n = normalizeRunResult(r, { trim: false });
        if (n.status === 0) {
          const first = toText(n.stdout).trim().split(/\r?\n/)[0].trim();
          if (first) return first;
        }
      } catch { /* fall through to null */ }
    }
  }
  return null;
}

function firstLine(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  return s.split(/\r?\n/)[0].trim();
}

function defaultMiseDataDir(opts, platform) {
  const env = opts.env || process.env;
  const home = homeDirOf(opts);
  if (typeof env.MISE_DATA_DIR === 'string' && env.MISE_DATA_DIR.trim()) return env.MISE_DATA_DIR.trim();
  if (typeof env.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME.trim()) {
    return path.join(env.XDG_DATA_HOME.trim(), 'mise');
  }
  if (platform === 'win32') {
    const base = (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim())
      ? env.LOCALAPPDATA.trim() : path.join(home, 'AppData', 'Local');
    return path.join(base, 'mise');
  }
  return path.join(home, '.local', 'share', 'mise');
}

function pathSegments(p) {
  return String(p || '').split(/[\\/]+/).filter(Boolean);
}

function inferMiseDataDir(wherePath, platform) {
  const sep = platform === 'win32' ? '\\' : '/';
  const raw = String(wherePath || '');
  const segments = pathSegments(raw);
  const joinPrefix = (list) => {
    const joined = list.join(sep);
    if (platform !== 'win32' && raw.startsWith('/')) return `/${joined}`;
    if (platform === 'win32' && raw.startsWith('\\\\')) return `\\\\${joined}`;
    return joined;
  };
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i] === 'installs' && segments[i + 1] === 'node' && i > 0) {
      return joinPrefix(segments.slice(0, i));
    }
  }
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i] === 'i' && segments[i + 1] && segments[i + 1].startsWith('node-') && i > 0) {
      return joinPrefix(segments.slice(0, i));
    }
  }
  return null;
}

function majorFromWhere(wherePath) {
  const segments = pathSegments(wherePath);
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i] === 'installs' && segments[i + 1] === 'node' && segments[i + 2]) {
      const m = segments[i + 2].match(/^(\d+)/);
      if (m) return m[1];
    }
    if (/^node-/.test(segments[i])) break;
  }
  return null;
}

function nodeBinaryCandidates(dir, platform) {
  if (platform === 'win32') {
    return [path.join(dir, 'node.exe'), path.join(dir, 'bin', 'node.exe')];
  }
  return [path.join(dir, 'bin', 'node'), path.join(dir, 'node')];
}

// `mise where node`, spawned at most once per uncached resolution. An
// injected opts.miseWhereNode string (even '') suppresses the spawn, as
// does opts.misePath === null. Tests inject spawnSync + misePath.
function spawnMiseWhereNode(opts, platform, existsSync) {
  if (opts.miseWhereNode !== undefined) return String(opts.miseWhereNode || '');
  if (opts.misePath === null) return '';
  let mise = findMiseBinary(opts, platform, existsSync);
  if (!mise) {
    if (typeof opts.spawnSync !== 'function') return '';
    mise = 'mise';
  }
  const spawn = typeof opts.spawnSync === 'function' ? opts.spawnSync : defaultSpawnSync;
  try {
    const r = spawn(mise, ['where', 'node'], {
      encoding: 'utf8', windowsHide: true, timeout: 15000, env: opts.env || process.env,
    });
    const n = normalizeRunResult(r, { trim: false });
    return n.status === 0 ? firstLine(n.stdout) : '';
  } catch { return ''; }
}

let nodeCache = null;

function nodeCacheKey(opts, platform) {
  const env = opts.env || {};
  return JSON.stringify([
    platform,
    homeDirOf(opts),
    env.MISE_DATA_DIR || '', env.XDG_DATA_HOME || '', env.LOCALAPPDATA || '',
    opts.miseWhereNode === undefined ? null : String(opts.miseWhereNode),
    opts.miseWhichNode === undefined ? null : String(opts.miseWhichNode),
    opts.nodeVersion || '', opts.execPath || '', opts.misePath === undefined ? null : opts.misePath,
    typeof opts.spawnSync === 'function' ? 'spawn-fake' : 'spawn-real',
    typeof opts.existsSync === 'function' ? 'exists-fake' : 'exists-real',
  ]);
}

function resolveNodeUncached(opts) {
  const platform = opts.platform || process.platform;
  const existsSync = existsOf(opts);
  const env = opts.env || process.env;
  const wherePath = firstLine(spawnMiseWhereNode(opts, platform, existsSync));

  const dataDirs = [];
  const addDataDir = (d) => {
    if (typeof d === 'string' && d.trim() && !dataDirs.includes(d.trim())) dataDirs.push(d.trim());
  };
  if (typeof env.MISE_DATA_DIR === 'string' && env.MISE_DATA_DIR.trim()) addDataDir(env.MISE_DATA_DIR.trim());
  if (wherePath) addDataDir(inferMiseDataDir(wherePath, platform));
  addDataDir(defaultMiseDataDir(opts, platform));

  const majors = [];
  const addMajor = (m) => {
    const s = m === null || m === undefined ? '' : String(m).match(/^(\d+)/);
    const v = s ? s[1] : '';
    if (v && !majors.includes(v)) majors.push(v);
  };
  if (wherePath) addMajor(majorFromWhere(wherePath));
  addMajor(opts.nodeVersion || (process.versions && process.versions.node));

  for (const dataDir of dataDirs) {
    for (const major of majors) {
      const stableDir = path.join(dataDir, 'installs', 'node', major);
      for (const candidate of nodeBinaryCandidates(stableDir, platform)) {
        try { if (existsSync(candidate)) return candidate; } catch { /* keep looking */ }
      }
    }
  }

  if (opts.miseWhichNode !== undefined) {
    const whichPath = firstLine(opts.miseWhichNode);
    if (whichPath) return whichPath;
  }

  if (wherePath) {
    for (const candidate of nodeBinaryCandidates(wherePath, platform)) {
      try { if (existsSync(candidate)) return candidate; } catch { /* keep looking */ }
    }
  }

  const execPath = opts.execPath || process.execPath;
  if (execPath) {
    try { if (existsSync(execPath)) return execPath; } catch { /* still the fallback */ }
    return execPath;
  }
  return null;
}

// Resolve the node binary baked into agent-hook commands: mise's stable
// major-version install path first, then an injected mise-which result,
// then binaries under `mise where node`, then the running node. Exactly
// one `mise where` spawn per uncached call (the writers.cjs double-spawn
// is gone), and the result is cached per option fingerprint; pass
// { cache: false } to force a fresh resolution.
function resolveNode(opts = {}) {
  const platform = opts.platform || process.platform;
  const useCache = opts.cache !== false;
  const key = useCache ? nodeCacheKey(opts, platform) : null;
  if (useCache && nodeCache && nodeCache.key === key) return nodeCache.value;
  const value = resolveNodeUncached(opts);
  if (useCache) nodeCache = { key, value };
  return value;
}

// Synchronous sleep (Atomics.wait is available on Node's main thread).
function sleep(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n);
  } catch { /* non-fatal: polling deadlines still apply */ }
}

// Probe-first polling: call fn() at once; while it returns a falsy value
// and the deadline has not passed, sleep(intervalMs) and probe again.
// Returns the first truthy value from fn(), or null on timeout. fn must be
// synchronous. opts.sleep / opts.now are injectable for tests.
function pollUntil(fn, opts = {}) {
  if (typeof fn !== 'function') throw new TypeError('pollUntil requires a function');
  const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 30000;
  const intervalMs = opts.intervalMs !== undefined ? opts.intervalMs : 500;
  const waitFn = typeof opts.sleep === 'function' ? opts.sleep : sleep;
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const start = nowFn();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (nowFn() - start >= timeoutMs) return null;
    waitFn(intervalMs);
  }
}

// Async twin of pollUntil: probe-first, but fn may be async and the wait
// between probes is awaited (opts.sleep is an async (ms) => Promise). Same
// deadline semantics: first truthy value wins, null on timeout (a
// timeoutMs: 0 still probes once). fn throws propagate.
async function pollUntilAsync(fn, opts = {}) {
  if (typeof fn !== 'function') throw new TypeError('pollUntilAsync requires a function');
  const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 30000;
  const intervalMs = opts.intervalMs !== undefined ? opts.intervalMs : 500;
  const waitFn = typeof opts.sleep === 'function'
    ? opts.sleep
    : (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const start = nowFn();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (nowFn() - start >= timeoutMs) return null;
    await waitFn(intervalMs);
  }
}

module.exports = {
  normalizeRunResult,
  runSync,
  which,
  resolveNode,
  sleep,
  pollUntil,
  pollUntilAsync,
  firstLine,
};
