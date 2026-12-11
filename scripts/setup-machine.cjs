#!/usr/bin/env node
'use strict';
// Idempotent per-machine setup (`mise run setup`), run from this repo's root.
// Supports two machine roles (resolved via --role, OBSIDIAN_MACHINE_ROLE, local.json,
// sync.config.json, or platform/GUI auto-detection):
//
//   - desktop  (default on Windows/macOS/Linux with GUI):
//       1. Linter fallback deps  npm ci into per-machine folder outside every vault
//       2. Agent hooks           install/verify marker-based hooks for Claude Code
//                                (~/.claude/settings.json), Antigravity CLI
//                                (~/.gemini/config/hooks.json) and OpenCode
//                                (~/.config/opencode/plugins/obsidian-vault-tools.js),
//                                all funnelling into scripts/hooks/agent-hook.cjs with
//                                absolute paths; --check also runs each installed hook
//                                once on a scratch note in a temporary vault
//       3. Desktop Sync (CLI)    refuse if `ob` is linked; verify Obsidian CLI + desktop Sync status
//                                per vault (printing exact one-time in-app connect steps if disconnected);
//                                seed missing plugins & sync canonical Linter rules
//
//   - headless (explicit opt-in / servers without GUI):
//       1. Linter fallback deps
//       2. Agent hooks install/check (only for harnesses present, unless --harness forces them)
//       3. Headless Sync (`ob`): sign in from 1Password, disconnect/assert desktop Sync disconnected,
//                                link + pull-only first sync, apply settings, deploy plugins
//       4. Sync timer (systemd user units): lint-then-sync every
//                                headless.syncInterval (default 3min). Skipped with a
//                                message when systemd is not running; warns (never
//                                sudo) when user lingering is off
//
// Before the role steps: seed missing local config (config/secrets.env.tpl +
// config/sync.config.local.json) via scripts/config-init.cjs with exactly one
// `op item list` call (--check only reports it as drift), and point this
// repo's core.hooksPath at .githooks when unset (reported, never overwritten).
//
// Flags: --role desktop|headless   override auto-detected machine role
//        --harness claude,agy,opencode
//                                 only install hooks for these harnesses (forces them
//                                 even when no config dir/binary is present)
//        --no-sync                 skip Sync & plugin deployment steps
//        --check                   report what would change; change nothing (exit 1 on drift)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const configLib = require('./lib/config.cjs');
const secretsLib = require('./lib/secrets.cjs');
const hooksLib = require('./hooks/writers.cjs');
const REPO_ROOT = configLib.REPO_ROOT;
const CHECK = process.argv.includes('--check');
const NO_SYNC = process.argv.includes('--no-sync');
let drift = 0;
let failed = 0;

function parseRoleFlag(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--role' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--role=')) return argv[i].slice('--role='.length);
  }
  return null;
}

function parseHarnessFlag(argv = process.argv.slice(2)) {
  const values = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--harness' && argv[i + 1]) values.push(argv[++i]);
    else if (String(argv[i]).startsWith('--harness=')) values.push(String(argv[i]).slice('--harness='.length));
  }
  return values.length ? hooksLib.parseHarnessList(values.join(',')) : null;
}

const step = (name, status, detail = '') => {
  const icon = { ok: 'ok     ', changed: 'changed', drift: 'DRIFT  ', skip: 'skip   ', fail: 'FAILED ' }[status];
  console.log(`[${icon}] ${name}${detail ? ` — ${detail}` : ''}`);
  if (status === 'drift') drift++;
  if (status === 'fail') failed++;
};
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };

function ensureFile(file, content, checkOnly = CHECK) {
  if (readText(file) === content) return 'ok';
  if (checkOnly) return 'drift';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return 'changed';
}

// 0a. Local personal config (gitignored): config/secrets.env.tpl and
// config/sync.config.local.json. On a freshly cloned machine both are
// missing; `setup` (not --check) seeds them first via the config:init logic
// in scripts/config-init.cjs (exactly one `op item list` process).
// `setup:check` reports missing files as drift and never creates them.
function ensureLocalConfig(opts = {}) {
  const checkOnly = opts.check ?? opts.checkOnly ?? CHECK;
  const exists = opts.existsSync || fs.existsSync;
  const secretsFile = opts.secretsPath || opts.secretsFile || secretsLib.TEMPLATE_FILE;
  const localFile = opts.localConfigPath || opts.localConfigFile || configLib.LOCAL_CONFIG_FILE;
  const missing = [];
  if (!exists(secretsFile)) missing.push(path.relative(REPO_ROOT, secretsFile).split(path.sep).join('/'));
  if (!exists(localFile)) missing.push(path.relative(REPO_ROOT, localFile).split(path.sep).join('/'));
  if (missing.length === 0) {
    step('Local config', 'ok', 'config/secrets.env.tpl and config/sync.config.local.json present');
    return { status: 'ok', missing };
  }
  if (checkOnly) {
    step('Local config', 'drift', `missing ${missing.join(', ')} — run \`mise run config:init\` (setup --check never creates local config)`);
    return { status: 'drift', missing };
  }
  const runInit = opts.configInit || opts.initLocalConfig
    || (() => require('./config-init.cjs').runConfigInit({ ...opts, check: undefined, checkOnly: undefined }));
  try {
    const result = runInit();
    step('Local config', 'changed', `seeded missing ${missing.join(', ')} from 1Password (one \`op item list\` call)`);
    return { status: 'changed', missing, result };
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    step('Local config', 'fail', msg);
    throw err;
  }
}

