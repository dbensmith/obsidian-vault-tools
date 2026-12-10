'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  parseSecretsTemplate,
  createSecrets,
  e2eeSecretName,
  redactSecrets,
} = require('./secrets.cjs');

describe('secrets template parsing', () => {
  it('parses KEY=VALUE, ignoring comments/blank lines and stripping quotes', () => {
    const parsed = parseSecretsTemplate([
      '# Obsidian account. vault: <vault name>, item: <item name>',
      'OBSIDIAN_EMAIL=op://v/i/username',
      '',
      '  # a comment',
      'OBSIDIAN_PASSWORD="op://v/i/password"',
      "OBSIDIAN_MFA='op://v/i/otp?attribute=otp'",
      'SPACED =  some value  ',
      'export EXPORTED=plain',
      'NO_EQUALS_LINE',
    ].join('\n'));
    assert.deepEqual(parsed, {
      OBSIDIAN_EMAIL: 'op://v/i/username',
      OBSIDIAN_PASSWORD: 'op://v/i/password',
      OBSIDIAN_MFA: 'op://v/i/otp?attribute=otp',
      SPACED: 'some value',
      EXPORTED: 'plain',
    });
  });

  it('loads the template from disk and tolerates a missing template file', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-tools-secrets-'));
    try {
      const tpl = path.join(tmp, 'secrets.env.tpl');
      fs.writeFileSync(tpl, 'OBSIDIAN_PASSWORD=op://v/i/password\n', 'utf8');
      const s = createSecrets({ env: {}, templatePath: tpl, opRead: (ref) => (ref === 'op://v/i/password' ? 'resolved-pass' : null) });
      assert.equal(s.getSecret('OBSIDIAN_PASSWORD'), 'resolved-pass');

      const missing = createSecrets({ env: {}, templatePath: path.join(tmp, 'nope.env.tpl'), opRead: () => 'unused' });
      assert.equal(missing.getSecret('OBSIDIAN_PASSWORD'), null);
      assert.equal(missing.getSecretRef('OBSIDIAN_PASSWORD'), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('getSecret env override and lazy op:// resolution', () => {
  it('returns a non-op:// env value directly without calling the reader', () => {
    let calls = 0;
    const s = createSecrets({
      env: { OBSIDIAN_PASSWORD: 'plain-from-env' },
      template: { OBSIDIAN_PASSWORD: 'op://v/i/password' },
      opRead: () => { calls++; return 'resolved'; },
    });
    assert.equal(s.getSecret('OBSIDIAN_PASSWORD'), 'plain-from-env');
    assert.equal(calls, 0);
  });

  it('resolves op:// references (env first, then template) only when called, never cached', () => {
    const seen = [];
    let counter = 0;
    const s = createSecrets({
      env: { OBSIDIAN_EMAIL: 'op://v/i/username' },
      template: { OBSIDIAN_PASSWORD: 'op://v/i/password' },
      opRead: (ref) => { seen.push(ref); return `value-${++counter}`; },
    });
    assert.deepEqual(seen, [], 'creating the resolver must not resolve anything');
    assert.equal(s.getSecret('OBSIDIAN_EMAIL'), 'value-1');
    assert.equal(s.getSecret('OBSIDIAN_PASSWORD'), 'value-2');
    assert.equal(s.getSecret('OBSIDIAN_PASSWORD'), 'value-3', 'every call re-resolves (MFA codes expire)');
    assert.deepEqual(seen, ['op://v/i/username', 'op://v/i/password', 'op://v/i/password']);
  });

  it('returns null when the reader cannot resolve a reference', () => {
    const s = createSecrets({ env: {}, template: { X: 'op://v/i/x' }, opRead: () => null });
    assert.equal(s.getSecret('X'), null);
    assert.equal(s.getSecret('UNSET'), null);
  });
});

describe('e2eeSecretName and redactSecrets', () => {
  it('upper-cases the folder and replaces every non-alphanumeric character with _', () => {
    assert.equal(e2eeSecretName('Notes'), 'OBSIDIAN_E2EE_NOTES');
    assert.equal(e2eeSecretName('my-vault'), 'OBSIDIAN_E2EE_MY_VAULT');
    assert.equal(e2eeSecretName('my vault 2'), 'OBSIDIAN_E2EE_MY_VAULT_2');
  });

  it('redacts every resolved secret from text', () => {
    assert.equal(
      redactSecrets('pass is hunter2 and code 123456', ['hunter2', '123456', '', null]),
      'pass is *** and code ***'
    );
  });
});
