'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflowPath = path.join(__dirname, '..', '.github', 'workflows', 'ci.yml');
const text = fs.readFileSync(workflowPath, 'utf8');

describe('.github/workflows/ci.yml naming and pinning contract', () => {
  it('has check and gitleaks jobs with the exact names a ruleset requires', () => {
    assert.match(text, /^  check:\n    name: check$/m);
    assert.match(text, /^  gitleaks:\n    name: gitleaks$/m);
    assert.match(text, /runs-on: ubuntu-latest/);
  });

  it('runs on push to main and renovate/** and on pull_request', () => {
    assert.match(text, /push:\n    branches:\n      - main\n      - "renovate\/\*\*"/);
    assert.match(text, /^  pull_request:$/m);
  });

  it('grants contents: read only', () => {
    assert.match(text, /^permissions:\n  contents: read$/m);
  });

  it('pins every action to a full commit SHA with a version comment', () => {
    const uses = [...text.matchAll(/uses:\s*(\S+)\s+#\s*(v\d+\.\d+\.\d+)/g)];
    assert.ok(uses.length >= 3, `expected checkout/mise/gitleaks pins, saw ${uses.length}`);
    for (const [, ref] of uses) {
      assert.match(ref, /@[0-9a-f]{40}$/, `action must be SHA-pinned: ${ref}`);
    }
    assert.ok(text.includes('jdx/mise-action@'));
    assert.ok(text.includes('gitleaks/gitleaks-action@'));
  });

  it('runs mise run check and scans the full history with gitleaks', () => {
    assert.match(text, /mise run check/);
    assert.match(text, /fetch-depth: 0/);
  });
});