// 0b. Repo-local pre-commit hook (.githooks/pre-commit runs the PII guard on
// staged blobs). Point core.hooksPath at .githooks for THIS repo only, and
// only when it is not already set — an existing value is reported and left
// unchanged. --check reports drift instead of writing.
function ensureGitHooksPath(opts = {}) {
  const checkOnly = opts.check ?? opts.checkOnly ?? CHECK;
  const repoRoot = opts.repoRoot || REPO_ROOT;
  const runFn = opts.runGit || opts.run || ((args) => {
    const r = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', timeout: 60000, windowsHide: true });
    return { status: r.error ? -1 : r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim(), error: r.error };
  });
  const get = runFn(['config', '--get', 'core.hooksPath']) || {};
  if (get.error) {
    const msg = get.error && get.error.message ? get.error.message : String(get.error);
    step('Git pre-commit hook', 'fail', `could not read core.hooksPath: ${msg}`);
    return { status: 'fail', hooksPath: '', changed: false };
  }
  const current = get.status === 0 ? String(get.out || '').trim().split(/\r?\n/)[0].trim() : '';
  if (current) {
    step('Git pre-commit hook', 'ok', `core.hooksPath already set to ${current} (left unchanged)`);
    return { status: 'ok', hooksPath: current, changed: false };
  }
  if (checkOnly) {
    step('Git pre-commit hook', 'drift', 'core.hooksPath is not set — run `mise run setup` to point it at .githooks');
    return { status: 'drift', hooksPath: '', changed: false };
  }
  const set = runFn(['config', 'core.hooksPath', '.githooks']) || {};
  if (set.status !== 0) {
    step('Git pre-commit hook', 'fail', `could not set core.hooksPath: ${String(set.out || '').trim().slice(0, 200) || 'git config failed'}`);
    return { status: 'fail', hooksPath: '', changed: false };
  }
  step('Git pre-commit hook', 'changed', 'set core.hooksPath to .githooks for this repo');
  return { status: 'changed', hooksPath: '.githooks', changed: true };
}

// 1. Linter fallback deps ------------------------------------------------------------------------
function linterDeps() {
  const { run } = require('./obsidian-sync/common.cjs');
  const src = path.join(__dirname, 'obsidian-linter');
  const deps = require('./obsidian-linter/deps-dir.cjs');
  const lock = readText(path.join(src, 'package-lock.json'));
  const stamp = path.join(deps, '.installed-lock-sha256');
  if (readText(stamp) === sha(lock) && fs.existsSync(path.join(deps, 'node_modules', 'moment'))) return step('Linter deps', 'ok', deps);
  if (CHECK) return step('Linter deps', 'drift', `not installed in ${deps}`);
  fs.mkdirSync(deps, { recursive: true });
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(src, f), path.join(deps, f));
  const r = run('npm', ['ci', '--no-fund', '--no-audit', '--loglevel=error'], { cwd: deps, timeout: 300000 });
  if (r.status !== 0) return step('Linter deps', 'fail', r.out.slice(0, 300));
  fs.writeFileSync(stamp, sha(lock));
  return step('Linter deps', 'changed', deps);
}

// 2. Agent hooks (writers in scripts/hooks/writers.cjs; absolute paths, scratch-note verified in --check) --
function isAbsoluteHookCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return false;
  if (s.includes('$CLAUDE_PROJECT_DIR')) return false;
  if (/^(?:&\s*)?mise\b/i.test(s)) return false;
  if (process.platform === 'win32') {
    return /(?:[A-Za-z]:[/\\])/.test(s);
  }
  return /(?:^|\s|")\/[^\s"]+/.test(s);
}

