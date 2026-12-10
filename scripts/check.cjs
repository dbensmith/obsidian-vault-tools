#!/usr/bin/env node
'use strict';
// `mise run check`: every *.test.cjs test, the PII guard over tracked
// files, and `node --check` on every .cjs file in the repo. All stages run
// even when an earlier one fails, so one invocation reports everything;
// the exit code is non-zero when any stage failed.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { REPO_ROOT } = require('./lib/config.cjs');

const SKIP_DIRS = new Set(['.git', 'node_modules', '.handoff']);

function usage() {
  return 'Usage: node scripts/check.cjs\n\nRuns all *.test.cjs tests, then scripts/pii-guard.cjs, then\n`node --check` on every .cjs file. Exits non-zero if any stage fails.';
}

function collectCjsFiles(root = REPO_ROOT, opts = {}) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.cjs')) {
        out.push(full);
      }
    }
  };
  walk(path.resolve(root));
  return out.sort();
}

// opts: { root, runNode(args, {cwd}) => {status}, nodePath, log }
function runCheck(opts = {}) {
  const root = opts.root || REPO_ROOT;
  const nodePath = opts.nodePath || process.execPath;
  const log = opts.log || ((m) => console.log(m));
  const runNode = opts.runNode || ((args, runOpts = {}) => {
    const r = spawnSync(nodePath, args, {
      cwd: runOpts.cwd || root,
      stdio: runOpts.stdio || 'inherit',
      timeout: runOpts.timeout || 600000,
      windowsHide: true,
    });
    return { status: r.error ? -1 : r.status, error: r.error || null };
  });
  const failures = [];

  log('== tests (node --test) ==');
  const tests = runNode(['--test'], { cwd: root });
  if (!tests || tests.status !== 0) failures.push('tests');

  log('== pii-guard ==');
  const pii = runNode([path.join(root, 'scripts', 'pii-guard.cjs')], { cwd: root });
  if (!pii || pii.status !== 0) failures.push('pii-guard');

  log('== node --check (every .cjs) ==');
  const files = collectCjsFiles(root, opts);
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
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(usage());
    return 0;
  }
  if (argv.length) {
    console.error(`unexpected argument: ${argv[0]}\n${usage()}`);
    return 2;
  }
  return runCheck(opts).ok ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  SKIP_DIRS,
  usage,
  collectCjsFiles,
  runCheck,
  main,
};
