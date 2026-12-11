'use strict';
// Single-source guard (CORE-14): every `mise run <task>` literal in scripts,
// the bootstrap pair, the pre-commit hook and CI must name a task defined in
// mise.toml. Docs are excluded: they describe tasks rather than invoke them.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { walkFiles } = require('./lib/fs.cjs');

const repoRoot = path.join(__dirname, '..');
const miseText = fs.readFileSync(path.join(repoRoot, 'mise.toml'), 'utf8');
const defined = new Set(
  [...miseText.matchAll(/^\[tasks\.(?:"([^"]+)"|([\w:.-]+))\]$/gm)].map((m) => m[1] || m[2]),
);

const scannedFiles = [
  ...walkFiles(path.join(repoRoot, 'scripts'), { ext: 'cjs' }),
  path.join(repoRoot, 'bootstrap.sh'),
  path.join(repoRoot, 'bootstrap.ps1'),
  path.join(repoRoot, '.githooks', 'pre-commit'),
  path.join(repoRoot, '.github', 'workflows', 'ci.yml'),
];

describe('mise task names invoked in the repo', () => {
  it('are all defined in mise.toml', () => {
    const missing = [];
    for (const file of scannedFiles) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/mise run ([a-z][\w:.-]*)/g)) {
        const name = m[1].replace(/\.+$/, '');
        if (!defined.has(name)) missing.push(`${path.relative(repoRoot, file)}: mise run ${name}`);
      }
    }
    assert.deepEqual(missing, []);
  });

  it('parses the task table (sanity check on the guard itself)', () => {
    assert.ok(defined.has('check'));
    assert.ok(defined.has('setup'));
    assert.ok(defined.has('config:init'));
    assert.ok(defined.has('github:protect:check'));
  });
});