function findGitBashExe() {
  const candidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function runHookInShell(hookEntry, stdinJson, extraEnv = {}) {
  const cmd = String(hookEntry.command || '');
  const env = { ...process.env, ...extraEnv };
  const isPs = hookEntry.shell === 'powershell' || /^\s*&\s+/.test(cmd);
  if (process.platform === 'win32') {
    if (isPs) {
      return spawnSync('pwsh', ['-NoProfile', '-Command', cmd], {
        input: stdinJson,
        encoding: 'utf8',
        timeout: 60000,
        windowsHide: true,
        env,
      });
    }
    const gitBash = findGitBashExe();
    if (gitBash) {
      return spawnSync(gitBash, ['-c', cmd], {
        input: stdinJson,
        encoding: 'utf8',
        timeout: 60000,
        windowsHide: true,
        env,
      });
    }
    return spawnSync('cmd', ['/c', cmd], {
      input: stdinJson,
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
      env,
    });
  }
  return spawnSync('sh', ['-c', cmd], {
    input: stdinJson,
    encoding: 'utf8',
    timeout: 60000,
    env,
  });
}

function testHookCommandOnScratchNote(hookEntry, opts = {}) {
  const runner = opts.runHook || runHookInShell;
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-hook-check-'));
  try {
    // A bare scratch vault has no Linter plugin; callers (tests) may seed one
    // from a plugin directory or another vault so the hook can lint the note.
    const pluginSourceDir = opts.pluginSourceDir || opts.linterPluginDir || opts.fixturePluginDir || null;
    const seedVaultDir = opts.seedVaultDir || opts.copyPluginFromVault || null;
    const srcPluginDir = pluginSourceDir || (seedVaultDir ? path.join(seedVaultDir, '.obsidian', 'plugins', 'obsidian-linter') : null);
    if (srcPluginDir && fs.existsSync(srcPluginDir)) {
      const destPluginDir = path.join(tmpVault, '.obsidian', 'plugins', 'obsidian-linter');
      fs.mkdirSync(destPluginDir, { recursive: true });
      for (const entry of fs.readdirSync(srcPluginDir, { withFileTypes: true })) {
        if (entry.isFile()) fs.copyFileSync(path.join(srcPluginDir, entry.name), path.join(destPluginDir, entry.name));
      }
    }
    const notePath = path.join(tmpVault, 'Scratch Check.md');
    const raw = '# Scratch Check\n\nTrailing spaces   \n';
    fs.writeFileSync(notePath, raw, 'utf8');
    const payload = JSON.stringify({
      tool_input: { file_path: notePath },
      cwd: tmpVault,
    });
    const r = runner(hookEntry, payload, {
      OBSIDIAN_LINT_EXTRA_VAULTS: tmpVault,
      OBSIDIAN_LINT_BACKEND: 'headless',
    });
    if (r.error) return { ok: false, reason: r.error.message };
    if (r.status !== 0) {
      return { ok: false, reason: `exit ${r.status}: ${`${r.stdout || ''}${r.stderr || ''}`.trim().slice(0, 250)}` };
    }
    const after = fs.readFileSync(notePath, 'utf8');
    if (after === raw || !/^---\r?\ntitle: Scratch Check\r?\n/.test(after)) {
      return { ok: false, reason: 'hook exited 0 but did not lint the scratch note' };
    }
    return { ok: true };
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
}

function verifyAgentHooks(opts = {}) {
  const checkOnly = opts.check ?? opts.checkOnly ?? CHECK;
  const harnesses = opts.harnesses !== undefined
    ? opts.harnesses
    : parseHarnessFlag(opts.argv || process.argv.slice(2));
  const labels = { claude: 'Claude Code hooks', agy: 'Antigravity CLI hooks', opencode: 'OpenCode plugin' };
  return hooksLib.installAgentHooks({
    ...opts,
    checkOnly,
    harnesses,
    onResult: (res) => {
      const status = res.status === 'skipped' ? 'skip' : res.status;
      const detail = res.reasons && res.reasons.length ? res.reasons.join('; ') : (res.file || '');
      step(`${labels[res.harness] || res.harness} (${res.harness})`, status, detail);
    },
  });
}
const installAgentHooks = (opts = {}) => verifyAgentHooks({ ...opts, check: opts.check ?? opts.checkOnly });

// 3. Obsidian Desktop App + CLI helpers ----------------------------------------------------------
function appOpenVaults() {
  const file = process.platform === 'win32'
    ? path.join(process.env.APPDATA || '', 'obsidian', 'obsidian.json')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'obsidian', 'obsidian.json');
  let known = {};
  try { known = JSON.parse(readText(file) || '{}').vaults || {}; } catch { /* no app */ }
  return Object.values(known).filter((v) => v.open).map((v) => path.resolve(v.path));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const obsidianApp = require('./obsidian-app.cjs');

function obsidianCliCommand() {
  return obsidianApp.findObsidianCli() || (process.platform === 'win32' ? 'Obsidian.com' : 'obsidian');
}

function evalDesktopSyncCode(c, v, code, cliCmd = obsidianCliCommand()) {
  return c.run(cliCmd, [`vault=${v.folder}`, 'eval', `code=${code}`]);
}

function openVaultInApp(c, v, opts = {}) {
  const cliPath = opts.cliCmd || obsidianCliCommand();
  return obsidianApp.openVaultMinimized(v.path, {
    ...opts,
    cliPath,
    vaultName: v.folder,
    runCli: opts.runCli || ((cmd, args) => {
      const r = c.run(cmd, args);
      return { status: r.status, stdout: r.out || '', stderr: '', out: r.out || '' };
    }),
  });
}

async function waitForVaultReady(c, v, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 45000;
  const pollMs = opts.pollMs ?? 500;
  const wait = opts.sleep || sleep;
  const cliCmd = opts.cliCmd || obsidianCliCommand();
  const readyCode = 'JSON.stringify({init:!!app.metadataCache.initialized,syncInit:!app.internalPlugins.plugins.sync?.enabled||!!app.internalPlugins.plugins.sync?.instance?.initialized})';
  const start = Date.now();
  let lastReason = 'timed out';

  while (true) {
    const r = evalDesktopSyncCode(c, v, readyCode, cliCmd);
    if (r.status === 0) {
      const idx = (r.out || '').indexOf('=> ');
      if (idx !== -1) {
        try {
          const parsed = JSON.parse(r.out.slice(idx + 3).trim());
          if (parsed.init && parsed.syncInit) return;
          lastReason = `vault not ready yet (${r.out.slice(idx + 3).trim()})`;
        } catch {
          lastReason = `unexpected readiness output: ${(r.out || '<empty>').slice(0, 200)}`;
        }
      } else {
        lastReason = `unexpected readiness output: ${(r.out || '<empty>').slice(0, 200)}`;
      }
    } else {
      lastReason = `Obsidian CLI eval failed (exit ${r.status}): ${(r.out || 'Obsidian app not running or CLI disabled').slice(0, 200)}`;
    }
    if (Date.now() - start >= timeoutMs) {
      throw new Error(`timed out waiting for vault "${v.folder}" in Obsidian Desktop (${lastReason})`);
    }
    await wait(pollMs);
  }
}

// Fail closed: returns { status: 'connected' | 'disconnected' | 'unknown', reason, vaultName? }.
function checkDesktopSync(c, v, openVaults = appOpenVaults(), opts = {}) {
  const cliCmd = opts.cliCmd || obsidianCliCommand();
  if (!openVaults.includes(path.resolve(v.path))) {
    return { status: 'unknown', reason: `vault "${v.folder}" is not open in the Obsidian desktop app` };
  }
  // Never let Obsidian.com / obsidian CLI be the thing that launches Obsidian.
  if (!obsidianApp.isObsidianRunning(opts)) {
    return { status: 'unknown', reason: 'Obsidian desktop app is not running' };
  }
  const r = evalDesktopSyncCode(
    c,
    v,
    'JSON.stringify({connected:!!app.internalPlugins.plugins.sync?.instance?.vaultId,vaultName:app.internalPlugins.plugins.sync?.instance?.vaultName||""})',
    cliCmd
  );
  if (r.status !== 0) {
    return {
      status: 'unknown',
      reason: `Obsidian CLI eval failed (exit ${r.status}): ${(r.out || 'Obsidian app not running or CLI disabled').slice(0, 200)}`,
    };
  }
  const idx = (r.out || '').lastIndexOf('=> ');
  if (idx !== -1) {
    const raw = r.out.slice(idx + 3).trim();
    if (raw === 'true') return { status: 'connected', reason: 'sync plugin has an active vaultId' };
    if (raw === 'false') return { status: 'disconnected', reason: 'sync plugin has no active vaultId' };
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.connected === 'boolean') {
        return parsed.connected
          ? { status: 'connected', vaultName: parsed.vaultName || '', reason: `connected to "${parsed.vaultName || 'remote'}"` }
          : { status: 'disconnected', vaultName: '', reason: 'sync plugin has no active vaultId' };
      }
    } catch { /* fall through */ }
  }
  return { status: 'unknown', reason: `unexpected Obsidian CLI eval output: ${(r.out || '<empty>').slice(0, 200)}` };
}

function desktopSyncConnected(c, v, openVaults = appOpenVaults(), opts = {}) {
  const res = checkDesktopSync(c, v, openVaults, opts);
  if (res.status === 'connected') return true;
  if (res.status === 'disconnected') return false;
  return null;
}

