'use strict';
// Shared installer for lint.cjs's npm deps (`entities`, `moment`), extracted
// from setup-machine's linterDeps step so `mise run setup` and
// `mise run check` install them exactly the same way (npm ci from this
// folder's lockfile, stamp file recording the lock hash).
//
// Install locations, in precedence order (resolveDepsDir):
//   1. $OBSIDIAN_LINTER_DEPS (explicit override; `mise run check` sets it)
//   2. the gitignored repo-local `.cache/obsidian-linter-deps`, when a
//      previous `check` run installed it there and the stamp still matches
//      the lockfile (lets a plain `node --test` reuse the CI install)
//   3. the per-machine cache (`setup` installs there)
// Setup always targets (1) or (3) via perMachineDepsDir: it must not be
// satisfied by a repo-local test install.
const fs = require('node:fs');
const path = require('node:path');
const fsLib = require('../lib/fs.cjs');
const { machineBaseDir, trimmedEnvValue } = require('../lib/config.cjs');

const SRC_DIR = __dirname;
const STAMP_NAME = '.installed-lock-sha256';
const REPO_LOCAL_DEPS_DIR = path.join(__dirname, '..', '..', '.cache', 'obsidian-linter-deps');

function perMachineDepsDir(opts = {}) {
  const env = opts.env || process.env;
  return trimmedEnvValue(env, 'OBSIDIAN_LINTER_DEPS')
    || path.join(machineBaseDir('cache', opts), 'obsidian-linter-headless');
}

function repoLocalDepsDir(root) {
  return root ? path.join(root, '.cache', 'obsidian-linter-deps') : REPO_LOCAL_DEPS_DIR;
}

function lockHashFor(srcDir) {
  return fsLib.sha256Hex(fsLib.readText(path.join(srcDir, 'package-lock.json')));
}

// Installed means: stamp matches the current lockfile hash and both
// runtime deps lint.cjs requires are present.
function depsInstalled(depsDir, opts = {}) {
  const srcDir = opts.srcDir || SRC_DIR;
  const lockHash = lockHashFor(srcDir);
  if (lockHash === null) return false;
  if (fsLib.readText(path.join(depsDir, STAMP_NAME)) !== lockHash) return false;
  return fs.existsSync(path.join(depsDir, 'node_modules', 'moment'))
    && fs.existsSync(path.join(depsDir, 'node_modules', 'entities'));
}

function resolveDepsDir(opts = {}) {
  const env = opts.env || process.env;
  const override = trimmedEnvValue(env, 'OBSIDIAN_LINTER_DEPS');
  if (override) return override;
  const local = opts.repoLocalDepsDir || repoLocalDepsDir(opts.repoRoot);
  if (depsInstalled(local, { srcDir: opts.srcDir })) return local;
  return perMachineDepsDir(opts);
}

function defaultRun(cmd, args, runOpts) {
  // Lazy: obsidian-sync/common.run handles Windows .cmd shims (npm).
  return require('../obsidian-sync/common.cjs').run(cmd, args, runOpts);
}

// opts: { depsDir, srcDir, run(cmd,args,{cwd,timeout,env}), env }
// Returns { status: 'ok'|'changed'|'fail', depsDir, out } and never throws.
function ensureLinterDeps(opts = {}) {
  const depsDir = opts.depsDir || perMachineDepsDir(opts);
  const srcDir = opts.srcDir || SRC_DIR;
  try {
    if (depsInstalled(depsDir, { srcDir })) return { status: 'ok', depsDir, out: '' };
    const lockHash = lockHashFor(srcDir);
    if (lockHash === null) {
      return {
        status: 'fail',
        depsDir,
        out: `could not read ${path.join(srcDir, 'package-lock.json')}`,
      };
    }
    fs.mkdirSync(depsDir, { recursive: true });
    for (const f of ['package.json', 'package-lock.json']) {
      fs.copyFileSync(path.join(srcDir, f), path.join(depsDir, f));
    }
    const run = typeof opts.run === 'function' ? opts.run : defaultRun;
    const r = run('npm', ['ci', '--no-fund', '--no-audit', '--loglevel=error'], {
      cwd: depsDir,
      timeout: 300000,
      env: opts.env,
    }) || {};
    if (r.status !== 0) {
      return { status: 'fail', depsDir, out: String(r.out || '').slice(0, 300) };
    }
    fs.writeFileSync(path.join(depsDir, STAMP_NAME), lockHash);
    return { status: 'changed', depsDir, out: '' };
  } catch (err) {
    return { status: 'fail', depsDir, out: fsLib.errorText(err) };
  }
}

module.exports = {
  ensureLinterDeps,
  depsInstalled,
  resolveDepsDir,
  perMachineDepsDir,
  repoLocalDepsDir,
  STAMP_NAME,
};
