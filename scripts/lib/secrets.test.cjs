'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  parseSecretsTemplate,
  createSecrets,
  e2eeSecretName,
  redactSecrets,
  ACCOUNT_SECRET_NAMES,
  E2EE_SECRET_PREFIX,
  opFailureHint,
} = require('./secrets.cjs');
const { collect: collectBatch } = require('./secrets-batch-helper.cjs');
const { tmpDir, cleanupDir, fakeRunBatch, collectLogs, opRef, makeVault } = require('./test-helpers.cjs');

// Fake 1Password references use angle-bracket placeholder segments only.
// (Reference-shaped literals are built by concatenation where a test needs a
// non-placeholder shape, so the PII guard's own fixtures stay out of the
// tracked tree.)
const REFS = {
  OBSIDIAN_EMAIL: opRef('<vault>', '<item>', 'username'),
  OBSIDIAN_PASSWORD: opRef('<vault>', '<item>', 'password'),
  OBSIDIAN_MFA: opRef('<vault>', '<item>', 'otp?attribute=otp'),
};
const VALUES = {
  OBSIDIAN_EMAIL: 'the-account',
  OBSIDIAN_PASSWORD: 'resolved-pass',
  OBSIDIAN_MFA: '482913',
};

describe('secrets template parsing', () => {
  it('parses KEY=VALUE, ignoring comments/blank lines and stripping quotes', () => {
    const parsed = parseSecretsTemplate([
      '# Obsidian account. vault: <vault name>, item: <item name>',
      `OBSIDIAN_EMAIL=${REFS.OBSIDIAN_EMAIL}`,
      '',
      '  # a comment',
      `OBSIDIAN_PASSWORD="${REFS.OBSIDIAN_PASSWORD}"`,
      `OBSIDIAN_MFA='${REFS.OBSIDIAN_MFA}'`,
      'SPACED =  some value  ',
      'export EXPORTED=plain',
      'NO_EQUALS_LINE',
    ].join('\n'));
    assert.deepEqual(parsed, {
      OBSIDIAN_EMAIL: REFS.OBSIDIAN_EMAIL,
      OBSIDIAN_PASSWORD: REFS.OBSIDIAN_PASSWORD,
      OBSIDIAN_MFA: REFS.OBSIDIAN_MFA,
      SPACED: 'some value',
      EXPORTED: 'plain',
    });
  });

  it('loads the template from disk and tolerates a missing template file', () => {
    const tmp = tmpDir('vault-tools-secrets-');
    try {
      const tpl = path.join(tmp, 'secrets.env.tpl');
      fs.writeFileSync(tpl, `OBSIDIAN_PASSWORD=${REFS.OBSIDIAN_PASSWORD}\n`, 'utf8');
      const table = { [REFS.OBSIDIAN_PASSWORD]: 'resolved-pass' };
      const s = createSecrets({ env: {}, templatePath: tpl, runBatch: fakeRunBatch({ byRef: table }) });
      assert.equal(s.getSecret('OBSIDIAN_PASSWORD'), 'resolved-pass');

      const missing = createSecrets({ env: {}, templatePath: path.join(tmp, 'nope.env.tpl'), runBatch: fakeRunBatch({ byRef: table }) });
      assert.equal(missing.getSecret('OBSIDIAN_PASSWORD'), null);
      assert.equal(missing.getSecretRef('OBSIDIAN_PASSWORD'), null);
    } finally {
      cleanupDir(tmp);
    }
  });
});

describe('getSecret env override and lazy batched resolution', () => {
  it('returns a non-op:// env value directly without calling the runner', () => {
    let calls = 0;
    const s = createSecrets({
      env: { OBSIDIAN_PASSWORD: 'plain-from-env' },
      template: { OBSIDIAN_PASSWORD: REFS.OBSIDIAN_PASSWORD },
      runBatch: () => { calls++; return { status: 0, out: '{}' }; },
    });
    assert.equal(s.getSecret('OBSIDIAN_PASSWORD'), 'plain-from-env');
    assert.deepEqual(s.resolveBatch(['OBSIDIAN_PASSWORD']), { OBSIDIAN_PASSWORD: 'plain-from-env' });
    assert.equal(calls, 0);
  });

  it('resolves op:// references (env first, then template) only when called, never cached', () => {
    const calls = [];
    let passwordCalls = 0;
    const s = createSecrets({
      env: { OBSIDIAN_EMAIL: REFS.OBSIDIAN_EMAIL },
      template: { OBSIDIAN_PASSWORD: REFS.OBSIDIAN_PASSWORD },
      runBatch: (tmpFile, names) => {
        calls.push([...names]);
        const out = {};
        for (const n of names) {
          out[n] = n === 'OBSIDIAN_PASSWORD' ? `value-${++passwordCalls + 1}` : 'value-1';
        }
        return { status: 0, out: JSON.stringify(out) };
      },
    });
    assert.deepEqual(calls, [], 'creating the resolver must not resolve anything');
    assert.equal(s.getSecret('OBSIDIAN_EMAIL'), 'value-1');
    assert.equal(s.getSecret('OBSIDIAN_PASSWORD'), 'value-2');
    assert.equal(s.getSecret('OBSIDIAN_PASSWORD'), 'value-3', 'every call re-resolves (MFA codes expire)');
    assert.deepEqual(calls, [['OBSIDIAN_EMAIL'], ['OBSIDIAN_PASSWORD'], ['OBSIDIAN_PASSWORD']]);
  });

  it('returns null when the batch cannot resolve a reference', () => {
    const s = createSecrets({ env: {}, template: { X: REFS.OBSIDIAN_PASSWORD }, runBatch: () => ({ status: 1, out: 'locked' }) });
    assert.equal(s.getSecret('X'), null);
    assert.equal(s.getSecret('UNSET'), null);
  });
});