// Headless-only guard: refuses when desktop Sync is connected.
function assertDesktopSyncDisconnected(c, v, openVaults = appOpenVaults(), opts = {}) {
  const name = `Vault ${v.folder}`;
  const desktop = checkDesktopSync(c, v, openVaults, opts);
  if (desktop.status === 'connected') {
    const msg = 'the Obsidian app still syncs this vault: in the app, Settings → Sync → Disconnect (keep the plugin enabled), then re-run';
    step(name, 'fail', msg);
    throw new Error(`${name}: ${msg}`);
  }
  if (desktop.status !== 'disconnected') {
    const msg = `cannot verify desktop Sync is disconnected (${desktop.reason}). Open the Obsidian app, enable Settings → General → Command line interface, open vault "${v.folder}", ensure Settings → Sync → Disconnect (keep the plugin enabled), leave it open, and re-run.`;
    step(name, 'fail', msg);
    throw new Error(`${name}: ${msg}`);
  }
}

// Headless-only helper: disconnects Obsidian Desktop Sync for `v` before linking `ob`.
async function disconnectDesktopSync(cOrVault, vOrOpts, openVaults = appOpenVaults(), opts = {}) {
  let c = cOrVault;
  let v = vOrOpts;
  let resolvedOpenVaults = openVaults;
  let resolvedOpts = opts;
  if (cOrVault && typeof cOrVault.run !== 'function' && cOrVault.folder) {
    v = cOrVault;
    c = require('./obsidian-sync/common.cjs');
    resolvedOpts = (vOrOpts && !Array.isArray(vOrOpts)) ? vOrOpts : {};
    resolvedOpenVaults = Array.isArray(vOrOpts) ? vOrOpts : appOpenVaults();
  }

  const name = `Vault ${v.folder}`;
  const failClosed = (msg) => {
    step(name, 'fail', msg);
    throw new Error(`${name}: ${msg}`);
  };

  let desktop = checkDesktopSync(c, v, resolvedOpenVaults, resolvedOpts);
  if (desktop.status === 'unknown') {
    const openRes = resolvedOpts.openVault ? resolvedOpts.openVault(v) : openVaultInApp(c, v, resolvedOpts);
    if (!openRes || openRes.status !== 0) {
      failClosed(`failed to open vault "${v.folder}" in Obsidian Desktop: ${(openRes && openRes.out) || 'launch failed'}`);
    }
    try {
      await waitForVaultReady(c, v, resolvedOpts);
    } catch (err) {
      failClosed(`cannot verify desktop Sync is disconnected (${err.message}). Ensure Obsidian Desktop is installed and Settings → General → Command line interface is enabled.`);
    }
    const afterOpenVaults = resolvedOpenVaults.includes(path.resolve(v.path))
      ? resolvedOpenVaults
      : [...resolvedOpenVaults, path.resolve(v.path)];
    desktop = checkDesktopSync(c, v, afterOpenVaults, { ...resolvedOpts, isRunning: () => true });
  }

  if (desktop.status === 'disconnected') {
    return { status: 'disconnected', disconnectedNow: false };
  }
  if (desktop.status !== 'connected') {
    failClosed(`cannot verify desktop Sync state (${desktop.reason})`);
  }

  const cliCmd = resolvedOpts.cliCmd || obsidianCliCommand();
  const disconnectCode = '(async()=>{const s=app.internalPlugins.plugins.sync?.instance;if(!s)throw new Error("sync plugin instance missing");if(typeof s.unsetup!=="function")throw new Error("sync.instance.unsetup is not a function");await s.unsetup();return String(!!s.vaultId)})()';
  const discRes = evalDesktopSyncCode(c, v, disconnectCode, cliCmd);
  if (discRes.status !== 0 || !/=> false/.test(discRes.out || '')) {
    failClosed(`desktop Sync disconnect failed (exit ${discRes.status}): ${(discRes.out || '<empty>').slice(0, 200)}`);
  }

  const verifyVaults = resolvedOpenVaults.includes(path.resolve(v.path))
    ? resolvedOpenVaults
    : [...resolvedOpenVaults, path.resolve(v.path)];
  const post = checkDesktopSync(c, v, verifyVaults, resolvedOpts);
  if (post.status !== 'disconnected') {
    failClosed(`post-disconnect verification failed (${post.status}: ${post.reason})`);
  }
  return { status: 'disconnected', disconnectedNow: true };
}

// Plugin deployment opts: everything the caller was given (notably an
// injected fetch in tests, or a plugins config path) plus any explicit
// pluginDeployOpts, with the caller's check flag winning last.
function pluginDeployOptsFor(opts = {}, extra = {}) {
  const { pluginDeployOpts, ...rest } = opts || {};
  return { ...rest, ...(pluginDeployOpts || {}), ...extra };
}

async function deployPluginsForVault(v, opts = {}) {
  const checkOnly = opts.check ?? CHECK;
  const name = `Plugins ${v.folder}`;
  if (!fs.existsSync(v.path)) {
    step(name, checkOnly ? 'drift' : 'fail', `vault directory missing (${v.path})`);
    return { status: checkOnly ? 'drift' : 'fail', changes: [], drifts: ['vault missing'], errors: [] };
  }
  try {
    const { deployVaultConfig } = require('./obsidian-plugins/deploy.cjs');
    const res = await deployVaultConfig(v.path, { ...opts, check: checkOnly });
    const firstError = res.errors && res.errors[0] ? (res.errors[0].message || String(res.errors[0])) : '';
    const detail = res.status === 'ok'
      ? 'plugins seeded & up to date, Linter rules & app.json up to date'
      : res.status === 'drift'
        ? `${res.drifts.length} file(s) missing/differ: ${res.drifts.slice(0, 4).join(', ')}`
        : res.status === 'fail'
          ? `${res.errors.length} plugin(s) failed to seed: ${firstError}`
          : `${res.changes.length} file(s) deployed`;
    step(name, res.status, detail);
    return res;
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    step(name, 'fail', message);
    return { status: 'fail', changes: [], drifts: [], errors: [{ message }] };
  }
}

