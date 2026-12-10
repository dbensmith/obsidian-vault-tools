'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkNames, runConfigCheck, runChecker } = require('./config-check.cjs');

const ref = (vaultId, itemId, field) => `${'op'}://${vaultId}/${itemId}/${field}`;

function tmpSetup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-tools-config-check-'));
  const secretsPath = path.join(dir, 'secrets.env.tpl');
  const syncConfigPath = path.join(dir, 'sync.config.local.json');
  fs.writeFileSync(secretsPath, [
    `OBSIDIAN_EMAIL=${ref('<vault>', '<item>', 'username')}`,
    `OBSIDIAN_PASSWORD=${ref('<vault>', '<item>', 'password')}`,
    `OBSIDIAN_MFA=${ref('<vault>', '<item>', 'one-time password?attribute=otp')}`,
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(syncConfigPath, JSON.stringify({ vaults: [{ folder: 'Notes', remoteVault: 'Notes' }] }), 'utf8');
  return { dir, secretsPath, syncConfigPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// Fake `op run`: injects resolved values and runs the real checker this
// file ships, exactly as `op run` would — without ever calling `op`.
function fakeOpRun(values, calls) {
  return (cmd, args) => {
    if (calls) calls.push([cmd, ...args]);
    const checkerIdx = args.indexOf('--checker');
    const checkerPath = args[checkerIdx - 1];
    const names = args.slice(checkerIdx + 1);
    const env = { ...process.env };
    for (const n of names) {
      if (values[n] !== undefined) env[n] = values[n];
      else delete env[n];
    }
    const r = spawnSync(process.execPath, [checkerPath, '--checker', ...names], { encoding: 'utf8', env });
    return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
  };
}

describe('config-check checker logic', () => {
  it('reports names only, ok/MISSING per variable', () => {
    const results = checkNames(['A', 'B', 'C'], { A: 'secret-a', B: '' });
    assert.deepEqual(results.map((r) => r.line), ['A: ok', 'B: MISSING', 'C: MISSING']);
    assert.ok(!results.map((r) => r.line).join('\n').includes('secret-a'), 'values must never be printed');
  });

  it('the shipped checker CLI exits 1 when a variable is missing and prints no values', () => {
    const r = spawnSync(process.execPath, [
      path.join(__dirname, 'config-check.cjs'), '--checker', 'OBSIDIAN_EMAIL', 'OBSIDIAN_MFA',
    ], {
      encoding: 'utf8',
      env: { ...process.env, OBSIDIAN_EMAIL: 'someone@example.com', OBSIDIAN_MFA: '' },
    });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /OBSIDIAN_EMAIL: ok/);
    assert.match(r.stdout, /OBSIDIAN_MFA: MISSING/);
    assert.ok(!r.stdout.includes('someone@example.com'));
  });

  it('runChecker returns 0 when every variable is present', () => {
    assert.equal(runChecker(['A'], { A: 'x' }, { log: () => {} }), 0);
  });
});

describe('runConfigCheck', () => {
  it('verifies both files and resolves every reference with one op run', () => {
    const t = tmpSetup();
    try {
      const calls = [];
      const lines = [];
      const code = runConfigCheck({
        secretsPath: t.secretsPath,
        syncConfigPath: t.syncConfigPath,
        log: (m) => lines.push(String(m)),
        errorLog: (m) => lines.push(`ERR ${m}`),
        opRun: fakeOpRun({
          OBSIDIAN_EMAIL: 'the-account',
          OBSIDIAN_PASSWORD: 'the-password',
          OBSIDIAN_MFA: '123456',
        }, calls),
      });
      assert.equal(code, 0, lines.join('\n'));
      assert.equal(calls.length, 1, 'exactly one op process');
      assert.deepEqual(calls[0].slice(0, 3), ['op', 'run', '--env-file']);
      assert.equal(calls[0][3], t.secretsPath);
      assert.equal(calls[0][4], '--');
      assert.equal(calls[0][5], process.execPath);
      assert.ok(String(calls[0][6]).endsWith('config-check.cjs'));
      assert.ok(calls[0].includes('--checker'));
      const text = lines.join('\n');
      assert.match(text, /OBSIDIAN_EMAIL: ok/);
      assert.match(text, /OBSIDIAN_MFA: ok/);
      assert.ok(!text.includes('the-password') && !text.includes('123456'), 'values must never be printed');
    } finally { t.cleanup(); }
  });

  it('fails when a reference does not resolve (OTP presence counts, value must be non-empty)', () => {
    const t = tmpSetup();
    try {
      const code = runConfigCheck({
        secretsPath: t.secretsPath,
        syncConfigPath: t.syncConfigPath,
        log: () => {},
        errorLog: () => {},
        opRun: fakeOpRun({ OBSIDIAN_EMAIL: 'the-account', OBSIDIAN_PASSWORD: 'the-password' }),
      });
      assert.equal(code, 1);
    } finally { t.cleanup(); }
  });

  it('fails on missing files before any op process runs', () => {
    const t = tmpSetup();
    try {
      let opCalls = 0;
      const countingOp = () => { opCalls++; return { status: 0, out: '' }; };
      fs.rmSync(t.secretsPath);
      assert.throws(
        () => runConfigCheck({ secretsPath: t.secretsPath, syncConfigPath: t.syncConfigPath, opRun: countingOp, log: () => {} }),
        /missing .*secrets\.env\.tpl.*config:init/,
      );
      assert.equal(opCalls, 0);
    } finally { t.cleanup(); }
  });

  it('fails on an unparseable sync config before any op process runs', () => {
    const t = tmpSetup();
    try {
      let opCalls = 0;
      fs.writeFileSync(t.syncConfigPath, '{nope', 'utf8');
      assert.throws(
        () => runConfigCheck({
          secretsPath: t.secretsPath,
          syncConfigPath: t.syncConfigPath,
          opRun: () => { opCalls++; return { status: 0, out: '' }; },
          log: () => {},
        }),
        /cannot parse .*sync\.config\.local\.json/,
      );
      assert.equal(opCalls, 0);
    } finally { t.cleanup(); }
  });
});
