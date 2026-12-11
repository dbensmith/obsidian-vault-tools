'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { existsOf, normalizeRunResult, runSync, which, resolveNode, sleep, pollUntil, pollUntilAsync, firstLine } = require('./process.cjs');
const { tmpDir, cleanupDir } = require('./test-helpers.cjs');

describe('normalizeRunResult', () => {
  it('normalizes a spawnSync-shaped result and merges out', () => {
    const r = normalizeRunResult({ status: 0, stdout: 'out\n', stderr: 'err\n' });
    assert.deepEqual(r, { status: 0, stdout: 'out', stderr: 'err', out: 'out\nerr', error: null });
  });

  it('treats a null/undefined exit status as failure, never success', () => {
    assert.equal(normalizeRunResult({ status: null, stdout: 'x' }).status, -1);
    assert.equal(normalizeRunResult({}).status, -1);
    assert.equal(normalizeRunResult(null).status, -1);
    assert.equal(normalizeRunResult(undefined).status, -1);
  });

  it('prefers a non-empty explicit out, but falls back to stdout when out is empty', () => {
    assert.equal(normalizeRunResult({ status: 0, out: '', stdout: '{}' }).out, '{}');
    assert.equal(normalizeRunResult({ status: 0, out: 'kept', stdout: '{}' }).out, 'kept');
  });

  it('reads the exit code from status only and forces -1 when error is present', () => {
    // status is the only exit-code field (fakes must return it, as real
    // spawnSync does); exitCode/code-only shapes fail closed.
    assert.equal(normalizeRunResult({ exitCode: 3 }).status, -1);
    assert.equal(normalizeRunResult({ code: 2 }).status, -1);
    assert.equal(normalizeRunResult({ status: 3 }).status, 3);
    const err = new Error('spawn failed');
    const r = normalizeRunResult({ status: 0, error: err });
    assert.equal(r.status, -1);
    assert.equal(r.error, err);
  });

  it('accepts number/string fakes and preserves Buffer stdout untrimmed', () => {
    assert.equal(normalizeRunResult(7).status, 7);
    assert.equal(normalizeRunResult('hello').out, 'hello');
    const buf = Buffer.from('  blob  ');
    const r = normalizeRunResult({ status: 0, stdout: buf }, { trim: false });
    assert.equal(r.stdout, buf);
    assert.equal(r.out, '  blob  ');
  });

  it('honors { trim: false } for string fields', () => {
    const r = normalizeRunResult({ status: 0, stdout: '  a  ', stderr: ' b ' }, { trim: false });
    assert.equal(r.stdout, '  a  ');
    assert.equal(r.out, '  a   b ');
  });
});

describe('existsOf (the one existsSync option resolver)', () => {
  it('returns the injected existsSync, else a real fs.existsSync wrapper', () => {
    const fake = (p) => p === '/fake/thing';
    assert.equal(existsOf({ existsSync: fake }), fake);
    const real = existsOf({});
    assert.equal(typeof real, 'function');
    assert.equal(real(__filename), true);
    assert.equal(real('/definitely/not/here-obsidian-vault-tools'), false);
    assert.equal(existsOf({ existsSync: 'not-a-function' })(__filename), true, 'a non-function option falls back to fs');
  });
});

describe('runSync', () => {
  it('delegates to the injected spawnSync and normalizes never-throw', () => {
    const seen = [];
    const fake = (cmd, args, o) => { seen.push([cmd, args, o]); return { status: 0, stdout: 'hi\n', stderr: '' }; };
    const r = runSync('tool', ['a'], { spawnSync: fake, timeout: 99 });
    assert.equal(r.status, 0);
    assert.equal(r.out, 'hi');
    assert.equal(seen[0][0], 'tool');
    assert.deepEqual(seen[0][1], ['a']);
    assert.equal(seen[0][2].timeout, 99);
    assert.equal(seen[0][2].encoding, 'utf8');
  });

  it('returns status -1 with the error preserved when the runner throws', () => {
    const boom = new Error('no such tool');
    const r = runSync('nope', [], { spawnSync: () => { throw boom; } });
    assert.equal(r.status, -1);
    assert.equal(r.error, boom);
  });

  it('omits encoding for buffer mode', () => {
    let seenOpts = null;
    const fake = (cmd, args, o) => { seenOpts = o; return { status: 0, stdout: Buffer.from('x') }; };
    const r = runSync('tool', [], { spawnSync: fake, encoding: 'buffer' });
    assert.equal(seenOpts.encoding, undefined);
    assert.ok(Buffer.isBuffer(r.stdout));
  });
});