// Secrets (scripts/lib/secrets.cjs): values come from the environment or
// config/secrets.env.tpl, resolved in batches with at most one `op` process
// per batch (see resolveBatch there). A vault's E2EE password lives in
// OBSIDIAN_E2EE_<FOLDER>; printing the env var name is fine, printing its
// value or reference is not.
function normalizeSecrets(raw) {
  if (!raw) return raw;
  const out = { ...raw };
  if (typeof out.resolveBatch !== 'function' && typeof out.getSecret === 'function') {
    out.resolveBatch = (names) => {
      const result = {};
      for (const n of names || []) {
        const v = out.getSecret(n);
        result[n] = v === undefined || v === null || v === '' ? null : String(v);
      }
      return result;
    };
  }
  if (typeof out.getSecret !== 'function' && typeof out.resolveBatch === 'function') {
    out.getSecret = (n) => {
      const v = out.resolveBatch([n])[n];
      return v === undefined || v === null || v === '' ? null : String(v);
    };
  }
  return out;
}

function secretsFor(c, opts = {}) {
  if (opts.secrets && (typeof opts.secrets.getSecret === 'function' || typeof opts.secrets.resolveBatch === 'function')) {
    return normalizeSecrets(opts.secrets);
  }
  if (typeof opts.getSecret === 'function' || typeof opts.resolveBatch === 'function' || typeof opts.runBatch === 'function') {
    const hasFakeBatch = typeof opts.runBatch === 'function';
    const base = hasFakeBatch && typeof opts.getSecret !== 'function'
      ? secretsLib.createSecrets({
          env: opts.env,
          templatePath: opts.templatePath,
          template: opts.template,
          templateText: opts.templateText,
          runBatch: opts.runBatch,
          opRun: opts.opRun,
        })
      : {
          getSecret: typeof opts.getSecret === 'function' ? (n) => opts.getSecret(n) : undefined,
          getSecretRef: typeof opts.getSecretRef === 'function' ? (n) => opts.getSecretRef(n) : undefined,
          resolveBatch: typeof opts.resolveBatch === 'function' ? (names) => opts.resolveBatch(names) : undefined,
        };
    return normalizeSecrets(base);
  }
  if (c && typeof c.makeSecrets === 'function') {
    return normalizeSecrets(c.makeSecrets(opts));
  }
  if (c && typeof c.getSecret === 'function') {
    return normalizeSecrets({
      getSecret: (n) => c.getSecret(n),
      getSecretRef: typeof c.getSecretRef === 'function' ? (n) => c.getSecretRef(n) : undefined,
      resolveBatch: typeof c.resolveSecretsBatch === 'function' ? (names) => c.resolveSecretsBatch(names, opts) : undefined,
    });
  }
  return secretsLib.createSecrets({
    env: opts.env,
    templatePath: opts.templatePath,
    template: opts.template,
    templateText: opts.templateText,
    runBatch: opts.runBatch,
    opRun: opts.opRun,
  });
}

function e2eeSecretNameFor(v) {
  return secretsLib.e2eeSecretName(v.folder);
}

function e2eeConfigured(c, v, opts = {}) {
  const secrets = secretsFor(c, opts);
  const name = e2eeSecretNameFor(v);
  if (typeof secrets.getSecretRef !== 'function') return false;
  try { const ref = secrets.getSecretRef(name); return ref !== null && ref !== undefined; } catch { return false; }
}

function resolveE2eePassword(c, v, opts = {}) {
  const secrets = secretsFor(c, opts);
  const name = e2eeSecretNameFor(v);
  let ref = null;
  if (typeof secrets.getSecretRef === 'function') {
    try { ref = secrets.getSecretRef(name); } catch { ref = null; }
  }
  // A batch resolved once for every vault needing linking (headlessSync)
  // takes precedence: no further `op` process may be spawned per vault.
  const preResolved = opts.e2eeResolved || opts.e2eeValues;
  if (preResolved && Object.prototype.hasOwnProperty.call(preResolved, name)) {
    const value = preResolved[name] === undefined || preResolved[name] === '' ? null : preResolved[name];
    const configured = ref !== null && ref !== undefined ? true : Boolean(value);
    return { name, ref, value: configured ? value : null, configured };
  }
  const value = secrets.getSecret(name) || null;
  const configured = ref !== null && ref !== undefined ? true : Boolean(value);
  return { name, ref, value, configured };
}

// Resolve the E2EE passwords for every vault that needs linking in this run
// in ONE batch (one `op` process), before the linking loop. Names already
// provided as plain environment values are excluded inside resolveBatch.
// Returns { <env var name>: <value|null> } keyed by e2eeSecretNameFor(vault).
// Throws when the batch cannot be resolved — callers fail the vault without
// linking rather than half-linking with a guessed password of null when a
// reference is configured (syncVault re-checks `configured` per vault).
function resolveE2eeBatch(c, vaults, opts = {}) {
  const secrets = secretsFor(c, opts);
  const names = [];
  const byName = {};
  for (const v of vaults || []) {
    const name = e2eeSecretNameFor(v);
    byName[name] = v;
    if (!names.includes(name)) names.push(name);
  }
  if (names.length === 0) return {};
  if (typeof secrets.resolveBatch !== 'function') {
    const out = {};
    for (const name of names) out[name] = secrets.getSecret(name) || null;
    return out;
  }
  return secrets.resolveBatch(names);
}
const resolveE2eePasswordsBatch = resolveE2eeBatch;

// Sync settings safety: the .obsidian plugin settings must keep syncing
// (community-plugin / community-plugin-data in `configs`), because mobile
// devices receive the Linter rules and plugins through Sync. setup:check
// reports drift when a vault's effective configs drops either entry, and
// applying a sync-config always re-adds them (see applySyncConfig below).
const REQUIRED_SYNC_CONFIGS = ['community-plugin', 'community-plugin-data'];

function effectiveSyncConfigs(v, cfg) {
  const list = (v && v.sync && v.sync.configs) || (v && v.configs)
    || (cfg && cfg.defaults && cfg.defaults.configs) || [];
  return Array.isArray(list) ? [...list] : [];
}

function configsWithRequiredSyncSettings(list) {
  const out = Array.isArray(list) ? [...list] : [];
  for (const required of REQUIRED_SYNC_CONFIGS) {
    if (!out.includes(required)) out.push(required);
  }
  return out;
}
const ensureRequiredSyncConfigs = configsWithRequiredSyncSettings;

function findSyncConfigDrift(cfg) {
  const problems = [];
  for (const v of (cfg && cfg.vaults) || []) {
    const configs = effectiveSyncConfigs(v, cfg);
    const missing = REQUIRED_SYNC_CONFIGS.filter((name) => !configs.includes(name));
    if (missing.length) {
      problems.push({ folder: v.folder || v.path, vault: v.folder, missing, configs });
    }
  }
  return problems;
}
const checkSyncConfigDrift = findSyncConfigDrift;
const getSyncConfigDrift = findSyncConfigDrift;

