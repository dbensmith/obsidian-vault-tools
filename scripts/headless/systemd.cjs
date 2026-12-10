'use strict';
// systemd user units for the headless lint-then-sync timer.
//
// Templates live in systemd/ at the repo root, with {{placeholders}} that
// are substituted when `mise run setup` (headless role) installs them into
// ~/.config/systemd/user/. The node binary is resolved exactly as for the
// agent hooks (scripts/hooks/writers.cjs: mise's stable install path, then
// `mise which node`, then the running node), so the unit does not depend on
// a login shell or a hard-coded install path.
//
// Everything external is injectable for tests: home dir, systemd user dir,
// node/script paths, the systemctl/loginctl runner (`run`), whether systemd
// is running, and the linger user. Tests must never call the real systemctl.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SYSTEMD_TEMPLATE_DIR = path.join(REPO_ROOT, 'systemd');
const SERVICE_UNIT = 'obsidian-vault-tools-sync.service';
const TIMER_UNIT = 'obsidian-vault-tools-sync.timer';
const DEFAULT_SYNC_INTERVAL = '3min';
// Canonical probe for "systemd is the init system" on Linux/WSL.
const DEFAULT_SYSTEMD_SYSTEM_DIR = '/run/systemd/system';

function homeDirOf(opts = {}) {
  const h = opts.homedir !== undefined ? opts.homedir
    : (opts.homeDir !== undefined ? opts.homeDir
      : (opts.home !== undefined ? opts.home : os.homedir()));
  return typeof h === 'function' ? h() : h;
}

function envOf(opts = {}) {
  return opts.env || process.env;
}

function normalizeRunResult(raw) {
  if (raw === null || raw === undefined) return { status: 0, out: '' };
  if (typeof raw === 'number') return { status: raw, out: '' };
  if (typeof raw === 'string') return { status: 0, out: raw };
  const status = raw.status ?? raw.exitCode ?? raw.code ?? (raw.error ? -1 : 0);
  const out = raw.out !== undefined && raw.out !== null && String(raw.out) !== ''
    ? String(raw.out)
    : `${raw.stdout || ''}${raw.stderr || ''}`;
  return { status, out: out.trim() };
}