describe('resolveBatch', () => {
  it('makes exactly one runner call for a batch and excludes env-provided values', () => {
    const calls = [];
    const table = {
      [REFS.OBSIDIAN_PASSWORD]: VALUES.OBSIDIAN_PASSWORD,
      [REFS.OBSIDIAN_MFA]: VALUES.OBSIDIAN_MFA,
    };
    const s = createSecrets({
      env: { OBSIDIAN_EMAIL: VALUES.OBSIDIAN_EMAIL },
      template: { OBSIDIAN_PASSWORD: REFS.OBSIDIAN_PASSWORD, OBSIDIAN_MFA: REFS.OBSIDIAN_MFA },
      runBatch: fakeRunBatch({ byRef: table, calls }),
    });
    const out = s.resolveBatch(['OBSIDIAN_EMAIL', 'OBSIDIAN_PASSWORD', 'OBSIDIAN_MFA', 'OBSIDIAN_UNSET']);
    assert.deepEqual(out, {
      OBSIDIAN_EMAIL: VALUES.OBSIDIAN_EMAIL,
      OBSIDIAN_PASSWORD: VALUES.OBSIDIAN_PASSWORD,
      OBSIDIAN_MFA: VALUES.OBSIDIAN_MFA,
      OBSIDIAN_UNSET: null,
    });
    assert.equal(calls.length, 1, 'one batch, one runner process');
    assert.deepEqual(calls[0].names, ['OBSIDIAN_PASSWORD', 'OBSIDIAN_MFA']);
    // The temp env file holds references only, never resolved values.
    assert.ok(calls[0].content.includes(REFS.OBSIDIAN_PASSWORD));
    assert.ok(!calls[0].content.includes(VALUES.OBSIDIAN_PASSWORD));
    assert.ok(!calls[0].content.includes(VALUES.OBSIDIAN_MFA));
    assert.equal(fs.existsSync(calls[0].tmpFile), false, 'temp file must be deleted after success');
  });

  it('spawns no process at all when every value is already provided', () => {
    let calls = 0;
    const s = createSecrets({
      env: { A: 'plain-a', B: opRef('<v>', '<i>', 'password') },
      template: {},
      runBatch: () => { calls++; return { status: 0, out: '{}' }; },
    });
    assert.deepEqual(s.resolveBatch(['A', 'UNSET']), { A: 'plain-a', UNSET: null });
    assert.equal(calls, 0);
  });

  it('deletes the temp env file when the runner fails, and redacts references from the error', () => {
    let seenTmp = null;
    const realRef = opRef('somevault', 'someitem', 'password');
    const s = createSecrets({
      env: {},
      template: { OBSIDIAN_PASSWORD: realRef },
      runBatch: (tmpFile) => {
        seenTmp = tmpFile;
        assert.equal(fs.existsSync(tmpFile), true, 'temp file exists during the run');
        return { status: 1, out: `op: could not read ${realRef} (locked)` };
      },
    });
    assert.throws(() => s.resolveBatch(['OBSIDIAN_PASSWORD']), (err) => {
      assert.ok(!err.message.includes(realRef), `error must not contain the reference: ${err.message}`);
      assert.ok(!String(err.message).includes(seenTmp), 'error must not contain the temp path');
      return true;
    });
    assert.equal(fs.existsSync(seenTmp), false, 'temp file must be removed on error');
  });

  it('deletes the temp env file when the runner throws', () => {
    let seenTmp = null;
    const s = createSecrets({
      env: {},
      template: { OBSIDIAN_PASSWORD: REFS.OBSIDIAN_PASSWORD },
      runBatch: (tmpFile) => { seenTmp = tmpFile; throw new Error(`boom at ${tmpFile}`); },
    });
    assert.throws(() => s.resolveBatch(['OBSIDIAN_PASSWORD']), /boom/);
    assert.equal(fs.existsSync(seenTmp), false);
  });

  it('runs the real command shape through the low-level opRun runner', () => {
    const seen = [];
    const table = { [REFS.OBSIDIAN_PASSWORD]: 'resolved-pass' };
    const s = createSecrets({
      env: {},
      template: { OBSIDIAN_PASSWORD: REFS.OBSIDIAN_PASSWORD },
      opRun: (cmd, args) => {
        seen.push([cmd, ...args]);
        const envFileIdx = args.indexOf('--env-file');
        const parsed = parseSecretsTemplate(fs.readFileSync(args[envFileIdx + 1], 'utf8'));
        const out = {};
        for (const name of Object.keys(parsed)) out[name] = table[parsed[name]] || null;
        return { status: 0, stdout: JSON.stringify(out) };
      },
    });
    assert.equal(s.getSecret('OBSIDIAN_PASSWORD'), 'resolved-pass');
    assert.equal(seen.length, 1);
    const [cmd, ...args] = seen[0];
    assert.equal(cmd, 'op');
    assert.deepEqual(args.slice(0, 4), ['run', '--no-masking', '--env-file', args[3]]);
    assert.equal(args[4], '--');
    assert.equal(args[5], process.execPath);
    assert.ok(args[6].endsWith('secrets-batch-helper.cjs'));
    assert.deepEqual(args.slice(7), ['OBSIDIAN_PASSWORD']);
  });

  it('rejects invalid secret names instead of passing them to the helper', () => {
    const s = createSecrets({ env: {}, template: {}, runBatch: () => ({ status: 0, out: '{}' }) });
    assert.throws(() => s.resolveBatch(['NOT A NAME']), /invalid secret name/);
  });

  it('never logs resolved values', () => {
    const logs = collectLogs();
    const origLog = console.log;
    const origError = console.error;
    console.log = logs.log;
    console.error = logs.error;
    try {
      const table = { [REFS.OBSIDIAN_PASSWORD]: VALUES.OBSIDIAN_PASSWORD };
      const s = createSecrets({ env: {}, template: { OBSIDIAN_PASSWORD: REFS.OBSIDIAN_PASSWORD }, runBatch: fakeRunBatch({ byRef: table }) });
      assert.equal(s.getSecret('OBSIDIAN_PASSWORD'), VALUES.OBSIDIAN_PASSWORD);
      assert.deepEqual(s.resolveBatch(['OBSIDIAN_PASSWORD']), { OBSIDIAN_PASSWORD: VALUES.OBSIDIAN_PASSWORD });
    } finally {
      console.log = origLog;
      console.error = origError;
    }
    assert.ok(!logs.text().includes(VALUES.OBSIDIAN_PASSWORD));
  });
});

