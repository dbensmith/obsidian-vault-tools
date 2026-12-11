#!/usr/bin/env node
'use strict';
// `mise run check`: install the headless-linter npm deps into the
// gitignored repo-local `.cache/obsidian-linter-deps` (npm ci from the
// lockfile, only when missing/stale; the shared installer setup uses),
// then every *.test.cjs test with OBSIDIAN_LINTER_DEPS pointing there,
// the PII guard over tracked files, and `node --check` on every .cjs
// file in the repo. All stages run even when an earlier one fails, so one
// invocation reports everything; the exit code is non-zero when any stage
// failed. The repo-local install keeps CI (clean home) independent of any
// per-machine `mise run setup`.
const path = require('node:path');
const { REPO_ROOT } = require('./lib/config.cjs');
const fsLib = require('./lib/fs.cjs');
const processLib = require('./lib/process.cjs');
const cliLib = require('./lib/cli.cjs');

const SKIP_DIRS = ['.git', 'node_modules', '.handoff', '.cache'];

function usage() {
  return 'Usage: node scripts/check.cjs\n\nInstalls the headless-linter deps into .cache/obsidian-linter-deps\nwhen missing/stale, runs all *.test.cjs tests (OBSIDIAN_LINTER_DEPS\npointing there), then scripts/pii-guard.cjs, then `node --check` on\nevery .cjs file. Exits non-zero if any stage fails.';
}

function linterDepsDirFor(root = REPO_ROOT) {
  return path.join(root, '.cache', 'obsidian-linter-deps');
}

function collectCjsFiles(root = REPO_ROOT) {
  return fsLib.walkFiles(root, { ext: 'cjs', skipDirs: SKIP_DIRS });
}

// opts: { root, runNode(args, {cwd, env}) => {status}, nodePath, log,
//         depsDir, ensureDeps(depsDir) => {status}, runNpm, env }
function runCheck(opts = {}) {
  const root = opts.root || REPO_ROOT;
  const nodePath = opts.nodePath || process.execPath;
  const log = opts.log || ((m) => console.log(m));
  const runNode = opts.runNode || ((args, runOpts = {}) => processLib.runSync(nodePath, args, {
    cwd: runOpts.cwd || root,
    stdio: runOpts.stdio || 'inherit',
    timeout: runOpts.timeout || 600000,
    env: runOpts.env,
  }));
  const failures = [];

  const depsDir = opts.depsDir || linterDepsDirFor(root);
  log('== linter deps (npm ci if needed) ==');
  let depsRes;
  try {
    const ensureDeps = opts.ensureDeps || ((dir) => {
      const { ensureLinterDeps } = require('./obsidian-linter/install-deps.cjs');
      return ensureLinterDeps({
        depsDir: dir,
        srcDir: path.join(root, 'scripts', 'obsidian-linter'),
        run: opts.runNpm,
      });
    });
    depsRes = ensureDeps(depsDir);
  } catch (err) {
    depsRes = { status: 'fail', out: cliLib.errorText(err) };
  }
  if (!depsRes || depsRes.status === 'fail') {
    failures.push('linter-deps');
    log(`linter deps FAILED in ${depsDir}: ${(depsRes && depsRes.out) || 'install failed'}`);
  } else {
    log(`linter deps ${depsRes.status} in ${depsDir}`);
  }
  const testEnv = { ...(opts.env || process.env), OBSIDIAN_LINTER_DEPS: depsDir };

  log('== tests (node --test) ==');
  const tests = runNode(['--test'], { cwd: root, env: testEnv });
  if (!tests || tests.status !== 0) failures.push('tests');

  log('== pii-guard ==');
  const pii = runNode([path.join(root, 'scripts', 'pii-guard.cjs')], { cwd: root });
  if (!pii || pii.status !== 0) failures.push('pii-guard');

  log('== node --check (every .cjs) ==');
  const files = collectCjsFiles(root);
  for (const file of files) {
    const r = runNode(['--check', file], { cwd: root, stdio: 'inherit' });
    if (!r || r.status !== 0) {
      failures.push(`node --check ${path.relative(root, file)}`);
      log(`FAILED node --check ${path.relative(root, file)}`);
    }
  }
  log(`node --check: ${files.length} file(s)`);

  if (failures.length) {
    log(`check FAILED: ${failures.join(', ')}`);
    return { ok: false, failures, files, depsDir, depsRes };
  }
  log('check: all stages passed');
  return { ok: true, failures, files, depsDir, depsRes };
}

function main(argv = process.argv.slice(2), opts = {}) {
  return cliLib.runMain((args, ctx) => {
    const parsed = cliLib.parseArgs(args);
    if (parsed.flags.help) {
      ctx.log(usage());
      return 0;
    }
    if (parsed.rest.length) {
      throw new cliLib.UsageError(`unexpected argument: ${parsed.rest[0]}`);
    }
    return runCheck(opts).ok ? 0 : 1;
  }, { argv, usage, errorExit: 1 });
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  collectCjsFiles,
  runCheck,
  linterDepsDirFor,
};
