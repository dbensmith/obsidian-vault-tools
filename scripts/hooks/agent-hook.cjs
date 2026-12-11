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
// Fast path FIRST: the vault list is loaded from config with node builtins
// only (no linter, nothing spawned). Outside a configured vault — or for a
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
//
// Payload normalisation lives in scripts/lib/hook-payload.cjs, harness and
// event names in scripts/lib/harnesses.cjs, hook vault paths in
// scripts/lib/config.cjs (loadHookVaultPaths), and stdin/error text in
// scripts/lib/cli.cjs. This file is only the entrypoint + fast-path routing.
const path = require('node:path');

const configLib = require('../lib/config.cjs');
const harnessLib = require('../lib/harnesses.cjs');
const hookPayloadLib = require('../lib/hook-payload.cjs');
const cliLib = require('../lib/cli.cjs');
const { normalizePayload } = hookPayloadLib;
const { findVaultForPath } = configLib;

// Missing harness defaults to claude BEFORE the throwing lib normaliser
// runs (lib/harnesses.cjs contract); an unknown name then throws.
function canonicalHarness(harness) {
  if (harness === null || harness === undefined || String(harness).trim() === '') return 'claude';
  return harnessLib.normalizeHarness(harness);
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
  return { harness: canonicalHarness(harness), event: harnessLib.normalizeEventName(event) };
}

// ---------------------------------------------------------------------------
// Default lint runner: delegate to obsidian-lint.cjs (never duplicate it).
// Post-edit lints explicit files with --vault; stop reuses --hook --sweep.
// child_process is required lazily, only after the fast path has passed.
// ---------------------------------------------------------------------------
function defaultRunLint({ vaultDir, filePaths = [], sweep = false, env, harness } = {}) {
  const { spawn } = require('node:child_process');
  const script = path.join(__dirname, '..', 'obsidian-linter', 'obsidian-lint.cjs');
  const args = sweep
    ? ['--hook', '--sweep', '--vault', vaultDir]
    : ['--vault', vaultDir, '--quiet', ...filePaths];
  const input = sweep ? JSON.stringify({ cwd: vaultDir }) : undefined;
  const entry = harness ? harnessLib.HARNESSES[harness] : null;
  const timeout = entry && entry.hookTimeoutSec ? entry.hookTimeoutSec * 1000 - 5000 : 55000;

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [script, ...args], {
        windowsHide: true,
        timeout,
        env: env || process.env,
      });
    } catch (err) {
      resolve({ status: -1, stdout: '', stderr: `${cliLib.errorText(err)}\n`, spawnError: true });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (res) => { if (!settled) { settled = true; resolve(res); } };
    if (child.stdout) child.stdout.on('data', (c) => { stdout += c; });
    if (child.stderr) child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => done({
      status: -1, stdout, stderr: stderr + `${cliLib.errorText(err)}\n`, spawnError: true,
    }));
    child.on('close', (code) => done({ status: code === null || code === undefined ? 2 : code, stdout, stderr }));
    try {
      if (input !== undefined) child.stdin.end(input);
      else child.stdin.end();
    } catch { /* child already gone; close/error will settle */ }
  });
}

// Injection contract (hooks-10, shrunk to the shapes actually used):
// opts.runLint is the runner function, or opts.loadLinter is an async
// loader returning the runner function. A loader returning anything else
// falls through to the real linter instead of silently reporting success.
async function resolveLintRunner(opts) {
  if (typeof opts.runLint === 'function') return opts.runLint;
  if (typeof opts.loadLinter === 'function') {
    const loaded = await opts.loadLinter();
    if (typeof loaded === 'function') return loaded;
  }
  return (o) => defaultRunLint({ ...o, env: opts.env || (o && o.env) });
}

function ensureTrailingNewline(s) {
  if (!s) return s;
  return s.endsWith('\n') ? s : `${s}\n`;
}

// Core hook handler. Returns { exitCode, stdout, stderr, ... } and never
// throws. Canonical call shape:
//   runHook({ harness, event, payload | stdinText },
//           { vaultPaths, loadLinter | runLint, env, homedir, repoRoot,
//             configFile, localConfigFile, cwd })
// `loadLinter`/`runLint` can be injected by tests; neither is touched on
// the fast path.
async function runHook(input = {}, opts = {}) {
  const harness = canonicalHarness(input.harness);
  const event = harnessLib.normalizeEventName(input.event);
  const env = opts.env || process.env;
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
    let payload = input.payload !== undefined ? input.payload : null;
    if (payload === null && typeof input.stdinText === 'string') {
      try { payload = input.stdinText.trim() ? JSON.parse(input.stdinText) : {}; } catch { payload = {}; }
    }
    if (payload === null || payload === undefined) payload = {};

    const normalized = normalizePayload(payload, harness, event);
    const baseCwd = opts.cwd || process.cwd();
    const cwdAbs = normalized.cwd ? path.resolve(baseCwd, normalized.cwd) : path.resolve(baseCwd);

    const vaultPaths = Array.isArray(opts.vaultPaths)
      ? opts.vaultPaths
      : configLib.loadHookVaultPaths({
        env,
        homedir: opts.homedir,
        repoRoot: opts.repoRoot,
        configFile: opts.configFile,
        localConfigFile: opts.localConfigFile,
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
        stderrParts.push(`${cliLib.errorText(err)}\n`);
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
    const msg = `${cliLib.errorText(err)}\n`;
    return finish(0, harness === 'opencode' ? '' : msg);
  }
}

async function main(argv = process.argv.slice(2), opts = {}) {
  const { harness, event } = parseArgs(argv);
  let stdinText = opts.stdinText;
  if (typeof stdinText !== 'string') {
    try {
      stdinText = await cliLib.readStdin(process.stdin);
    } catch (err) {
      if (opts.writeOutput !== false) {
        if (harness === 'agy') process.stdout.write('{}\n');
        if (harness !== 'opencode') process.stderr.write(`${cliLib.errorText(err)}\n`);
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
      if (harness !== 'opencode') process.stderr.write(`${cliLib.errorText(err)}\n`);
    } catch { /* never throw out of the hook */ }
    process.exitCode = 0;
  });
}

module.exports = {
  parseArgs,
  normalizePayload,
  runHook,
  main,
};