describe('which', () => {
  it('walks PATH on POSIX and returns the first existing candidate', () => {
    const existing = new Set(['/bin/tool', '/usr/bin/tool']);
    const got = which('tool', {
      platform: 'linux', env: { PATH: '/bin:/usr/bin' }, existsSync: (p) => existing.has(p), misePath: null,
    });
    assert.equal(got, '/bin/tool');
  });

  it('tries the bare name before PATHEXT extensions on Windows', () => {
    const got = which('tool', {
      platform: 'win32',
      env: { PATH: 'C:\\bin', PATHEXT: '.EXE;.CMD' },
      existsSync: (p) => p === 'C:\\bin\\tool',
      misePath: null,
    });
    assert.equal(got, 'C:\\bin\\tool');
  });

  it('honors PATHEXT order on Windows', () => {
    const got = which('tool', {
      platform: 'win32',
      env: { PATH: 'C:\\bin', PATHEXT: '.CMD;.EXE' },
      existsSync: (p) => p === 'C:\\bin\\tool.EXE',
      misePath: null,
    });
    assert.equal(got, 'C:\\bin\\tool.EXE');
  });

  it('falls back to ~/.local/bin/mise.exe for mise itself when PATH has none', () => {
    // Injected win32 platform + fake existsSync: the candidate is built
    // with path.win32 regardless of the host filesystem, so this runs the
    // same on POSIX hosts (a real mise.exe file under a POSIX tmpdir
    // could never match the win32-joined candidate there).
    const home = 'C:\\Users\\user';
    const miseExe = path.win32.join(home, '.local', 'bin', 'mise.exe');
    const got = which('mise', {
      platform: 'win32',
      env: { PATH: '' },
      homedir: home,
      existsSync: (p) => p === miseExe,
      misePath: null,
    });
    assert.equal(got, miseExe);
  });

  it('falls back to ~/.local/bin/mise for mise itself on POSIX when PATH has none', () => {
    const home = '/home/user';
    const miseBin = path.posix.join(home, '.local', 'bin', 'mise');
    const got = which('mise', {
      platform: 'linux',
      env: { PATH: '' },
      homedir: home,
      existsSync: (p) => p === miseBin,
      misePath: null,
    });
    assert.equal(got, miseBin);
  });

  it('falls back to `mise which <tool>` via the located mise binary', () => {
    const calls = [];
    const got = which('node', {
      platform: 'linux',
      env: { PATH: '' },
      existsSync: () => false,
      misePath: '/fake/mise',
      spawnSync: (cmd, args) => { calls.push([cmd, ...args]); return { status: 0, stdout: '/mise/node\n', stderr: '' }; },
    });
    assert.equal(got, '/mise/node');
    assert.deepEqual(calls, [['/fake/mise', 'which', 'node']]);
  });

  it('returns null when nothing is found and mise which fails', () => {
    const got = which('missing', {
      platform: 'linux', env: { PATH: '/bin' }, existsSync: () => false, misePath: '/fake/mise',
      spawnSync: () => ({ status: 1, stdout: '', stderr: 'nope' }),
    });
    assert.equal(got, null);
    assert.equal(which('', { misePath: null }), null);
  });

  it('checks a path-like tool directly instead of walking PATH', () => {
    const got = which('sub/tool', {
      platform: 'linux', env: { PATH: '/bin' }, cwd: '/work', existsSync: (p) => p === '/work/sub/tool', misePath: null,
    });
    assert.equal(got, '/work/sub/tool');
  });
});

describe('resolveNode', () => {
  function fakeMiseTree(major) {
    const dataDir = tmpDir('resolve-node-');
    const stableDir = path.join(dataDir, 'installs', 'node', String(major));
    const bin = process.platform === 'win32'
      ? path.join(stableDir, 'node.exe')
      : path.join(stableDir, 'bin', 'node');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '', 'utf8');
    return { dataDir, bin };
  }

  it('prefers the stable major-version install path under MISE_DATA_DIR', () => {
    const { dataDir, bin } = fakeMiseTree(26);
    try {
      const got = resolveNode({
        env: { MISE_DATA_DIR: dataDir },
        miseWhereNode: path.join(dataDir, 'i', 'node-fakehash'),
        miseWhichNode: '/somewhere/else/node',
        nodeVersion: '26.15.0',
        cache: false,
      });
      assert.equal(got, bin);
    } finally { cleanupDir(dataDir); }
  });

  it('infers the data dir from mise where (installs/node/<version>)', () => {
    const { dataDir, bin } = fakeMiseTree(26);
    try {
      const got = resolveNode({
        env: {},
        homedir: path.join(dataDir, 'fake-home'),
        platform: process.platform,
        miseWhereNode: path.join(dataDir, 'installs', 'node', '26.15.0'),
        nodeVersion: '26.15.0',
        cache: false,
      });
      assert.equal(got, bin);
    } finally { cleanupDir(dataDir); }
  });

  it('falls back to mise which node, then to the running node', () => {
    const dataDir = tmpDir('resolve-node-');
    try {
      const empty = { env: { MISE_DATA_DIR: dataDir }, miseWhereNode: '', nodeVersion: '26.0.0', cache: false };
      assert.equal(resolveNode({ ...empty, miseWhichNode: '/mise/current/node' }), '/mise/current/node');
      assert.equal(resolveNode({ ...empty, miseWhichNode: '', execPath: '/running/node' }), '/running/node');
    } finally { cleanupDir(dataDir); }
  });

  it('spawns `mise where node` once and caches the result', () => {
    const { dataDir, bin } = fakeMiseTree(26);
    try {
      const calls = [];
      const opts = {
        env: { MISE_DATA_DIR: dataDir },
        homedir: path.join(dataDir, 'fake-home'),
        platform: process.platform,
        misePath: '/fake/mise',
        nodeVersion: '26.15.0',
        spawnSync: (cmd, args) => {
          calls.push([cmd, ...args]);
          return { status: 0, stdout: `${path.join(dataDir, 'installs', 'node', '26.15.0')}\n`, stderr: '' };
        },
      };
      assert.equal(resolveNode(opts), bin);
      assert.equal(resolveNode(opts), bin);
      assert.equal(calls.length, 1, 'second resolution must come from cache');
      assert.deepEqual(calls[0], ['/fake/mise', 'where', 'node']);
      // cache:false forces a fresh spawn.
      assert.equal(resolveNode({ ...opts, cache: false }), bin);
      assert.equal(calls.length, 2);
    } finally { cleanupDir(dataDir); }
  });
});

