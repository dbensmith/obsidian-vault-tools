'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { fakeRunBatch: makeFakeRunBatch } = require('../lib/test-helpers.cjs');
const configLib = require('../lib/config.cjs');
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

  // Fake `op run` batch runner from lib/test-helpers: byRef is the
  // reference->value table (here built by inverting refs/values), and
  // per-name overrides win over it.
  const byRef = Object.fromEntries(Object.entries(values).map(([name, value]) => [refs[name], value]));
  const fakeRunBatch = (overrides = {}) => makeFakeRunBatch({ byRef, overrides });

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
        return fakeRunBatch({ OBSIDIAN_MFA: `code-${mfaCounter}` })(tmpFile, names);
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

  it('resolves login secrets from a getSecret-only deps fake (adaptSecrets loops it into a batch)', () => {
    const res = common.obLogin({}, {
      getSecret: (name) => values[name] || null,
      run: (cmd, args) => {
        assert.equal(cmd, 'ob');
        assert.ok(args.includes(values.OBSIDIAN_PASSWORD));
        assert.ok(args.includes(values.OBSIDIAN_MFA));
        return { status: 0, out: 'signed in' };
      },
    });
    assert.equal(res.ok, true);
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

describe('common.cjs BASE (per-machine state dir)', () => {
  it('is machineBaseDir(state) joined with the one WATCHDOG_STATE_DIR constant', () => {
    assert.equal(configLib.WATCHDOG_STATE_DIR, 'obsidian-sync-watchdog');
    assert.equal(common.BASE, path.join(configLib.machineBaseDir('state'), configLib.WATCHDOG_STATE_DIR));
    assert.equal(path.basename(common.BASE), 'obsidian-sync-watchdog');
  });
});
