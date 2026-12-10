'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { parseSecretsTemplate } = require('../lib/secrets.cjs');
const common = require('./common.cjs');

describe('common.cjs obLogin secret redaction', () => {
  const refs = {
    OBSIDIAN_EMAIL: 'op://<vault>/<item>/username',
    OBSIDIAN_PASSWORD: 'op://<vault>/<item>/password',
    OBSIDIAN_MFA: 'op://<vault>/<item>/otp?attribute=otp',
  };

  const values = {
    OBSIDIAN_EMAIL: 'the-account',
    OBSIDIAN_PASSWORD: 'SuperSecretPass!99',
    OBSIDIAN_MFA: '482913',
  };

  const envWithRefs = { ...refs };

  // Fake `op run` batch runner: resolves the references in the temp env
  // file from a table and answers with the helper's JSON shape.
  function fakeRunBatch(calls, overrides = {}) {
    return (tmpFile, names) => {
      if (calls) calls.push({ tmpFile, names: [...names] });
      const parsed = parseSecretsTemplate(fs.readFileSync(tmpFile, 'utf8'));
      const out = {};
      for (const name of names) {
        const refValue = parsed[name];
        const byName = Object.keys(values).find((k) => refs[k] === refValue);
        out[name] = overrides[name] !== undefined ? overrides[name] : (byName ? values[byName] : null);
      }
      return { status: 0, out: JSON.stringify(out) };
    };
  }

  it('redacts password and --mfa value when ob returns non-zero', () => {
    const res = common.obLogin({}, {
      env: envWithRefs,
      runBatch: fakeRunBatch(),
      run: () => ({
        status: 1,
        out: 'Error: login failed for --password SuperSecretPass!99 --mfa 482913 (bad credentials)',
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
      runBatch: fakeRunBatch(),
      run: () => {
        throw new Error('spawn ob login --password SuperSecretPass!99 --mfa 482913 failed');
      },
    });

    assert.equal(res.ok, false);
    assert.ok(!res.detail.includes('SuperSecretPass!99'), 'password must be redacted');
    assert.ok(!res.detail.includes('482913'), 'mfa code must be redacted');
    assert.ok(res.detail.includes('***'));
  });

  it('resolves all three secrets in one batch immediately before the ob login call', () => {
    const events = [];
    const res = common.obLogin({}, {
      env: envWithRefs,
      runBatch: (tmpFile, names) => {
        events.push(`batch:${names.join(',')}`);
        return fakeRunBatch()(tmpFile, names);
      },
      run: (cmd, args) => {
        events.push(`run:${cmd} ${args.join(' ')}`);
        return { status: 0, out: 'signed in' };
      },
    });

    assert.equal(res.ok, true);
    assert.deepEqual(events, [
      'batch:OBSIDIAN_EMAIL,OBSIDIAN_PASSWORD,OBSIDIAN_MFA',
      `run:ob login --email the-account --password SuperSecretPass!99 --mfa 482913`,
    ], 'exactly one batch, immediately before the single login call');
  });

  it('retries once with a fresh batch when login fails with an MFA error', () => {
    const batches = [];
    const loginArgs = [];
    let mfaCounter = 0;
    const res = common.obLogin({}, {
      env: envWithRefs,
      runBatch: (tmpFile, names) => {
        batches.push([...names]);
        mfaCounter++;
        return fakeRunBatch(null, { OBSIDIAN_MFA: `code-${mfaCounter}` })(tmpFile, names);
      },
      run: (cmd, args) => {
        loginArgs.push([...args]);
        if (loginArgs.length === 1) {
          return { status: 1, out: 'Error: invalid MFA code code-1' };
        }
        return { status: 0, out: 'signed in' };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(batches.length, 2, 'a fresh batch must be resolved for the retry');
    assert.equal(loginArgs.length, 2);
    assert.ok(loginArgs[0].includes('code-1'));
    assert.ok(loginArgs[1].includes('code-2'), 'retry must use the freshly resolved code, not a cached one');
  });

  it('does not retry when login fails for a non-MFA reason', () => {
    let batches = 0;
    let runs = 0;
    const res = common.obLogin({}, {
      env: envWithRefs,
      runBatch: (tmpFile, names) => { batches++; return fakeRunBatch()(tmpFile, names); },
      run: () => { runs++; return { status: 1, out: 'Error: bad credentials' }; },
    });
    assert.equal(res.ok, false);
    assert.equal(batches, 1);
    assert.equal(runs, 1);
  });

  it('uses already-resolved env values instead of op:// references (no op process)', () => {
    let batches = 0;
    const res = common.obLogin({}, {
      env: { OBSIDIAN_EMAIL: 'the-account', OBSIDIAN_PASSWORD: 'plain-pass', OBSIDIAN_MFA: '123456' },
      runBatch: () => { batches++; return { status: 0, out: '{}' }; },
      run: (cmd, args) => {
        assert.ok(args.includes('plain-pass'));
        assert.ok(args.includes('123456'));
        return { status: 0, out: 'signed in' };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(batches, 0);
  });

  it('fails without printing secret references when credentials cannot be resolved', () => {
    const res = common.obLogin({}, {
      env: {},
      template: {},
      runBatch: () => { throw new Error('no batch expected'); },
      run: () => { throw new Error('ob must not be called'); },
    });
    assert.equal(res.ok, false);
    assert.match(res.detail, /OBSIDIAN_EMAIL/);
    assert.ok(!res.detail.includes('op://'));
  });
});
