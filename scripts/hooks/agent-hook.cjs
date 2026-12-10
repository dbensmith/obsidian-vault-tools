#!/usr/bin/env node
'use strict';
// Single entrypoint for agent hooks (Claude Code, Antigravity CLI `agy`, OpenCode).
//
// Usage:
//   node agent-hook.cjs --harness <claude|agy|opencode> --event <post-edit|stop>
//
// Reads a JSON payload on stdin, normalises it to { filePaths, cwd }, and:
//   - post-edit: lints the given notes inside their configured vault
//   - stop:      lints the vault's changed notes (delegates to the existing
//                `--hook --sweep` logic in obsidian-lint.cjs)
//
// Fast path FIRST: the vault list is loaded with plain fs (no linter, no
// config library, nothing spawned). Outside a configured vault — or for a
// non-Markdown post-edit path — this exits 0 at once, so the hook costs
// almost nothing for ordinary coding work.
//
// Output contract:
//   - claude:   a note the Linter cannot lint prints the reason to stderr and
//               exits 2 on post-edit (the agent sees it); 0 otherwise. Stop
//               never blocks (always 0).
//   - agy:      always prints {} to stdout and exits 0; failures go to stderr.
//   - opencode: exit code only; the generated plugin ignores failures.
// A broken hook must never break an agent turn: unexpected errors are
// printed to stderr and exit 0.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HARNESS_ALIASES = { antigravity: 'agy', gemini: 'agy' };

function normalizeHarness(harness) {
  const h = String(harness || 'claude').trim().toLowerCase();
  return HARNESS_ALIASES[h] || h;
}

function normalizeEventName(event) {
  const e = String(event || 'post-edit').trim().toLowerCase();
  if (e === 'stop') return 'stop';
  return 'post-edit';
}

function parseArgs(argv = process.argv.slice(2)) {
  let harness = 'claude';
  let event = 'post-edit';
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--harness' && args[i + 1] !== undefined) harness = String(args[++i]);
    else if (a.startsWith('--harness=')) harness = a.slice('--harness='.length);
    else if (a === '--event' && args[i + 1] !== undefined) event = String(args[++i]);
    else if (a.startsWith('--event=')) event = a.slice('--event='.length);
  }
  return { harness: normalizeHarness(harness), event: normalizeEventName(event) };
}

