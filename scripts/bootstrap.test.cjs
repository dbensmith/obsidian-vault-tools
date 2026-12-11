'use strict';
// Parity guard for the two pre-mise bootstrap scripts (CORE-15). They cannot
// share code (they run before Node/mise exist), so this pins the parts that
// must stay identical in intent: role validation, mise steps, the 1Password
// install link, setup passthrough, and the completion marker.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { OP_INSTALL_URL, resolveMachineRole } = require('./lib/config.cjs');
const { MACHINE_ROLES } = require('./test-guards.cjs');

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
      assert.match(before, /exit 2/, 'usage errors exit 2 in both scripts');
    });

    it(`${label}: accepts exactly lib's machine roles`, () => {
      const trust = bodies[label].indexOf('mise trust');
      const before = bodies[label].slice(0, trust);
      const roles = [...new Set(before.match(/\b(?:desktop|headless)\b/g) || [])].sort();
      assert.deepEqual(roles, [...MACHINE_ROLES].sort());
      // And lib accepts every role the bootstrap scripts offer.
      for (const role of MACHINE_ROLES) {
        assert.equal(
          resolveMachineRole({ role: 'auto' }, { role, platform: 'linux', env: {} }),
          role,
        );
      }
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

  it('names the 1Password CLI install page identically in both scripts, from lib', () => {
    for (const [label, text] of Object.entries(scripts)) {
      const urls = text.match(/https:\/\/developer\.1password\.com\/docs\/cli\/get-started\//g) || [];
      assert.equal(urls.length, 1, `${label} must name the install page once`);
      assert.equal(urls[0], OP_INSTALL_URL, `${label} must use lib/config OP_INSTALL_URL`);
    }
  });
});