function reportSyncConfigDrift(cfg, opts = {}) {
  const problems = findSyncConfigDrift(cfg);
  const shouldReport = opts.check ?? opts.checkOnly ?? CHECK;
  if (shouldReport) {
    for (const p of problems) {
      step(
        `Vault ${p.folder} Sync configs`,
        'drift',
        `configs missing ${p.missing.join(', ')} — .obsidian plugin settings must keep syncing `
          + `for mobile devices (effective configs: ${p.configs.join(',') || '(none)'})`,
      );
    }
  }
  return problems;
}

// 4. Desktop role setup --------------------------------------------------------------------------
async function desktopSync(c = require('./obsidian-sync/common.cjs'), openVaults = appOpenVaults(), opts = {}) {
  const checkOnly = opts.check ?? CHECK;
  const cfg = c.loadConfig();
  configLib.requireVaults(cfg);
  if (checkOnly) reportSyncConfigDrift(cfg, { check: true });
  // Desktop role installs no systemd timer: the Obsidian app syncs
  // continuously and the agent hooks cover agents.
  console.log(`Role: desktop — Obsidian root: ${cfg.rootPath} — vaults: ${cfg.vaults.map((v) => v.folder).join(', ')}`);

  // 4a. Enforce one sync client per vault: refuse if `ob` is linked for any vault.
  let obConflict = false;
  for (const v of cfg.vaults) {
    if (c.obLinked(v)) {
      obConflict = true;
      step(`Vault ${v.folder} (ob guard)`, 'fail', `ob Headless Sync is linked on a desktop machine; run \`ob sync-unlink --path "${v.path}"\` first`);
    }
  }
  if (obConflict) {
    throw new Error('Desktop role refuses to proceed while `ob` Headless Sync is linked for one or more vaults.');
  }

  // 4b. Verify Obsidian CLI availability & obsidian.json cli=true.
  const cliPath = opts.cliCmd || obsidianApp.findObsidianCli();
  const obsJson = opts.obsJson !== undefined ? opts.obsJson : obsidianApp.readObsidianJson();
  if (!cliPath) {
    step('Obsidian CLI', 'fail', 'Obsidian CLI binary not found (install Obsidian >= 1.12.7)');
  } else if (!obsJson || obsJson.cli !== true) {
    step('Obsidian CLI', 'drift', 'enable Settings → General → Command line interface in the Obsidian app');
  } else {
    step('Obsidian CLI', 'ok', cliPath);
  }

  // 4d. Verify desktop Sync status for each vault via CLI (CLI cannot non-interactively connect
  //     a remote vault with E2E password, so print the exact one-time in-app step on drift).
  for (const v of cfg.vaults) {
    const name = `Vault ${v.folder}`;
    let desktop = checkDesktopSync(c, v, openVaults, { ...opts, cliCmd: cliPath || obsidianCliCommand() });
    if (!checkOnly && desktop.status === 'unknown' && cliPath && obsJson && obsJson.cli === true) {
      const openRes = opts.openVault ? opts.openVault(v) : openVaultInApp(c, v, { ...opts, cliCmd: cliPath });
      if (openRes && openRes.status === 0) {
        try {
          await waitForVaultReady(c, v, { ...opts, cliCmd: cliPath });
          const updatedOpen = openVaults.includes(path.resolve(v.path)) ? openVaults : [...openVaults, path.resolve(v.path)];
          desktop = checkDesktopSync(c, v, updatedOpen, { ...opts, cliCmd: cliPath, isRunning: () => true });
        } catch { /* report unknown below */ }
      }
    }

    if (desktop.status === 'connected') {
      const remoteLabel = desktop.vaultName || v.remoteVault;
      step(name, 'ok', `desktop Sync connected (${remoteLabel})`);
    } else {
      const e2eHint = e2eeConfigured(c, v, opts) ? ` using the E2E password from 1Password (env var ${e2eeSecretNameFor(v)})` : '';
      const oneTimeStep = `In Obsidian, open vault "${v.folder}" → Settings → Sync → Connect to remote vault "${v.remoteVault}"${e2eHint}`;
      step(name, 'drift', `${desktop.reason}. One-time step: ${oneTimeStep}`);
    }
  }

  // 4d. Canonical Linter rules sync.
  if (!opts.skipPluginDeploy) {
    const { syncLinterRules } = require('./obsidian-plugins/rules-sync.cjs');
    const rulesRes = await syncLinterRules(cfg, {
      check: checkOnly,
      canonicalPath: opts.canonicalPath,
      rulesDataPath: opts.rulesDataPath,
    });
    if (rulesRes.diverged.length > 0) {
      step(
        'Linter rules sync',
        checkOnly ? 'drift' : 'changed',
        `data.json DIVERGED in ${rulesRes.diverged.join(', ')}${checkOnly ? ' — run `mise run lint:rules:sync`' : ' (pushed canonical copy)'}`
      );
    } else if (rulesRes.missing.length > 0) {
      step('Linter rules sync', checkOnly ? 'drift' : 'changed', `${checkOnly ? 'missing' : 'deployed'} canonical data.json in ${rulesRes.missing.join(', ')}`);
    } else if (rulesRes.vaultMissing.length > 0) {
      step('Linter rules sync', 'drift', `vault folder missing: ${rulesRes.vaultMissing.join(', ')}`);
    } else {
      step('Linter rules sync', 'ok', 'all vaults match canonical data.json');
    }

    for (const v of cfg.vaults) {
      await deployPluginsForVault(v, pluginDeployOptsFor(opts, { check: checkOnly }));
    }
  }
}

// 5. Headless role setup (unchanged `ob` flow) ---------------------------------------------------
function applySyncConfig(c, cfg, v, mode) {
  const s = v.sync;
  return c.run('ob', ['sync-config', '--path', v.path, '--mode', mode, '--conflict-strategy', s.conflictStrategy,
    '--file-types', s.fileTypes.join(','), '--configs', configsWithRequiredSyncSettings(s.configs).join(','), '--excluded-folders', s.excludedFolders.join(','),
    '--device-name', cfg.deviceName]);
}

