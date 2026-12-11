'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  lineDiff, formatLintResult, parseLintOutput, normalizeLintError, normalizeLintResult,
} = require('./lint-result.cjs');
const { collectLogs } = require('./test-helpers.cjs');

describe('lineDiff', () => {
  it('marks removed and added lines, identical text yields nothing', () => {
    assert.equal(lineDiff('a\nb\n', 'a\nb\n'), '');
    const diff = lineDiff('keep\ndrop\n', 'keep\nadd\n');
    assert.match(diff, /- drop/);
    assert.match(diff, /\+ add/);
  });
});

describe('formatLintResult', () => {
  it('prints changed lines and the summary, errors to the error log', () => {
    const logs = collectLogs();
    const errs = collectLogs();
    formatLintResult({
      considered: 3, changed: ['A.md'], errors: [{ path: 'B.md', message: 'boom' }],
      version: '1.0.0', log: logs.log, errorLog: errs.log,
    });
    assert.match(logs.text(), /changed: A\.md/);
    assert.match(logs.text(), /Obsidian Linter 1\.0\.0: 3 file\(s\) checked, 1 changed, 1 error\(s\)\./);
    assert.equal(errs.text(), 'obsidian-linter: B.md: boom');
  });

  it('uses "would change" in check mode and stays quiet except changes/errors', () => {
    const logs = collectLogs();
    formatLintResult({
      considered: 1, changed: ['A.md'], errors: [], version: '1.0.0',
      check: true, quiet: true, log: logs.log, errorLog: logs.log,
    });
    assert.equal(logs.text(), 'would change: A.md');
  });

  it('renders diffs when diff mode is on', () => {
    const logs = collectLogs();
    formatLintResult({
      considered: 1, changed: ['A.md'], errors: [], version: '1.0.0',
      diff: true, diffs: { 'A.md': { before: 'old\n', after: 'new\n' } },
      log: logs.log, errorLog: logs.log,
    });
    assert.match(logs.text(), /--- A\.md/);
  });
});

describe('parseLintOutput / normalizeLintResult', () => {
  it('scrapes changed and error lines from human output', () => {
    const parsed = parseLintOutput('changed: A.md\nobsidian-linter: B.md: bad yaml\nnoise\n');
    assert.deepEqual(parsed.changed, ['A.md']);
    assert.deepEqual(parsed.errors, [{ path: 'B.md', message: 'bad yaml' }]);
  });

  it('normalizes string, number, and object results', () => {
    assert.deepEqual(normalizeLintResult(null), { status: 0, out: '', errors: [], changed: [] });
    assert.deepEqual(normalizeLintResult(2), { status: 2, out: '', errors: [], changed: [] });
    const fromString = normalizeLintResult('changed: A.md\n');
    assert.equal(fromString.status, 0);
    assert.deepEqual(fromString.changed, ['A.md']);
    const failing = normalizeLintResult({ status: 2, stdout: 'obsidian-linter: B.md: nope\n' });
    assert.equal(failing.status, 2);
    assert.deepEqual(failing.errors, [{ path: 'B.md', message: 'nope' }]);
  });

  it('normalizeLintError makes absolute paths vault-relative', () => {
    const vault = path.resolve('vault-fixture');
    const err = normalizeLintError({ path: path.join(vault, 'A.md'), message: 'x' }, vault);
    assert.equal(err.path, 'A.md');
    assert.deepEqual(normalizeLintError('plain failure'), { path: null, message: 'plain failure' });
  });
});