describe('secrets-batch-helper collect', () => {
  it('returns env values by name and null for unset/empty', () => {
    assert.deepEqual(
      collectBatch(['A', 'B', 'C'], { A: '1', B: '' }),
      { A: '1', B: null, C: null },
    );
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

describe('wave-1 secrets additions (CORE-2/3/14)', () => {
  const secretsLib = require('./secrets.cjs');

  it('exports the single NAME_RE and the superset isOpAuthError pattern', () => {
    assert.equal(secretsLib.NAME_RE.test('OBSIDIAN_EMAIL'), true);
    assert.equal(secretsLib.NAME_RE.test('NOT A NAME'), false);
    assert.equal(secretsLib.isOpAuthError('op: not signed in'), true);
    assert.equal(secretsLib.isOpAuthError('account is locked'), true);
    assert.equal(secretsLib.isOpAuthError('Unauthorized'), true);
    assert.equal(secretsLib.isOpAuthError('some other failure'), false);
    assert.equal(secretsLib.isOpAuthError('not signed in'), true, 'sign ?in alone would miss this');
  });

  it('single-sources account secret names and the E2EE prefix', () => {
    assert.deepEqual(secretsLib.ACCOUNT_SECRET_NAMES, ['OBSIDIAN_EMAIL', 'OBSIDIAN_PASSWORD', 'OBSIDIAN_MFA']);
    assert.equal(secretsLib.E2EE_SECRET_PREFIX, 'OBSIDIAN_E2EE_');
    assert.equal(e2eeSecretName('Notes'), `${secretsLib.E2EE_SECRET_PREFIX}NOTES`);
  });

  it('redactOpRefs replaces references with the requested replacement', () => {
    const text = `failed reading ${REFS.OBSIDIAN_PASSWORD} today`;
    assert.equal(secretsLib.redactOpRefs(text), 'failed reading op://*** today');
    assert.equal(secretsLib.redactOpRefs(text, '***'), 'failed reading *** today');
    assert.equal(
      secretsLib.sanitizeErrorText(`failed ${REFS.OBSIDIAN_PASSWORD}`, [], null),
      'failed op://***',
    );
  });

  it('runOpCommand delegates to an injected opRun and normalizes', () => {
    const seen = [];
    const r = secretsLib.runOpCommand(['item', 'list'], {
      opRun: (cmd, args) => { seen.push([cmd, ...args]); return { status: 0, stdout: '[{"id":1}]\n' }; },
    });
    assert.deepEqual(seen, [['op', 'item', 'list']]);
    assert.equal(r.status, 0);
    assert.equal(r.out, '[{"id":1}]');
  });

  it('runOpCommand uses the injected spawnSync when no opRun is given', () => {
    const seen = [];
    const r = secretsLib.runOpCommand(['--version'], {
      spawnSync: (cmd, args) => { seen.push([cmd, ...args]); return { status: 0, stdout: 'op 9.9.9', stderr: '' }; },
    });
    assert.deepEqual(seen, [['op', '--version']]);
    assert.equal(r.stdout, 'op 9.9.9');
  });

  it('adaptSecrets synthesizes resolveBatch from a getSecret-only object', () => {
    const adapted = secretsLib.adaptSecrets({
      getSecret: (name) => (name === 'A' ? 'value-a' : ''),
    });
    assert.deepEqual(adapted.resolveBatch(['A', 'B']), { A: 'value-a', B: null });
    assert.equal(adapted.getSecretRef('A'), null, 'missing getSecretRef is a null stub');
    assert.equal(adapted.hasSecret('A'), true);
    assert.equal(adapted.hasSecret('B'), false);
  });

  it('adaptSecrets synthesizes getSecret from a resolveBatch-only object', () => {
    const adapted = secretsLib.adaptSecrets({
      resolveBatch: (names) => Object.fromEntries(names.map((n) => [n, n === 'A' ? 'value-a' : null])),
    });
    assert.equal(adapted.getSecret('A'), 'value-a');
    assert.equal(adapted.getSecret('B'), null);
    assert.equal(typeof adapted.getSecretRef, 'function');
  });

  it('adaptSecrets passes a full createSecrets result through and unwraps {secrets}', () => {
    const inner = createSecrets({ env: { A: 'plain-a' }, template: {} });
    const adapted = secretsLib.adaptSecrets({ secrets: inner });
    assert.equal(adapted.getSecret('A'), 'plain-a');
    assert.equal(adapted.getSecretRef('MISSING'), null);
  });

  it('adaptSecrets delegates construction opts to createSecrets', () => {
    const adapted = secretsLib.adaptSecrets({
      env: { A: 'plain-a' },
      template: { B: 'plain-b' },
    });
    assert.deepEqual(adapted.resolveBatch(['A', 'B', 'C']), { A: 'plain-a', B: 'plain-b', C: null });
    assert.equal(adapted.hasSecret('A'), true, 'createSecrets results carry hasSecret too');
    assert.equal(adapted.hasSecret('C'), false);
  });

  it('opFailureHint is the one install/sign-in hint', () => {
    const enoent = Object.assign(new Error('spawn op ENOENT'), { code: 'ENOENT' });
    assert.match(opFailureHint({ status: -1, error: enoent }), /was not found on PATH.*developer\.1password\.com/);
    assert.match(opFailureHint({ status: 1, out: 'not signed in' }), /not signed in.*OP_SERVICE_ACCOUNT_TOKEN/);
    assert.match(opFailureHint({ status: 1, out: 'account is locked' }), /locked/);
    assert.equal(opFailureHint({ status: 1, out: 'some other failure' }), '');
    assert.equal(opFailureHint({ status: 0 }), '');
  });
});

describe('shipped example config', () => {
  it('config/secrets.env.tpl.example names only lib-owned secret names', () => {
    const examplePath = path.join(__dirname, '..', '..', 'config', 'secrets.env.tpl.example');
    const parsed = parseSecretsTemplate(fs.readFileSync(examplePath, 'utf8'));
    const tmp = tmpDir('vault-tools-example-');
    try {
      assert.deepEqual(
        Object.keys(parsed),
        [...ACCOUNT_SECRET_NAMES, e2eeSecretName(makeVault(tmp).folder)],
      );
    } finally { cleanupDir(tmp); }
    for (const name of Object.keys(parsed)) {
      assert.ok(ACCOUNT_SECRET_NAMES.includes(name) || name.startsWith(E2EE_SECRET_PREFIX), name);
    }
    for (const value of Object.values(parsed)) {
      assert.match(value, /^op:\/\/<vault-id>\/<item-id>\//, 'only placeholder references ship');
    }
  });
});