function defaultRun(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  if (r.error) return { status: -1, out: String(r.error.message || r.error) };
  return { status: r.status ?? -1, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

function getRunner(opts = {}) {
  return opts.run || opts.runCommand || opts.runner || defaultRun;
}

function runCmd(opts, cmd, args) {
  const runner = getRunner(opts);
  try {
    return normalizeRunResult(runner(cmd, args, {}));
  } catch (err) {
    return { status: -1, out: err && err.message ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Interval from config: headless.syncInterval (default "3min")
// ---------------------------------------------------------------------------
function resolveSyncInterval(cfg = {}, opts = {}) {
  let candidate;
  if (typeof cfg === 'string') candidate = cfg;
  else if (cfg && typeof cfg === 'object') {
    candidate = opts.syncInterval ?? opts.interval
      ?? cfg.headless?.syncInterval
      ?? cfg.syncInterval
      ?? cfg.headlessSyncInterval
      ?? opts.cfg?.headless?.syncInterval
      ?? opts.config?.headless?.syncInterval;
  } else {
    candidate = opts.syncInterval ?? opts.interval;
  }
  if (candidate === null || candidate === undefined || String(candidate).trim() === '') {
    return DEFAULT_SYNC_INTERVAL;
  }
  const value = String(candidate).trim();
  // systemd.time spans: "3min", "90s", "1h 30min", or a bare number of seconds.
  // Anything else (notably newlines) would corrupt the unit file.
  const valid = /^\d+$/.test(value)
    || /^(\d+\s*(usec|us|ms|s|sec|secs|second|seconds|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks|M|month|months|y|year|years)\s*)+$/.test(value);
  if (!valid) {
    throw new Error(`invalid headless.syncInterval ${JSON.stringify(value)}: expected a systemd time span like "3min"`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Unit rendering
// ---------------------------------------------------------------------------
function quoteSystemdArg(value, label = 'path') {
  if (value === null || value === undefined || String(value) === '') {
    throw new Error(`${label} is required to render a systemd unit`);
  }
  const s = String(value);
  if (/[\r\n]/.test(s)) throw new Error(`${label} must not contain a newline: ${JSON.stringify(s)}`);
  // Double-quote the argument; escape for systemd's quoted-string parsing.
  // A literal % must be doubled (specifier expansion happens even quoted),
  // and " or \ are escaped with a backslash.
  const escaped = s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${escaped}"`;
}

function substitutePlaceholders(template, values, label) {
  let out = String(template);
  const seen = new Set();
  out = out.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (whole, key) => {
    seen.add(key);
    if (!Object.prototype.hasOwnProperty.call(values, key)) {
      throw new Error(`${label} contains unknown placeholder {{${key}}}`);
    }
    return values[key];
  });
  for (const key of Object.keys(values)) {
    if (!seen.has(key)) throw new Error(`${label} is missing placeholder {{${key}}}`);
  }
  if (/\{\{[^}]+\}\}/.test(out)) throw new Error(`${label} still contains an unsubstituted placeholder`);
  return out;
}

function readTemplate(name, opts, overrideKey) {
  if (typeof opts[overrideKey] === 'string') return opts[overrideKey];
  const dir = opts.templateDir || opts.templatesDir || SYSTEMD_TEMPLATE_DIR;
  const file = path.join(dir, name);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read systemd template ${file}: ${err && err.message ? err.message : String(err)}`);
  }
}

function resolveNodePathForUnit(opts = {}) {
  if (opts.nodePath) return opts.nodePath;
  const writers = require('../hooks/writers.cjs');
  return writers.resolveNodePath(opts);
}

function requireAbsolute(value, label) {
  if (!value || !path.isAbsolute(String(value))) {
    throw new Error(`${label} must be an absolute path, got: ${value || '(empty)'}`);
  }
  return String(value);
}

function resolvedUnitPaths(opts = {}) {
  return {
    nodePath: requireAbsolute(opts.nodePath || resolveNodePathForUnit(opts), 'nodePath'),
    scriptPath: requireAbsolute(
      opts.scriptPath || path.join(REPO_ROOT, 'scripts', 'headless', 'lint-then-sync.cjs'),
      'scriptPath',
    ),
    workingDirectory: requireAbsolute(
      opts.workingDirectory || opts.repoRoot || REPO_ROOT,
      'workingDirectory',
    ),
  };
}

function renderServiceUnit(opts = {}) {
  const { nodePath, scriptPath, workingDirectory } = resolvedUnitPaths(opts);
  return substitutePlaceholders(
    readTemplate(SERVICE_UNIT, opts, 'serviceTemplate'),
    {
      nodePath: quoteSystemdArg(nodePath, 'nodePath'),
      scriptPath: quoteSystemdArg(scriptPath, 'scriptPath'),
      workingDirectory: quoteSystemdArg(workingDirectory, 'workingDirectory'),
    },
    SERVICE_UNIT,
  );
}

function renderTimerUnit(opts = {}) {
  const cfg = opts.cfg || opts.config || {};
  const syncInterval = resolveSyncInterval(cfg, opts);
  return substitutePlaceholders(
    readTemplate(TIMER_UNIT, opts, 'timerTemplate'),
    { syncInterval },
    TIMER_UNIT,
  );
}

function renderUnits(opts = {}) {
  const cfg = opts.cfg || opts.config || {};
  const syncInterval = resolveSyncInterval(cfg, opts);
  const paths = resolvedUnitPaths(opts);
  const serviceContent = renderServiceUnit({ ...opts, ...paths });
  const timerContent = renderTimerUnit(opts);
  return {
    syncInterval,
    ...paths,
    service: { name: SERVICE_UNIT, content: serviceContent },
    timer: { name: TIMER_UNIT, content: timerContent },
    units: { [SERVICE_UNIT]: serviceContent, [TIMER_UNIT]: timerContent },
  };
}

// ---------------------------------------------------------------------------
// Locations, systemd presence, linger
// ---------------------------------------------------------------------------
function systemdUserDir(opts = {}) {
  if (opts.systemdUserDir) return opts.systemdUserDir;
  if (opts.systemdDir) return opts.systemdDir;
  if (opts.unitsDir) return opts.unitsDir;
  const env = envOf(opts);
  const configHome = opts.xdgConfigHome || opts.configHome
    || (typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
      ? env.XDG_CONFIG_HOME.trim()
      : path.join(homeDirOf(opts), '.config'));
  return path.join(configHome, 'systemd', 'user');
}
const systemdUserDirFor = systemdUserDir;

function isSystemdRunning(opts = {}) {
  if (typeof opts.systemdRunning === 'boolean') return opts.systemdRunning;
  if (typeof opts.isSystemdRunning === 'function') return Boolean(opts.isSystemdRunning(opts));
  if (typeof opts.checkSystemdRunning === 'function') return Boolean(opts.checkSystemdRunning(opts));
  try {
    return fs.existsSync(opts.systemdSystemDir || DEFAULT_SYSTEMD_SYSTEM_DIR);
  } catch {
    return false;
  }
}

function lingerUser(opts = {}) {
  const env = envOf(opts);
  const fromEnv = opts.user || opts.username || env.USER || env.USERNAME;
  if (fromEnv) return String(fromEnv);
  try {
    const info = os.userInfo();
    if (info && info.username) return String(info.username);
  } catch { /* fall through */ }
  return 'user';
}

function shellQuoteWord(word) {
  const s = String(word);
  if (/^[A-Za-z0-9_.\-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function lingerCommandFor(user) {
  return `sudo loginctl enable-linger ${shellQuoteWord(user)}`;
}

function checkLinger(opts = {}) {
  const user = lingerUser(opts);
  const command = lingerCommandFor(user);
  if (typeof opts.linger === 'boolean') return { enabled: opts.linger, user, command, checked: false };
  if (typeof opts.lingerEnabled === 'boolean') return { enabled: opts.lingerEnabled, user, command, checked: false };
  if (typeof opts.checkLinger === 'function') {
    try {
      const r = opts.checkLinger(opts);
      const enabled = typeof r === 'boolean' ? r : Boolean(r && (r.enabled ?? r.linger));
      return { enabled, user: (r && r.user) || user, command, checked: true };
    } catch { /* fall through to loginctl */ }
  }
  const r = runCmd(opts, 'loginctl', ['show-user', user, '-p', 'Linger']);
  const out = String(r.out || '');
  let enabled = false;
  if (r.status === 0) {
    if (/Linger\s*=\s*yes\b/i.test(out) || out.trim().toLowerCase() === 'yes') enabled = true;
    else if (/Linger\s*=\s*no\b/i.test(out)) enabled = false;
  }
  return { enabled, user, command, checked: true, out: out.trim() };
}

// ---------------------------------------------------------------------------
// Install / check
// ---------------------------------------------------------------------------
function ensureSystemdTimer(opts = {}) {
  const checkOnly = Boolean(opts.check ?? opts.checkOnly);
  const commands = [];
  const record = (cmd, args) => {
    const r = runCmd(opts, cmd, args);
    commands.push({ cmd, args: [...args], status: r.status, out: r.out });
    return r;
  };

  if (!isSystemdRunning(opts)) {
    return {
      status: 'skipped',
      checkOnly,
      systemdRunning: false,
      reason: 'systemd is not running; skipping headless sync timer '
        + '(on WSL, enable systemd with [boot] systemd=true in /etc/wsl.conf, then re-run setup)',
      files: [],
      changedFiles: [],
      driftReasons: [],
      reasons: [],
      linger: null,
      commands,
    };
  }

  let rendered;
  try {
    rendered = renderUnits(opts);
  } catch (err) {
    return {
      status: 'fail',
      checkOnly,
      systemdRunning: true,
      reasons: [err && err.message ? err.message : String(err)],
      driftReasons: [],
      files: [],
      changedFiles: [],
      linger: null,
      commands,
    };
  }

  const dir = systemdUserDir(opts);
  const linger = checkLinger(opts);
  const files = [];
  const changedFiles = [];
  const driftReasons = [];
  const failures = [];

  for (const name of [SERVICE_UNIT, TIMER_UNIT]) {
    const file = path.join(dir, name);
    const desired = rendered.units[name];
    let existing = null;
    try { existing = fs.readFileSync(file, 'utf8'); } catch { existing = null; }
    if (existing === desired) {
      files.push({ name, path: file, status: 'ok', changed: false });
      continue;
    }
    if (checkOnly) {
      const kind = existing === null ? 'missing' : 'different';
      files.push({ name, path: file, status: kind, changed: false });
      driftReasons.push(existing === null
        ? `${name} is missing (${file})`
        : `${name} differs from the rendered unit (${file})`);
      continue;
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, desired, 'utf8');
    } catch (err) {
      failures.push(`could not write ${file}: ${err && err.message ? err.message : String(err)}`);
      files.push({ name, path: file, status: 'fail', changed: false });
      continue;
    }
    files.push({ name, path: file, status: 'changed', changed: true });
    changedFiles.push(name);
  }

  if (linger.enabled === false) {
    driftReasons.push(`linger is off — run: ${linger.command}`);
  }

  if (checkOnly) {
    const enabledRes = record('systemctl', ['--user', 'is-enabled', TIMER_UNIT]);
    if (!(enabledRes.status === 0 && enabledRes.out.split(/\s+/).includes('enabled'))) {
      driftReasons.push(`timer is not enabled (systemctl --user is-enabled ${TIMER_UNIT}: ${enabledRes.out || `exit ${enabledRes.status}`})`);
    }
    const activeRes = record('systemctl', ['--user', 'is-active', TIMER_UNIT]);
    if (!(activeRes.status === 0 && activeRes.out.trim() === 'active')) {
      driftReasons.push(`timer is not active (systemctl --user is-active ${TIMER_UNIT}: ${activeRes.out || `exit ${activeRes.status}`})`);
    }
    return {
      status: driftReasons.length ? 'drift' : 'ok',
      checkOnly,
      systemdRunning: true,
      syncInterval: rendered.syncInterval,
      nodePath: rendered.nodePath,
      scriptPath: rendered.scriptPath,
      systemdUserDir: dir,
      files,
      changedFiles: [],
      driftReasons,
      reasons: driftReasons,
      linger,
      commands,
    };
  }

  if (!failures.length && changedFiles.length) {
    const reload = record('systemctl', ['--user', 'daemon-reload']);
    if (reload.status !== 0) failures.push(`systemctl --user daemon-reload failed (exit ${reload.status}): ${reload.out.slice(0, 300)}`);
  }
  if (!failures.length) {
    const enable = record('systemctl', ['--user', 'enable', '--now', TIMER_UNIT]);
    if (enable.status !== 0) failures.push(`systemctl --user enable --now ${TIMER_UNIT} failed (exit ${enable.status}): ${enable.out.slice(0, 300)}`);
  }

  const reasons = [...failures];
  if (linger.enabled === false) reasons.push(`linger is off — run: ${linger.command}`);
  return {
    status: failures.length ? 'fail' : (changedFiles.length ? 'changed' : 'ok'),
    checkOnly,
    systemdRunning: true,
    syncInterval: rendered.syncInterval,
    nodePath: rendered.nodePath,
    scriptPath: rendered.scriptPath,
    systemdUserDir: dir,
    files,
    changedFiles,
    driftReasons: linger.enabled === false ? [`linger is off — run: ${linger.command}`] : [],
    reasons,
    linger,
    commands,
  };
}

const installSystemdTimer = ensureSystemdTimer;
const installSystemdUnits = ensureSystemdTimer;
const installHeadlessTimer = ensureSystemdTimer;
function checkSystemdTimer(opts = {}) {
  return ensureSystemdTimer({ ...opts, check: true, checkOnly: true });
}
const checkSystemdUnits = checkSystemdTimer;

module.exports = {
  REPO_ROOT,
  SYSTEMD_TEMPLATE_DIR,
  SYSTEMD_DIR: SYSTEMD_TEMPLATE_DIR,
  SERVICE_UNIT,
  TIMER_UNIT,
  SERVICE_NAME: SERVICE_UNIT,
  TIMER_NAME: TIMER_UNIT,
  DEFAULT_SYNC_INTERVAL,
  homeDirOf,
  resolveSyncInterval,
  getSyncInterval: resolveSyncInterval,
  quoteSystemdArg,
  quoteSystemdPath: quoteSystemdArg,
  substitutePlaceholders,
  renderUnits,
  renderServiceUnit,
  renderTimerUnit,
  systemdUserDir,
  systemdUserDirFor,
  isSystemdRunning,
  lingerUser,
  lingerCommandFor,
  checkLinger,
  ensureSystemdTimer,
  installSystemdTimer,
  installSystemdUnits,
  installHeadlessTimer,
  checkSystemdTimer,
  checkSystemdUnits,
};