function asObject(v) {
  if (typeof v === 'string') {
    try { const parsed = JSON.parse(v); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; }
    catch { return {}; }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

function firstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim() !== '') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

// ---------------------------------------------------------------------------
// Payload normalisation: every harness -> { filePaths: string[], cwd: string }
// ---------------------------------------------------------------------------
function cwdFrom(obj) {
  const o = asObject(obj);
  const direct = firstString(o.cwd, o.currentWorkingDirectory, o.current_working_directory);
  if (direct) return direct;
  const lists = [o.workspacePaths, o.workspace_paths, o.workspacePath, o.workspace_path];
  for (const list of lists) {
    if (Array.isArray(list) && list.length) {
      const first = firstString(list[0]);
      if (first) return first;
    } else {
      const single = firstString(list);
      if (single) return single;
    }
  }
  return '';
}

function normalizePayload(payload, harnessOrOpts, eventMaybe) {
  let harness = 'claude';
  let event = 'post-edit';
  if (typeof harnessOrOpts === 'string') {
    harness = harnessOrOpts;
    if (typeof eventMaybe === 'string') event = eventMaybe;
  } else if (harnessOrOpts && typeof harnessOrOpts === 'object') {
    harness = harnessOrOpts.harness || harness;
    event = harnessOrOpts.event || event;
  }
  harness = normalizeHarness(harness);
  event = normalizeEventName(event);

  const p = asObject(payload);
  const filePaths = [];
  const addPath = (v) => {
    const s = firstString(v);
    if (s && !filePaths.includes(s)) filePaths.push(s);
  };
  let cwd = '';

  if (harness === 'opencode') {
    // The generated OpenCode plugin passes { filePaths, cwd } directly.
    const directPaths = Array.isArray(p.filePaths) ? p.filePaths : (p.filePaths ? [p.filePaths] : []);
    for (const v of directPaths) addPath(v);
    addPath(p.filePath);
    addPath(p.path);
    cwd = cwdFrom(p);
  } else if (harness === 'agy') {
    if (event !== 'stop') {
      const toolCall = asObject(p.toolCall || p.tool_call || {});
      const err = p.error !== undefined ? p.error : toolCall.error;
      const hasError = typeof err === 'string' ? err.trim() !== '' : Boolean(err);
      const rawName = firstString(toolCall.name, toolCall.toolName, toolCall.tool_name, p.toolName, p.tool_name, p.name);
      const baseName = rawName.toLowerCase().split(/[\s.:]+/).filter(Boolean).pop() || '';
      const eligible = !baseName || ['write_file', 'edit_file', 'write', 'edit'].includes(baseName);
      const args = asObject(toolCall.args || toolCall.arguments || p.args || p.arguments || {});
      if (!hasError && eligible) {
        addPath(firstString(
          args.Path, args.path, args.filePath, args.file_path, args.file, args.target_file, args.targetFile,
          toolCall.Path, toolCall.path, toolCall.filePath, toolCall.file_path
        ));
      }
    }
    cwd = cwdFrom(p) || cwdFrom(p.toolCall || p.tool_call || {});
  } else {
    // Claude Code (and a defensive generic fallback for unknown harnesses).
    if (event !== 'stop') {
      const ti = asObject(p.tool_input || p.toolInput || {});
      addPath(firstString(ti.file_path, ti.filePath, ti.path, ti.Path, p.file_path));
      if (filePaths.length === 0) {
        // Generic fallbacks: agy-shaped and direct OpenCode-shaped payloads.
        const toolCall = asObject(p.toolCall || p.tool_call || {});
        const args = asObject(toolCall.args || toolCall.arguments || {});
        addPath(firstString(args.Path, args.path, args.filePath, args.file_path, toolCall.Path, toolCall.path));
        const directPaths = Array.isArray(p.filePaths) ? p.filePaths : (p.filePaths ? [p.filePaths] : []);
        for (const v of directPaths) addPath(v);
      }
    }
    cwd = cwdFrom(p);
  }

  if (event === 'stop') return { filePaths: [], cwd };
  return { filePaths, cwd };
}
const normalizeHookPayload = normalizePayload;

// ---------------------------------------------------------------------------
// Fast vault loading with plain fs (sync.config.json + local override).
// Mirrors scripts/lib/config.cjs without requiring it, so the fast path
// loads nothing beyond node builtins fs/os/path.
// ---------------------------------------------------------------------------
function expandHomeFast(p, homedir) {
  const home = typeof homedir === 'function' ? homedir() : (homedir || os.homedir());
  const s = String(p);
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(home, s.slice(2));
  return s;
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function loadVaultPathsFast(opts = {}) {
  const env = opts.env || process.env;
  const repoRoot = opts.repoRoot || path.resolve(__dirname, '..', '..');
  const homedir = opts.homedir !== undefined ? opts.homedir : opts.homeDir;
  const configFile = opts.configFile || env.OBSIDIAN_VAULT_TOOLS_CONFIG_FILE ||
    path.join(repoRoot, 'config', 'sync.config.json');
  const localConfigFile = opts.localConfigFile || env.OBSIDIAN_VAULT_TOOLS_LOCAL_CONFIG_FILE ||
    path.join(repoRoot, 'config', 'sync.config.local.json');

  const tracked = asObject(readJsonSafe(configFile));
  const local = readJsonSafe(localConfigFile);
  const localObj = local && typeof local === 'object' ? local : null;

  const rootRaw = (localObj && localObj.root !== undefined ? localObj.root : tracked.root) || '~/Obsidian';
  const expandedRoot = expandHomeFast(rootRaw, homedir);
  const rootPath = path.isAbsolute(expandedRoot) ? path.resolve(expandedRoot) : path.resolve(repoRoot, expandedRoot);

  const vaultsRaw = (localObj && Array.isArray(localObj.vaults))
    ? localObj.vaults
    : (Array.isArray(tracked.vaults) ? tracked.vaults : []);

  const paths = [];
  const seen = new Set();
  const pushResolved = (resolved) => {
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) { seen.add(key); paths.push(resolved); }
  };
  const pushVaultPath = (value) => {
    const expanded = expandHomeFast(value, homedir);
    pushResolved(path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(rootPath, expanded));
  };

  for (const v of vaultsRaw) {
    if (typeof v === 'string') { if (v.trim()) pushVaultPath(v); continue; }
    const o = asObject(v);
    if (typeof o.path === 'string' && o.path.trim() !== '') pushVaultPath(o.path);
    else if (typeof o.folder === 'string' && o.folder.trim() !== '') pushResolved(path.resolve(rootPath, o.folder));
  }

  // Scratch/test vaults injected through the environment (same conventions
  // obsidian-lint.cjs already honours).
  if (typeof env.OBSIDIAN_VAULT === 'string' && env.OBSIDIAN_VAULT.trim() !== '') {
    pushResolved(path.resolve(expandHomeFast(env.OBSIDIAN_VAULT.trim(), homedir)));
  }
  const extra = typeof env.OBSIDIAN_LINT_EXTRA_VAULTS === 'string' ? env.OBSIDIAN_LINT_EXTRA_VAULTS : '';
  if (extra) {
    for (const entry of extra.split(path.delimiter)) {
      if (entry.trim()) pushResolved(path.resolve(expandHomeFast(entry.trim(), homedir)));
    }
  }
  return paths;
}
const loadConfiguredVaultPaths = loadVaultPathsFast;
const getVaultPaths = loadVaultPathsFast;

function isPathInside(childPath, parentDir) {
  const abs = path.resolve(String(childPath));
  const parent = path.resolve(String(parentDir));
  const rel = path.relative(parent, abs);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function findVaultForPath(targetPath, vaults = []) {
  const abs = path.resolve(String(targetPath));
  const sorted = [...vaults].sort((a, b) => String(b).length - String(a).length);
  for (const v of sorted) {
    if (v && isPathInside(abs, v)) return path.resolve(String(v));
  }
  return null;
}
const vaultForPath = findVaultForPath;

// ---------------------------------------------------------------------------
// Default lint runner: delegate to obsidian-lint.cjs (never duplicate it).
// Post-edit lints explicit files with --vault; stop reuses --hook --sweep.
// child_process is required lazily, only after the fast path has passed.
// ---------------------------------------------------------------------------
function defaultRunLint({ vaultDir, filePaths = [], sweep = false, env } = {}) {
  const { spawn } = require('node:child_process');
  const script = path.join(__dirname, '..', 'obsidian-linter', 'obsidian-lint.cjs');
  const args = sweep
    ? ['--hook', '--sweep', '--vault', vaultDir]
    : ['--vault', vaultDir, '--quiet', ...filePaths];
  const input = sweep ? JSON.stringify({ cwd: vaultDir }) : undefined;

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [script, ...args], {
        windowsHide: true,
        timeout: 55000,
        env: env || process.env,
      });
    } catch (err) {
      resolve({ status: -1, stdout: '', stderr: `${err && err.message ? err.message : String(err)}\n`, spawnError: true });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (res) => { if (!settled) { settled = true; resolve(res); } };
    if (child.stdout) child.stdout.on('data', (c) => { stdout += c; });
    if (child.stderr) child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => done({
      status: -1, stdout, stderr: stderr + `${err && err.message ? err.message : String(err)}\n`, spawnError: true,
    }));
    child.on('close', (code) => done({ status: code === null || code === undefined ? 2 : code, stdout, stderr }));
    try {
      if (input !== undefined) child.stdin.end(input);
      else child.stdin.end();
    } catch { /* child already gone; close/error will settle */ }
  });
}