// Headless-only: install (or, in check mode, report drift for) the systemd
// user timer that runs lint-then-sync periodically. Rendering, quoting,
// linger and the systemctl calls live in scripts/headless/systemd.cjs and
// are all injectable; this wrapper only translates the result into steps.
function ensureHeadlessSyncTimer(opts = {}) {
  const checkOnly = opts.check ?? opts.checkOnly ?? CHECK;
  const cfg = opts.cfg || opts.config;
  let res;
  try {
    const systemdLib = require('./headless/systemd.cjs');
    res = systemdLib.ensureSystemdTimer({
      ...opts,
      cfg,
      check: checkOnly,
      checkOnly,
      scriptPath: opts.scriptPath || path.join(REPO_ROOT, 'scripts', 'headless', 'lint-then-sync.cjs'),
    });
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    step('Headless sync timer', 'fail', msg);
    return { status: 'fail', reasons: [msg] };
  }
  if (res.status === 'skipped') {
    step('Headless sync timer', 'skip', res.reason);
  } else if (res.status === 'fail') {
    step('Headless sync timer', 'fail', (res.reasons || []).join('; ') || 'failed');
  } else if (res.status === 'drift') {
    const mainReasons = (res.driftReasons || []).filter((r) => !/^linger is off/.test(r));
    if (mainReasons.length) {
      step('Headless sync timer', 'drift', mainReasons.join('; '));
    } else {
      // Only linger is off (reported separately below); the units, enabled
      // state, and active state themselves match.
      step('Headless sync timer', 'ok', `installed in ${res.systemdUserDir} (every ${res.syncInterval}), timer enabled and active`);
    }
  } else if (res.status === 'changed') {
    step('Headless sync timer', 'changed', `${(res.changedFiles || []).join(', ')} installed in ${res.systemdUserDir} (every ${res.syncInterval}), timer enabled`);
  } else {
    step('Headless sync timer', 'ok', checkOnly
      ? `installed in ${res.systemdUserDir} (every ${res.syncInterval}), timer enabled and active`
      : `installed in ${res.systemdUserDir} (every ${res.syncInterval}), timer enabled`);
  }
  if (res.linger && res.linger.enabled === false) {
    // Warn only: never run sudo from setup. The user runs the printed
    // command once so the timer survives logout/reboot without a login.
    step('Headless sync timer linger', 'drift', `linger is off — run: ${res.linger.command}`);
  }
  return res;
}
const installHeadlessSyncTimer = ensureHeadlessSyncTimer;
const setupHeadlessTimer = ensureHeadlessSyncTimer;
const ensureSystemdTimer = ensureHeadlessSyncTimer;

async function syncVault(c, cfg, v, remoteList, openVaults = appOpenVaults(), opts = {}) {
  const checkOnly = opts.check ?? CHECK;
  const name = `Vault ${v.folder}`;
  if (!remoteList.includes(`"${v.remoteVault}"`)) return step(name, 'fail', `remote vault "${v.remoteVault}" not in your account`);

  if (checkOnly) assertDesktopSyncDisconnected(c, v, openVaults, opts);
  else await disconnectDesktopSync(c, v, openVaults, opts);

  if (c.obLinked(v)) {
    if (checkOnly) {
      step(name, 'ok', `linked (${v.path})`);
      if (!opts.skipPluginDeploy) await deployPluginsForVault(v, pluginDeployOptsFor(opts, { check: true }));
      return;
    }
    const r = applySyncConfig(c, cfg, v, v.sync.mode);
    step(name, r.status === 0 ? 'ok' : 'fail', r.status === 0 ? `linked, settings applied (${v.path})` : r.out.slice(0, 300));
    if (r.status === 0 && !opts.skipPluginDeploy) {
      await deployPluginsForVault(v, pluginDeployOptsFor(opts, { check: checkOnly }));
    }
    return;
  }
  if (checkOnly) return step(name, 'drift', 'not linked');

  fs.mkdirSync(v.path, { recursive: true });
  const args = ['sync-setup', '--vault', v.remoteVault, '--path', v.path, '--device-name', cfg.deviceName];
  const e2eeInfo = resolveE2eePassword(c, v, opts);
  const e2ee = e2eeInfo.configured ? e2eeInfo.value : null;
  if (e2eeInfo.configured && !e2ee) return step(name, 'fail', `could not read the E2E password for ${e2eeInfo.name} from 1Password (locked, or reference wrong)`);
  if (e2ee) args.push('--password', e2ee);
  let r = c.run('ob', args, { timeout: 300000, input: '' });
  if (r.status !== 0) return step(name, 'fail', `link: ${secretsLib.redactSecrets(r.out, [e2ee]).slice(0, 300)}`);

  // First pass download-only: a new or near-empty local folder must never push over the remote.
  r = applySyncConfig(c, cfg, v, 'pull-only');
  if (r.status === 0) r = c.run('ob', ['sync', '--path', v.path], { timeout: 1800000 });
  if (r.status !== 0) return step(name, 'fail', `first download: ${r.out.slice(-300)}`);
  r = applySyncConfig(c, cfg, v, v.sync.mode);
  step(name, r.status === 0 ? 'changed' : 'fail', r.status === 0 ? `linked, downloaded, mode ${v.sync.mode} (${v.path})` : r.out.slice(0, 300));
  if (r.status === 0 && !opts.skipPluginDeploy) {
    await deployPluginsForVault(v, pluginDeployOptsFor(opts, { check: checkOnly }));
  }
}

