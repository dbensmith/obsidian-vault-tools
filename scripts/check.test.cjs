'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { collectCjsFiles, runCheck, linterDepsDirFor } = require('./check.cjs');
const { toPosixPath } = require('./lib/config.cjs');
const { tmpDir, cleanupDir } = require('./lib/test-helpers.cjs');

function tmpTree() {
  const dir = tmpDir('vault-tools-check-');
  fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'a.cjs'), "'use strict';\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'scripts', 'lib', 'b.cjs'), "'use strict';\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'scripts', 'a.test.cjs'), "'use strict';\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'scripts', 'not-js.txt'), 'x\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'dep.cjs'), "'use strict';\n", 'utf8');
  return { dir, cleanup: () => cleanupDir(dir) };
}

describe('collectCjsFiles', () => {
  it('collects every .cjs outside node_modules/.git, sorted', () => {
    const t = tmpTree();
    try {
      const rel = collectCjsFiles(t.dir).map((f) => toPosixPath(path.relative(t.dir, f)));
      assert.deepEqual(rel, ['scripts/a.cjs', 'scripts/a.test.cjs', 'scripts/lib/b.cjs']);
    } finally { t.cleanup(); }
  });
});

describe('runCheck', () => {
  it('installs linter deps first, runs tests with OBSIDIAN_LINTER_DEPS, then pii-guard and node --check (fake runners)', () => {
    const t = tmpTree();
    try {
      const calls = [];
      const ensured = [];
      const res = runCheck({
        root: t.dir,
        log: () => {},
        env: { PATH: '/bin' },
        ensureDeps: (dir) => { ensured.push(dir); return { status: 'changed' }; },
        runNode: (args, opts) => { calls.push({ args: [...args], opts }); return { status: 0 }; },
      });
      assert.equal(res.ok, true);
      const expectedDeps = linterDepsDirFor(t.dir);
      assert.deepEqual(ensured, [expectedDeps]);
      assert.equal(res.depsDir, expectedDeps);
      assert.deepEqual(calls[0].args, ['--test']);
      assert.equal(calls[0].opts.env.OBSIDIAN_LINTER_DEPS, expectedDeps);
      assert.equal(calls[0].opts.env.PATH, '/bin', 'base env is preserved for the test stage');
      assert.ok(String(calls[1].args[0]).endsWith(path.join('scripts', 'pii-guard.cjs')));
      const checks = calls.slice(2).map((c) => c.args);
      assert.equal(checks.length, 3);
      assert.ok(checks.every((c) => c[0] === '--check'));
      assert.deepEqual(
        checks.map((c) => toPosixPath(path.relative(t.dir, c[1]))),
        ['scripts/a.cjs', 'scripts/a.test.cjs', 'scripts/lib/b.cjs'],
      );
    } finally { t.cleanup(); }
  });

  it('reports a linter-deps failure and still runs every other stage', () => {
    const t = tmpTree();
    try {
      const calls = [];
      const res = runCheck({
        root: t.dir,
        log: () => {},
        ensureDeps: () => ({ status: 'fail', out: 'npm ci boom' }),
        runNode: (args) => { calls.push([...args]); return { status: 0 }; },
      });
      assert.equal(res.ok, false);
      assert.ok(res.failures.includes('linter-deps'));
      assert.equal(calls.length, 5, 'tests + pii-guard + 3 syntax checks all ran');
    } finally { t.cleanup(); }
  });

  it('reports failures from every failing stage and still runs the rest', () => {
    const t = tmpTree();
    try {
      const calls = [];
      const res = runCheck({
        root: t.dir,
        log: () => {},
        ensureDeps: () => ({ status: 'ok' }),
        runNode: (args) => {
          calls.push([...args]);
          if (args[0] === '--test') return { status: 1 };
          if (args[0] === '--check' && String(args[1]).endsWith('b.cjs')) return { status: 1 };
          return { status: 0 };
        },
      });
      assert.equal(res.ok, false);
      assert.ok(res.failures.includes('tests'));
      assert.ok(res.failures.some((f) => f.includes('b.cjs')));
      assert.equal(calls.length, 5, 'tests + pii-guard + 3 syntax checks all ran');
    } finally { t.cleanup(); }
  });
});
