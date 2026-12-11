#!/usr/bin/env node
'use strict';
// `mise run check`: every *.test.cjs test, the PII guard over tracked
// files, and `node --check` on every .cjs file in the repo. All stages run
// even when an earlier one fails, so one invocation reports everything;
// the exit code is non-zero when any stage failed.
const path = require('node:path');
const { REPO_ROOT } = require('./lib/config.cjs');
const fsLib = require('./lib/fs.cjs');
const processLib = require('./lib/process.cjs');
const cliLib = require('./lib/cli.cjs');

const SKIP_DIRS = ['.git', 'node_modules', '.handoff'];

function usage() {
  return 'Usage: node scripts/check.cjs\n\nRuns all *.test.cjs tests, then scripts/pii-guard.cjs, then\n`node --check` on every .cjs file. Exits non-zero if any stage fails.';
}

function collectCjsFiles(root = REPO_ROOT) {
  return fsLib.walkFiles(root, { ext: 'cjs', skipDirs: SKIP_DIRS });
}

// opts: { root, runNode(args, {cwd}) => {status}, nodePath, log }
function runCheck(opts = {}) {
  const root = opts.root || REPO_ROOT;
  const nodePath = opts.nodePath || process.execPath;
  const log = opts.log || ((m) => console.log(m));
  const runNode = opts.runNode || ((args, runOpts = {}) => processLib.runSync(nodePath, args, {
    cwd: runOpts.cwd || root,
    stdio: runOpts.stdio || 'inherit',
    timeout: runOpts.timeout || 600000,
  }));
  const failures = [];

  log('== tests (node --test) ==');
  const tests = runNode(['--test'], { cwd: root });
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
    return { ok: false, failures, files };
  }
  log('check: all stages passed');
  return { ok: true, failures, files };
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
  usage,
  collectCjsFiles,
  runCheck,
  main,
};