async function headlessSync(c = require('./obsidian-sync/common.cjs'), openVaults = appOpenVaults(), opts = {}) {
  const checkOnly = opts.check ?? CHECK;
  const cfg = c.loadConfig();
  configLib.requireVaults(cfg);
  if (checkOnly) reportSyncConfigDrift(cfg, { check: true });
  console.log(`Role: headless — Obsidian root: ${cfg.rootPath} — vaults: ${cfg.vaults.map((v) => v.folder).join(', ')}`);

  let acct = c.obAccountCheck();
  if (acct.result === 'offline') return step('Headless Sync', 'fail', 'offline; cannot reach Obsidian');
  if (acct.result === 'auth') {
    if (checkOnly) return step('Obsidian sign-in', 'drift', 'not signed in');
    const r = c.obLogin(cfg, {
      secrets: opts.secrets,
      getSecret: opts.getSecret,
      resolveBatch: opts.resolveBatch,
      runBatch: opts.runBatch,
      opRun: opts.opRun,
      env: opts.env,
      templatePath: opts.templatePath,
      template: opts.template,
      templateText: opts.templateText,
    });
    if (!r.ok) return step('Obsidian sign-in', 'fail', `${r.detail}. Unlock 1Password and re-run.`);
    acct = c.obAccountCheck();
    step('Obsidian sign-in', acct.result === 'ok' ? 'changed' : 'fail', 'from 1Password');
    if (acct.result !== 'ok') return;
  } else step('Obsidian sign-in', 'ok');

  for (const v of cfg.vaults) {
    if (checkOnly) assertDesktopSyncDisconnected(c, v, openVaults, opts);
    else await disconnectDesktopSync(c, v, openVaults, opts);
  }

  // Resolve the E2EE passwords for ALL vaults that need linking in this run
  // in one batch (one `op` process), before the linking loop — never one
  // `op` process per vault. Check mode resolves nothing.
  let e2eeResolved = {};
  if (!checkOnly) {
    const toLink = cfg.vaults.filter((v) => acct.out.includes(`"${v.remoteVault}"`) && !c.obLinked(v));
    if (toLink.length) {
      try {
        e2eeResolved = resolveE2eeBatch(c, toLink, opts) || {};
      } catch {
        step('E2EE passwords', 'fail', 'could not resolve E2EE passwords from 1Password in one batch (locked, or `op` not signed in) — vaults with a configured E2EE password will not link');
        e2eeResolved = {};
        for (const v of toLink) e2eeResolved[e2eeSecretNameFor(v)] = null;
      }
    }
  }

  for (const v of cfg.vaults) await syncVault(c, cfg, v, acct.out, openVaults, { ...opts, e2eeResolved });

  // Periodic lint-then-sync timer (headless only). In --check mode this
  // reports drift instead of writing; without systemd it skips cleanly.
  if (!opts.skipSystemdTimer && !opts.skipHeadlessTimer && !opts.skipTimer) {
    ensureHeadlessSyncTimer({ ...opts, cfg, check: checkOnly });
  }
}

function usage() {
  return [
    'Usage: node scripts/setup-machine.cjs [--role desktop|headless] [--check] [--no-sync] [--harness <list>]',
    '',
    'Per-machine setup. On a freshly cloned machine, missing local config',
    '(config/secrets.env.tpl, config/sync.config.local.json) is seeded first',
    'by the config:init logic (exactly one `op item list` process); --check',
    'reports missing local config as drift and never creates it. Setup also',
    'points this repo\'s core.hooksPath at .githooks when unset.',
    '',
    'New machine: install mise (or run bootstrap.sh / bootstrap.ps1), clone,',
    '`mise trust`, `mise run config:init`, `mise run config:check`,',
    '`mise run setup`, `mise run setup:check`.',
    '',
    'Headless machines have no 1Password desktop app: `op` there uses',
    '`op signin` or a service account token (OP_SERVICE_ACCOUNT_TOKEN). The',
    'one-call-per-batch design still applies — every batch of secrets is',
    'resolved with a single `op` process.',
    '',
    'Flags:',
    '  --role desktop|headless   machine role (default: auto-detect)',
    '  --harness a,b,c           only these agent harnesses: claude, agy, opencode',
    '  --no-sync                 skip Sync & plugin deployment',
    '  --check                   report drift, change nothing (exit 1 on drift)',
    '  --help                    show this text',
  ].join('\n');
}

if (require.main === module) {
  (async () => {
    if (process.argv.includes('--help') || process.argv.includes('-h')) {
      console.log(usage());
      return;
    }
    const c = require('./obsidian-sync/common.cjs');
    console.log(`obsidian-vault-tools: ${REPO_ROOT}${CHECK ? ' (check only)' : ''}`);
    ensureLocalConfig();
    ensureGitHooksPath();
    const cfg = c.loadConfig();
    const role = c.resolveMachineRole(cfg, { role: parseRoleFlag() });
    console.log(`Role: ${role}`);
    linterDeps();
    verifyAgentHooks();
    if (NO_SYNC) step('Sync', 'skip', '--no-sync');
    else if (role === 'desktop') await desktopSync(c);
    else await headlessSync(c);
    if (failed) process.exitCode = 2;
    else if (CHECK && drift) process.exitCode = 1;
  })().catch((err) => {
    console.error(err && err.message ? err.message : String(err));
    process.exitCode = 2;
  });
}

module.exports = {
  REPO_ROOT,
  parseRoleFlag,
  parseHarnessFlag,
  ensureFile,
  isAbsoluteHookCommand,
  testHookCommandOnScratchNote,
  verifyAgentHooks,
  installAgentHooks,
  writeClaudeHooks: hooksLib.writeClaudeHooks,
  writeAgyHooks: hooksLib.writeAgyHooks,
  writeOpenCodePlugin: hooksLib.writeOpenCodePlugin,
  checkClaudeHooks: hooksLib.checkClaudeHooks,
  checkAgyHooks: hooksLib.checkAgyHooks,
  checkOpenCodePlugin: hooksLib.checkOpenCodePlugin,
  resolveNodePath: hooksLib.resolveNodePath,
  buildHookCommand: hooksLib.buildHookCommand,
  appOpenVaults,
  openVaultInApp,
  waitForVaultReady,
  checkDesktopSync,
  desktopSyncConnected,
  assertDesktopSyncDisconnected,
  disconnectDesktopSync,
  deployPluginsForVault,
  pluginDeployOptsFor,
  desktopSync,
  syncVault,
  headlessSync,
  REQUIRED_SYNC_CONFIGS,
  effectiveSyncConfigs,
  configsWithRequiredSyncSettings,
  ensureRequiredSyncConfigs,
  findSyncConfigDrift,
  checkSyncConfigDrift,
  reportSyncConfigDrift,
  ensureHeadlessSyncTimer,
  installHeadlessSyncTimer,
  setupHeadlessTimer,
  ensureSystemdTimer,
  secretsFor,
  e2eeSecretNameFor,
  resolveE2eePassword,
  resolveE2eeBatch,
  resolveE2eePasswordsBatch,
  ensureLocalConfig,
  ensureGitHooksPath,
  usage,
};