describe('sleep and pollUntil', () => {
  it('sleep returns for zero/negative/non-finite and waits briefly', () => {
    sleep(0);
    sleep(-5);
    sleep(Number.NaN);
    const start = Date.now();
    sleep(5);
    assert.ok(Date.now() - start >= 4);
  });

  it('pollUntil returns the first truthy probe value immediately', () => {
    let calls = 0;
    const value = pollUntil(() => { calls += 1; return { ok: true }; }, { timeoutMs: 1000, intervalMs: 10 });
    assert.deepEqual(value, { ok: true });
    assert.equal(calls, 1);
  });

  it('pollUntil retries until truthy using the injected sleep/now', () => {
    let now = 0;
    let calls = 0;
    const value = pollUntil(
      () => { calls += 1; return calls >= 3 ? 'ready' : null; },
      { timeoutMs: 1000, intervalMs: 100, now: () => now, sleep: (ms) => { now += ms; } },
    );
    assert.equal(value, 'ready');
    assert.equal(calls, 3);
  });

  it('pollUntil returns null on timeout and probes at least once', () => {
    let now = 0;
    let calls = 0;
    const value = pollUntil(
      () => { calls += 1; return null; },
      { timeoutMs: 250, intervalMs: 100, now: () => now, sleep: (ms) => { now += ms; } },
    );
    assert.equal(value, null);
    assert.ok(calls >= 3);
    // timeoutMs 0 still probes exactly once.
    let zeroCalls = 0;
    assert.equal(pollUntil(() => { zeroCalls += 1; return null; }, { timeoutMs: 0, intervalMs: 1 }), null);
    assert.equal(zeroCalls, 1);
  });

  it('pollUntil rejects a non-function probe', () => {
    assert.throws(() => pollUntil(null), /requires a function/);
  });

  it('pollUntilAsync returns the first truthy async probe value immediately', async () => {
    let calls = 0;
    const value = await pollUntilAsync(async () => { calls += 1; return { ok: true }; }, { timeoutMs: 1000, intervalMs: 10 });
    assert.deepEqual(value, { ok: true });
    assert.equal(calls, 1);
  });

  it('pollUntilAsync retries until truthy using the injected sleep/now', async () => {
    let now = 0;
    let calls = 0;
    const value = await pollUntilAsync(
      async () => { calls += 1; return calls >= 3 ? 'ready' : null; },
      { timeoutMs: 1000, intervalMs: 100, now: () => now, sleep: async (ms) => { now += ms; } },
    );
    assert.equal(value, 'ready');
    assert.equal(calls, 3);
  });

  it('pollUntilAsync returns null on timeout and probes at least once', async () => {
    let now = 0;
    let calls = 0;
    const value = await pollUntilAsync(
      async () => { calls += 1; return null; },
      { timeoutMs: 250, intervalMs: 100, now: () => now, sleep: async (ms) => { now += ms; } },
    );
    assert.equal(value, null);
    assert.ok(calls >= 3);
    let zeroCalls = 0;
    assert.equal(
      await pollUntilAsync(async () => { zeroCalls += 1; return null; }, { timeoutMs: 0, intervalMs: 1 }),
      null,
    );
    assert.equal(zeroCalls, 1);
  });

  it('pollUntilAsync rejects a non-function probe and propagates probe throws', async () => {
    await assert.rejects(() => pollUntilAsync(null), /requires a function/);
    await assert.rejects(
      () => pollUntilAsync(async () => { throw new Error('probe failed'); }),
      /probe failed/,
    );
  });

  it('firstLine returns the trimmed first line', () => {
    assert.equal(firstLine('one\ntwo\n'), 'one');
    assert.equal(firstLine('  padded  \r\nrest'), 'padded');
    assert.equal(firstLine(''), '');
    assert.equal(firstLine(null), '');
    assert.equal(firstLine(undefined), '');
  });
});
