#!/usr/bin/env node
'use strict';
// Single entrypoint for agent hooks (Claude Code, Antigravity CLI `agy`, OpenCode).
//
// Usage:
//   node agent-hook.cjs --harness <claude|agy|opencode> --event <post-edit|stop>
//
// Reads a JSON payload on stdin, normalises it to { filePaths, cwd }, and:
//   - post-edit: lints the given notes inside their configured vault, then
//                checks them against the vault's framework config when it
//                has one (scripts/framework.config.json; see
//                scripts/framework/). A vault without the file skips this
//                step after one existsSync.
//   - stop:      lints the vault's changed notes (delegates to the existing
//                `--hook --sweep` logic in obsidian-lint.cjs)
//   - both:      regenerates the vault's folder indexes from frontmatter
//                (scripts/framework/index-generate.cjs) so the generated
//                lists are never hand-maintained. Silent on success and
//                never blocks: index errors go to stderr only.
//
// Fast path FIRST: the vault list is loaded from config with node builtins
// only (no linter, nothing spawned). Outside a configured vault — or for a
// non-Markdown post-edit path — this exits 0 at once, so the hook costs
// almost nothing for ordinary coding work.
//
// Output contract:
//   - claude:   a note the Linter cannot lint, or framework errors when the
//               vault's config sets enforce "block", prints the reason to
//               stderr and exits 2 on post-edit (the agent sees it); 0
//               otherwise. Framework findings in "report" mode go to stderr
//               with exit 0. Stop never blocks (always 0).
//   - agy:      always prints {} to stdout and exits 0; failures go to stderr.
//   - opencode: same exit codes as claude. Stderr is kept only with exit 2
//               (a content violation); the generated plugin appends it to
//               the tool result so the model sees it. All other output is
//               dropped, so hook and infrastructure errors stay silent.
// A broken hook must never break an agent turn: unexpected errors, and an
// invalid framework config, are printed to stderr and exit 0.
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
const { isMarkdownPath } = require('../lib/vault-files.cjs');
const { normalizePayload, parseHookPayloadText } = hookPayloadLib;
const { findVaultForPath } = configLib;

function parseArgs(argv = process.argv.slice(2)) {
  const parsed = cliLib.parseArgs(argv, { values: ['harness', 'event'] });
  return {
    harness: harnessLib.normalizeHarnessOrClaude(parsed.values.harness),
    event: harnessLib.normalizeEventName(parsed.values.event),
  };
}