async function resolveLintRunner(opts) {
  const loader = opts.loadLinter || opts.lintLoader || opts.loadLintRunner;
  if (typeof loader === 'function') {
    const loaded = await loader();
    if (typeof loaded === 'function') return loaded;
    if (loaded && typeof loaded.runLint === 'function') return loaded.runLint;
    if (loaded && typeof loaded.lintPaths === 'function') return loaded.lintPaths;
    if (loaded && typeof loaded === 'object') return async () => ({ status: 0, stdout: '', stderr: '' });
  }
  for (const key of ['runLint', 'lintFn', 'lintPaths', 'lint']) {
    if (typeof opts[key] === 'function') return opts[key];
  }
  return (o) => defaultRunLint({ ...o, env: opts.env || (o && o.env) });
}

function ensureTrailingNewline(s) {
  if (!s) return s;
  return s.endsWith('\n') ? s : `${s}\n`;
}

// Core hook handler. Returns { exitCode, stdout, stderr, ... } and never
// throws. `loadLinter`/`runLint` can be injected by tests; neither is
// touched on the fast path.
async function runHook(input = {}, opts = {}) {
  // Accept either runHook({harness,event,payload|stdinText}, opts) or
  // runHook(payloadObject, {harness,event,...}).
  let harness = opts.harness || input.harness || 'claude';
  let event = opts.event || input.event || 'post-edit';
  harness = normalizeHarness(harness);
  event = normalizeEventName(event);
  const env = opts.env || input.env || process.env;
  const agyStdout = harness === 'agy' ? '{}\n' : '';
  const finish = (exitCode, stderr, extra = {}) => ({
    exitCode,
    code: exitCode,
    stdout: extra.stdout !== undefined ? extra.stdout : agyStdout,
    stderr: harness === 'opencode' ? '' : ensureTrailingNewline(stderr || ''),
    normalized: extra.normalized || null,
    lintedVaults: extra.lintedVaults || [],
  });

  try {
    let payload = input.payload !== undefined ? input.payload : (opts.payload !== undefined ? opts.payload : null);
    if (payload === null && typeof input.stdinText === 'string') {
      try { payload = input.stdinText.trim() ? JSON.parse(input.stdinText) : {}; } catch { payload = {}; }
    }
    if (payload === null && typeof opts.stdinText === 'string') {
      try { payload = opts.stdinText.trim() ? JSON.parse(opts.stdinText) : {}; } catch { payload = {}; }
    }
    if (payload === null && (input.tool_input || input.toolInput || input.toolCall || input.tool_call ||
        Array.isArray(input.filePaths) || input.cwd)) {
      payload = input;
    }
    if (payload === null || typeof payload !== 'object') payload = {};

    const normalized = normalizePayload(payload, harness, event);
    const baseCwd = opts.cwd || input.processCwd || process.cwd();
    const cwdAbs = normalized.cwd ? path.resolve(baseCwd, normalized.cwd) : path.resolve(baseCwd);

    let vaultPaths;
    if (Array.isArray(opts.vaultPaths)) vaultPaths = opts.vaultPaths;
    else if (typeof opts.loadVaultPaths === 'function') vaultPaths = await opts.loadVaultPaths({ env, homedir: opts.homedir, repoRoot: opts.repoRoot });
    else if (typeof opts.vaults === 'function') vaultPaths = await opts.vaults({ env });
    else if (Array.isArray(opts.vaults)) vaultPaths = opts.vaults;
    else vaultPaths = loadVaultPathsFast({
      env, homedir: opts.homedir !== undefined ? opts.homedir : opts.homeDir,
      repoRoot: opts.repoRoot, configFile: opts.configFile, localConfigFile: opts.localConfigFile,
    });

    // Fast-path grouping: anything unmatched never reaches the linter.
    const groups = [];
    if (event === 'stop') {
      const vaultDir = findVaultForPath(cwdAbs, vaultPaths);
      if (!vaultDir) return finish(0, '', { normalized });
      groups.push({ vaultDir, filePaths: [], sweep: true });
    } else {
      const resolved = [];
      for (const fp of normalized.filePaths) {
        if (!String(fp).toLowerCase().endsWith('.md')) continue;
        resolved.push(path.resolve(cwdAbs, fp));
      }
      if (resolved.length === 0) return finish(0, '', { normalized });
      const byVault = new Map();
      for (const abs of resolved) {
        const vaultDir = findVaultForPath(abs, vaultPaths);
        if (!vaultDir) continue;
        if (!byVault.has(vaultDir)) byVault.set(vaultDir, []);
        byVault.get(vaultDir).push(abs);
      }
      for (const [vaultDir, filePaths] of byVault) groups.push({ vaultDir, filePaths, sweep: false });
      if (groups.length === 0) return finish(0, '', { normalized });
    }

    // Inside a configured vault: only now may anything heavy load or spawn.
    const runner = await resolveLintRunner({ ...opts, env });
    const stderrParts = [];
    let lintFailed = false;
    let spawnFailed = false;
    const lintedVaults = [];
    for (const group of groups) {
      lintedVaults.push(group.vaultDir);
      let res;
      try {
        res = await runner({
          vaultDir: group.vaultDir, filePaths: group.filePaths, sweep: group.sweep,
          event, harness, env, cwd: cwdAbs,
        });
      } catch (err) {
        spawnFailed = true;
        stderrParts.push(`${err && err.message ? err.message : String(err)}\n`);
        continue;
      }
      const status = typeof res === 'number' ? res : (res && typeof res.status === 'number' ? res.status : 0);
      const childStderr = typeof res === 'object' && res && typeof res.stderr === 'string' ? res.stderr : '';
      if ((res && res.spawnError) || status < 0) {
        spawnFailed = true;
        stderrParts.push(childStderr || `failed to run obsidian-lint.cjs (status ${status})\n`);
        continue;
      }
      if (childStderr) stderrParts.push(childStderr);
      if (status !== 0) lintFailed = true;
    }

    const stderr = stderrParts.join('');
    if (spawnFailed) return finish(0, stderr, { normalized, lintedVaults });
    if (harness === 'agy') return finish(0, stderr, { normalized, lintedVaults });
    if (event === 'stop') return finish(0, stderr, { normalized, lintedVaults });
    return finish(lintFailed ? 2 : 0, stderr, { normalized, lintedVaults });
  } catch (err) {
    const msg = `${err && err.message ? err.message : String(err)}\n`;
    return finish(0, harness === 'opencode' ? '' : msg);
  }
}
const handleHook = runHook;
const handlePayload = runHook;

