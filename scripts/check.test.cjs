'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectCjsFiles, runCheck } = require('./check.cjs');

function tmpTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-tools-check-'));
  fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'a.cjs'), "'use strict';\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'scripts', 'lib', 'b.cjs'), "'use strict';\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'scripts', 'a.test.cjs'), "'use strict';\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'scripts', 'not-js.txt'), 'x\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'dep.cjs'), "'use strict';\n", 'utf8');
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('collectCjsFiles', () => {
  it('collects every .cjs outside node_modules/.git, sorted', () => {
    const t = tmpTree();
    try {
      const rel = collectCjsFiles(t.dir).map((f) => path.relative(t.dir, f).split(path.sep).join('/'));
      assert.deepEqual(rel, ['scripts/a.cjs', 'scripts/a.test.cjs', 'scripts/lib/b.cjs']);
    } finally { t.cleanup(); }
  });
});

describe('runCheck', () => {
  it('runs tests, pii-guard, then node --check on every file (fake runner)', () => {
    const t = tmpTree();
    try {
      const calls = [];
      const res = runCheck({
        root: t.dir,
        log: () => {},
        runNode: (args) => { calls.push([...args]); return { status: 0 }; },
      });
      assert.equal(res.ok, true);
      assert.deepEqual(calls[0], ['--test']);
      assert.ok(String(calls[1][0]).endsWith(path.join('scripts', 'pii-guard.cjs')));
      const checks = calls.slice(2);
      assert.equal(checks.length, 3);
      assert.ok(checks.every((c) => c[0] === '--check'));
      assert.deepEqual(
        checks.map((c) => path.relative(t.dir, c[1]).split(path.sep).join('/')),
        ['scripts/a.cjs', 'scripts/a.test.cjs', 'scripts/lib/b.cjs'],
      );
    } finally { t.cleanup(); }
  });

  it('reports failures from every failing stage and still runs the rest', () => {
    const t = tmpTree();
    try {
      const calls = [];
      const res = runCheck({
        root: t.dir,
        log: () => {},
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