// ---------------------------------------------------------------------------
// Default lint runner: delegate to obsidian-lint.cjs (never duplicate it).
// Post-edit lints explicit files with --vault; stop reuses --hook --sweep.
// child_process is required lazily, only after the fast path has passed.
// ---------------------------------------------------------------------------
function defaultRunLint({ vaultDir, filePaths = [], sweep = false, env, harness } = {}) {
  const { spawn } = require('node:child_process');
  const script = configLib.OBSIDIAN_LINT_SCRIPT;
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

// Injection contract: opts.runLint is the one runner option — a function
// receiving { vaultDir, filePaths, sweep, event, harness, env, cwd }.
// Anything else falls through to the real linter subprocess.
function resolveLintRunner(opts) {
  if (typeof opts.runLint === 'function') return opts.runLint;
  return (o) => defaultRunLint({ ...o, env: opts.env || (o && o.env) });
}

// ---------------------------------------------------------------------------
// Default framework runner: in-process (pure Node, nothing spawned), loaded
// lazily. Returns null when the vault has no framework config, else
// { enforce, errors, text }. An invalid config throws; runHook reports it
// and never blocks on it.
// ---------------------------------------------------------------------------
function defaultRunFramework({ vaultDir, filePaths = [] } = {}) {
  const frameworkConfig = require('../framework/config.cjs');
  const config = frameworkConfig.loadFrameworkConfig(vaultDir);
  if (!config) return null;
  const check = require('../framework/check.cjs');
  const result = check.checkFiles(vaultDir, filePaths, config);
  const { errors } = check.summarize(result);
  return { enforce: config.enforce, errors, text: result.findings.length ? check.formatResult(result) : '' };
}

// Default index runner: in-process, loaded lazily like the framework
// runner. Regenerates every configured folder index in the vault from
// frontmatter. Returns null when the vault has no framework config. An
// invalid config or malformed index markers throw; runHook reports it
// in stderr and never blocks on it.
function defaultRunIndex({ vaultDir } = {}) {
  const indexGenerate = require('../framework/index-generate.cjs');
  const result = indexGenerate.generateVault(vaultDir);
  if (!result.configured) return null;
  const all = result.root ? [...result.folders, result.root] : result.folders;
  return { changed: all.filter((f) => f.changed).map((f) => f.indexRel) };
}

function ensureTrailingNewline(s) {
  if (!s) return s;
  return s.endsWith('\n') ? s : `${s}\n`;
}

// Core hook handler. Returns { exitCode, stdout, stderr, ... } and never
// throws. Canonical call shape (one runner option, one payload option):
//   runHook({ harness, event, payload },
//           { vaultPaths, runLint, env, homedir, repoRoot,
//             configFile, localConfigFile, cwd })
// `payload` is the parsed stdin JSON object (main() parses stdin text via
// lib/hook-payload parseHookPayloadText). `runLint`, `runFramework` and
// `runIndex` (each receives { vaultDir, filePaths, harness, event }) can
// be injected by tests; none is touched on the fast path.
// `stampUpdatedFiles(vaultDir, filePaths)` (the delegated-timestamp
// stamp) can likewise be injected; the default forwards opts.env and
// opts.homedir so the per-machine ledger follows the injected
// environment instead of the real one.
async function runHook(input = {}, opts = {}) {
  const harness = harnessLib.normalizeHarnessOrClaude(input.harness);
  const event = harnessLib.normalizeEventName(input.event);
  const env = opts.env || process.env;
  const agyStdout = harness === 'agy' ? '{}\n' : '';
  const finish = (exitCode, stderr, extra = {}) => ({
    exitCode,
    stdout: extra.stdout !== undefined ? extra.stdout : agyStdout,
    stderr: harness === 'opencode' && exitCode !== 2 ? '' : ensureTrailingNewline(stderr || ''),
    normalized: extra.normalized || null,
    lintedVaults: extra.lintedVaults || [],
  });

  try {
    const payload = input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
      ? input.payload
      : {};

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
        if (!isMarkdownPath(fp)) continue;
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
    const stampRunner = typeof opts.stampUpdatedFiles === 'function'
      ? opts.stampUpdatedFiles
      : (stampVaultDir, stampFilePaths) => require('../obsidian-linter/stamp-updated.cjs')
        .stampUpdatedFiles(stampVaultDir, stampFilePaths, { env, homedir: opts.homedir });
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
      // Delegated-timestamp mode: after a successful lint, stamp
      // `updated` on files whose comparable content actually changed
      // since the ledger's last stamped hash (stamp-updated.cjs).
      // Post-edit groups only — stop/sweep runs also cover in-app
      // editor edits the timestamp plugin owns. Never blocks.
      if (!group.sweep && status === 0) {
        try {
          stampRunner(group.vaultDir, group.filePaths);
        } catch (err) {
          stderrParts.push(`stamp: ${cliLib.errorText(err)}\n`);
        }
      }
    }

    // Framework pass (post-edit only), after lint so it sees the linted
    // notes. Config or engine errors are reported and never block.
    let frameworkBlocked = false;
    if (event !== 'stop') {
      const runFramework = typeof opts.runFramework === 'function' ? opts.runFramework : defaultRunFramework;
      for (const group of groups) {
        let fw;
        try {
          fw = await runFramework({ vaultDir: group.vaultDir, filePaths: group.filePaths, harness, event });
        } catch (err) {
          stderrParts.push(`framework: ${cliLib.errorText(err)}\n`);
          continue;
        }
        if (!fw) continue;
        if (fw.text) stderrParts.push(ensureTrailingNewline(fw.text));
        if (fw.enforce === 'block' && fw.errors > 0) frameworkBlocked = true;
      }
    }

    // Index pass (post-edit and stop), after lint and framework so it
    // reads the final frontmatter. Regenerated indexes are picked up by
    // Sync like any other note. Errors are reported and never block;
    // success is silent because no agent action is needed. index.md
    // files are in the Linter's filesToIgnore, so the regenerated lists
    // need no second lint pass.
    const runIndex = typeof opts.runIndex === 'function' ? opts.runIndex : defaultRunIndex;
    for (const group of groups) {
      try {
        await runIndex({ vaultDir: group.vaultDir, filePaths: group.filePaths, harness, event });
      } catch (err) {
        stderrParts.push(`index: ${cliLib.errorText(err)}\n`);
      }
    }

    const stderr = stderrParts.join('');
    const blocked = (lintFailed && !spawnFailed) || frameworkBlocked;
    if (harness === 'agy') return finish(0, stderr, { normalized, lintedVaults });
    if (event === 'stop') return finish(0, stderr, { normalized, lintedVaults });
    return finish(blocked ? 2 : 0, stderr, { normalized, lintedVaults });
  } catch (err) {
    const msg = `${cliLib.errorText(err)}\n`;
    return finish(0, harness === 'opencode' ? '' : msg);
  }
}

async function main(argv = process.argv.slice(2), opts = {}) {
  let harness;
  let event;
  try {
    ({ harness, event } = parseArgs(argv));
  } catch (err) {
    // A broken hook must never break an agent turn: report and exit 0.
    // (No installed harness passes extra args, so strict parsing via
    // cliLib.parseArgs does not reject any real invocation.)
    if (opts.writeOutput !== false) process.stderr.write(`${cliLib.errorText(err)}\n`);
    return 0;
  }
  let stdinText;
  try {
    stdinText = await cliLib.readStdin(process.stdin);
  } catch (err) {
    if (opts.writeOutput !== false) {
      if (harness === 'agy') process.stdout.write('{}\n');
      if (harness !== 'opencode') process.stderr.write(`${cliLib.errorText(err)}\n`);
    }
    return 0;
  }
  const payload = parseHookPayloadText(stdinText);
  const result = await runHook({ harness, event, payload }, opts);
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
  runHook,
};
