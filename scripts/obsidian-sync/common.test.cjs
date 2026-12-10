'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const common = require('./common.cjs');

describe('common.cjs obLogin secret redaction', () => {
  const refs = {
    OBSIDIAN_EMAIL: 'op://vault/item/username',
    OBSIDIAN_PASSWORD: 'op://vault/item/password',
    OBSIDIAN_MFA: 'op://vault/item/otp?attribute=otp',
  };

  const mockOpRead = (ref) => {
    if (ref === refs.OBSIDIAN_EMAIL) return 'the-account';
    if (ref === refs.OBSIDIAN_PASSWORD) return 'SuperSecretPass!99';
    if (ref === refs.OBSIDIAN_MFA) return '482913';
    return null;
  };

  const envWithRefs = { ...refs };

  it('redacts password and --mfa value when ob returns non-zero', () => {
    const res = common.obLogin({}, {
      env: envWithRefs,
      opRead: mockOpRead,
      run: () => ({
        status: 1,
        out: 'Error: login failed for --password SuperSecretPass!99 --mfa 482913 (invalid code 482913)',
      }),
    });

    assert.equal(res.ok, false);
    assert.ok(!res.detail.includes('SuperSecretPass!99'), 'password must be redacted');
    assert.ok(!res.detail.includes('482913'), 'mfa code must be redacted');
    assert.ok(res.detail.includes('***'));
  });

  it('redacts password and --mfa value when run throws', () => {
    const res = common.obLogin({}, {
      env: envWithRefs,
      opRead: mockOpRead,
      run: () => {
        throw new Error('spawn ob login --password SuperSecretPass!99 --mfa 482913 failed');
      },
    });

    assert.equal(res.ok, false);
    assert.ok(!res.detail.includes('SuperSecretPass!99'), 'password must be redacted');
    assert.ok(!res.detail.includes('482913'), 'mfa code must be redacted');
    assert.ok(res.detail.includes('***'));
  });

  it('resolves the MFA code only immediately before the ob login call', () => {
    const events = [];
    const res = common.obLogin({}, {
      env: envWithRefs,
      opRead: (ref) => {
        events.push(`read:${ref}`);
        return mockOpRead(ref);
      },
      run: (cmd, args) => {
        events.push(`run:${cmd} ${args.join(' ')}`);
        return { status: 0, out: 'signed in' };
      },
    });

    assert.equal(res.ok, true);
    const mfaReadIdx = events.findIndex((e) => e === `read:${refs.OBSIDIAN_MFA}`);
    const runIdx = events.findIndex((e) => e.startsWith('run:ob login'));
    assert.ok(mfaReadIdx !== -1, 'MFA reference must be resolved during login');
    assert.equal(runIdx, mfaReadIdx + 1, 'MFA must be resolved immediately before the login call');
    assert.ok(events.find((e) => e.startsWith('run:ob login')).includes('--mfa 482913'));
  });

  it('uses already-resolved env values instead of op:// references', () => {
    let reads = 0;
    const res = common.obLogin({}, {
      env: { OBSIDIAN_EMAIL: 'the-account', OBSIDIAN_PASSWORD: 'plain-pass', OBSIDIAN_MFA: '123456' },
      opRead: () => { reads++; return null; },
      run: (cmd, args) => {
        assert.ok(args.includes('plain-pass'));
        assert.ok(args.includes('123456'));
        return { status: 0, out: 'signed in' };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(reads, 0);
  });

  it('fails without printing secret references when credentials cannot be resolved', () => {
    const res = common.obLogin({}, {
      env: {},
      template: {},
      opRead: () => null,
      run: () => { throw new Error('ob must not be called'); },
    });
    assert.equal(res.ok, false);
    assert.match(res.detail, /OBSIDIAN_EMAIL/);
    assert.ok(!res.detail.includes('op://'));
  });
});