async function readStdinText() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(argv = process.argv.slice(2), opts = {}) {
  const { harness, event } = parseArgs(argv);
  let stdinText = opts.stdinText;
  if (typeof stdinText !== 'string') {
    try {
      stdinText = await readStdinText();
    } catch (err) {
      if (opts.writeOutput !== false) {
        if (harness === 'agy') process.stdout.write('{}\n');
        if (harness !== 'opencode') process.stderr.write(`${err && err.message ? err.message : String(err)}\n`);
      }
      return 0;
    }
  }
  const result = await runHook({ harness, event, stdinText }, opts);
  if (opts.writeOutput !== false) {
    const out = opts.stdout || process.stdout;
    const errOut = opts.stderr || process.stderr;
    if (result.stdout) out.write(result.stdout);
    if (result.stderr) errOut.write(result.stderr);
  }
  return result.exitCode;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    try {
      const { harness } = parseArgs(process.argv.slice(2));
      if (harness === 'agy') process.stdout.write('{}\n');
      if (harness !== 'opencode') process.stderr.write(`${err && err.message ? err.message : String(err)}\n`);
    } catch { /* never throw out of the hook */ }
    process.exitCode = 0;
  });
}

module.exports = {
  parseArgs,
  normalizePayload,
  normalizeHookPayload,
  normalizeHarness,
  normalizeEventName,
  loadVaultPathsFast,
  loadConfiguredVaultPaths,
  getVaultPaths,
  expandHomeFast,
  isPathInside,
  findVaultForPath,
  vaultForPath,
  defaultRunLint,
  runHook,
  handleHook,
  handlePayload,
  main,
};
