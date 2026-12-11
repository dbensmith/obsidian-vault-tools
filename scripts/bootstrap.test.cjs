'use strict';
// Parity guard for the two pre-mise bootstrap scripts (CORE-15). They cannot
// share code (they run before Node/mise exist), so this pins the parts that
// must stay identical in intent: role validation, mise steps, the 1Password
// install link, setup passthrough, and the completion marker.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const scripts = {
  sh: fs.readFileSync(path.join(repoRoot, 'bootstrap.sh'), 'utf8'),
  ps1: fs.readFileSync(path.join(repoRoot, 'bootstrap.ps1'), 'utf8'),
};
// The code without its header comments (they mention the same commands).
const bodies = {
  sh: scripts.sh.replace(/^#.*$/gm, ''),
  ps1: scripts.ps1.replace(/<#[\s\S]*?#>/, '').replace(/^\s*#.*$/gm, ''),
};

const OP_INSTALL_URL = 'https://developer.1password.com/docs/cli/get-started/';

function assertInOrder(text, markers, label) {
  let last = -1;
  for (const marker of markers) {
    const idx = text.indexOf(marker);
    assert.ok(idx !== -1, `${label}: missing ${JSON.stringify(marker)}`);
    assert.ok(idx > last, `${label}: ${JSON.stringify(marker)} must come after the previous marker`);
    last = idx;
  }
}

describe('bootstrap.sh / bootstrap.ps1 parity', () => {
  for (const label of Object.keys(scripts)) {
    it(`${label}: validates the role before touching mise`, () => {
      const trust = bodies[label].indexOf('mise trust');
      assert.ok(trust !== -1);
      const before = bodies[label].slice(0, trust);
      assert.ok(before.includes('desktop') && before.includes('headless'), 'both role values');
      assert.match(before, /exit 2/, 'usage errors exit 2 in both scripts');
    });

    it(`${label}: runs trust, install, the op check, then setup`, () => {
      assertInOrder(bodies[label], [
        'mise trust',
        'mise install',
        OP_INSTALL_URL,
        'mise run setup -- --role',
        'bootstrap complete',
      ], label);
    });

    it(`${label}: prints the op install link and stops with exit 1`, () => {
      const at = bodies[label].indexOf(OP_INSTALL_URL);
      const after = bodies[label].slice(at);
      assert.match(after, /exit 1/, 'missing op stops before setup');
    });
  }

  it('uses the official mise installer URL for each platform (they legitimately differ)', () => {
    assert.ok(scripts.sh.includes('https://mise.run'));
    assert.ok(!scripts.sh.includes('https://mise.run/powershell'));
    assert.ok(scripts.ps1.includes('https://mise.run/powershell'));
  });

  it('names the 1Password CLI install page identically in both scripts', () => {
    const urls = Object.fromEntries(Object.entries(scripts)
      .map(([label, text]) => [label, (text.match(/https:\/\/developer\.1password\.com\/docs\/cli\/get-started\//g) || [])]));
    assert.equal(urls.sh.length, 1);
    assert.equal(urls.ps1.length, 1);
    assert.equal(urls.sh[0], urls.ps1[0]);
  });
});
