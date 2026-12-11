'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  ensureLinterDeps, depsInstalled, resolveDepsDir, perMachineDepsDir, repoLocalDepsDir,
} = require('./install-deps.cjs');
const { tmpDir, cleanupDir } = require('../lib/test-helpers.cjs');

// A fake source tree (package files) plus a fake `npm ci` that creates the
// two runtime deps lint.cjs loads, so no real npm/process runs in tests.
function fakeSrc() {
  const dir = tmpDir('linter-deps-src-');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fake"}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
  return dir;
}

function fakeNpmCi(calls) {
  return (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    assert.equal(opts.cwd.endsWith(path.join('.cache', 'obsidian-linter-deps')) || opts.cwd.endsWith('deps-target'), true);
    fs.mkdirSync(path.join(opts.cwd, 'node_modules', 'moment'), { recursive: true });
    fs.mkdirSync(path.join(opts.cwd, 'node_modules', 'entities'), { recursive: true });
    return { status: 0, out: '' };
  };
}

describe('install-deps ensureLinterDeps', () => {
  it('installs with npm ci when missing, then reports ok without reinstalling', () => {
    const src = fakeSrc();
    const root = tmpDir('linter-deps-root-');
    const depsDir = repoLocalDepsDir(root);
    try {
      const calls = [];
      const run = fakeNpmCi(calls);
      const first = ensureLinterDeps({ depsDir, srcDir: src, run });
      assert.equal(first.status, 'changed');
      assert.deepEqual(calls, [['npm', 'ci', '--no-fund', '--no-audit', '--loglevel=error']]);
      assert.equal(fs.existsSync(path.join(depsDir, 'package-lock.json')), true);
      assert.equal(depsInstalled(depsDir, { srcDir: src }), true);

      const second = ensureLinterDeps({ depsDir, srcDir: src, run });
      assert.equal(second.status, 'ok');
      assert.equal(calls.length, 1, 'matching stamp must not rerun npm ci');
    } finally { cleanupDir(src); cleanupDir(root); }
  });

  it('reinstalls when the stamp is stale, and fails cleanly when npm ci fails', () => {
    const src = fakeSrc();
    const root = tmpDir('linter-deps-root-');
    const depsDir = repoLocalDepsDir(root);
    try {
      fs.mkdirSync(depsDir, { recursive: true });
      fs.writeFileSync(path.join(depsDir, '.installed-lock-sha256'), 'stale', 'utf8');
      const calls = [];
      const res = ensureLinterDeps({ depsDir, srcDir: src, run: fakeNpmCi(calls) });
      assert.equal(res.status, 'changed');
      assert.equal(calls.length, 1);

      const failed = ensureLinterDeps({
        depsDir: path.join(root, 'deps-target'),
        srcDir: src,
        run: () => ({ status: 1, out: 'npm boom' }),
      });
      assert.equal(failed.status, 'fail');
      assert.match(failed.out, /npm boom/);
    } finally { cleanupDir(src); cleanupDir(root); }
  });

  it('fails without calling npm when the lockfile is unreadable', () => {
    const src = tmpDir('linter-deps-nolock-');
    const root = tmpDir('linter-deps-root-');
    try {
      let called = false;
      const res = ensureLinterDeps({
        depsDir: repoLocalDepsDir(root),
        srcDir: src,
        run: () => { called = true; return { status: 0, out: '' }; },
      });
      assert.equal(res.status, 'fail');
      assert.match(res.out, /could not read/);
      assert.equal(called, false);
    } finally { cleanupDir(src); cleanupDir(root); }
  });
});

describe('install-deps resolveDepsDir', () => {
  it('env override wins, then an installed repo-local .cache, then per-machine', () => {
    const src = fakeSrc();
    const root = tmpDir('linter-deps-root-');
    const home = path.join(root, 'home');
    try {
      const base = { env: {}, homedir: home, platform: process.platform, repoRoot: root, srcDir: src };
      assert.equal(resolveDepsDir({ ...base, env: { OBSIDIAN_LINTER_DEPS: '/env/deps' } }), '/env/deps');
      assert.equal(resolveDepsDir(base), perMachineDepsDir(base));

      // Install into the repo-local location: resolution follows it even
      // with an empty env, as long as the stamp matches the lockfile.
      ensureLinterDeps({ depsDir: repoLocalDepsDir(root), srcDir: src, run: fakeNpmCi([]) });
      assert.equal(resolveDepsDir(base), repoLocalDepsDir(root));
      // The env override still outranks the repo-local install.
      assert.equal(resolveDepsDir({ ...base, env: { OBSIDIAN_LINTER_DEPS: '/env/deps' } }), '/env/deps');
    } finally { cleanupDir(src); cleanupDir(root); }
  });
});
