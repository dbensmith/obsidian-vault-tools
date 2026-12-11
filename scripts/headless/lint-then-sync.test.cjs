'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  tmpDir, cleanupDir, writeNote, makeVault, collectLogs, recordingRun, installThrowingLinter,
} = require('../lib/test-helpers.cjs');
const { collectVaultMd } = require('../lib/vault-files.cjs');
const {
  parseArgs,
  selectChangedNotes,
  acquireLock,
  lockPathForVault,
  loadState,
  runLintThenSync,
  main,
} = require('./lint-then-sync.cjs');

const T0 = 1700000000000; // fixed instant for seeded mtimes/state

function collector() {
  return collectLogs();
}

function fakeOb({ status = 0, out = 'sync ok' } = {}) {
  return recordingRun(() => ({ status, out }));
}

describe('lint-then-sync argument and note selection', () => {
  it('parseArgs handles --vault in both forms, --dry-run, and rejects --continuous', () => {
    assert.deepEqual(parseArgs([]), { vault: null, dryRun: false, help: false });
    assert.deepEqual(parseArgs(['--vault', 'Notes', '--dry-run']), { vault: 'Notes', dryRun: true, help: false });
    assert.deepEqual(parseArgs(['--vault=Notes']), { vault: 'Notes', dryRun: false, help: false });
    assert.throws(() => parseArgs(['--continuous']), /unknown option.*--continuous/);
    assert.throws(() => parseArgs(['--vault']), /--vault requires a value/);
    assert.throws(() => parseArgs(['--vault=']), /--vault requires a value/);
  });

  it('collects only non-hidden .md notes and selects changes since a timestamp', () => {
    const root = tmpDir('lts-select-');
    try {
      const vault = makeVault(root);
      writeNote(vault.path, 'Old.md', '# Old\n', T0 - 60000);
      writeNote(vault.path, 'Sub/New.md', '# New\n', T0 + 60000);
      writeNote(vault.path, '.hidden/Secret.md', '# Secret\n', T0 + 60000);
      writeNote(vault.path, 'NotANote.txt', 'hello\n', T0 + 60000);
      writeNote(vault.path, 'node_modules/pkg/Dep.md', '# Dep\n', T0 + 60000);

      const all = collectVaultMd(vault.path).map((p) => path.relative(vault.path, p).split(path.sep).join('/'));
      assert.deepEqual(all, ['Old.md', 'Sub/New.md']);

      const changed = selectChangedNotes(vault.path, T0)
        .map((p) => path.relative(vault.path, p).split(path.sep).join('/'));
      assert.deepEqual(changed, ['Sub/New.md']);

      // First run (no timestamp) lints the whole vault.
      assert.equal(selectChangedNotes(vault.path, null).length, 2);
    } finally {
      cleanupDir(root);
    }
  });
});

describe('lint-then-sync run', () => {
  it('first run lints the whole vault, syncs one-shot, records the start timestamp, releases the lock', async () => {
    const root = tmpDir('lts-run-');
    try {
      const vault = makeVault(root);
      writeNote(vault.path, 'A.md', '# A\n');
      writeNote(vault.path, 'Sub/B.md', '# B\n');
      const stateDir = path.join(root, 'state');
      const lockDuringLint = [];
      const lintCalls = [];
      const lint = (req) => {
        lintCalls.push(req);
        lockDuringLint.push(fs.existsSync(lockPathForVault(vault, stateDir)));
        return { status: 0, out: 'changed: A.md' };
      };
      const ob = fakeOb();
      const logs = collector();
      const startedAt = T0 + 100000;

      const res = await runLintThenSync({
        cfg: { vaults: [vault] },
        stateDir,
        now: () => startedAt,
        lint,
        run: ob.run,
        ...logs,
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.ok, true);
      assert.equal(res.results[0].status, 'ok');
      assert.deepEqual(
        lintCalls[0].files.map((f) => path.relative(vault.path, f).split(path.sep).join('/')),
        ['A.md', 'Sub/B.md'],
      );
      assert.deepEqual(lockDuringLint, [true], 'lock file must exist in the state dir while linting');
      assert.equal(path.dirname(lockPathForVault(vault, stateDir)), stateDir);
      assert.deepEqual(ob.calls, [['ob', 'sync', '--path', vault.path]]);
      assert.ok(!ob.calls.flat().includes('--continuous'));
      assert.equal(loadState(path.join(stateDir, 'lint-then-sync-state.json')).vaults.Notes, startedAt);
      assert.equal(fs.existsSync(lockPathForVault(vault, stateDir)), false, 'lock released after the run');
      assert.match(logs.text(), /linting 2 changed note\(s\) \(whole vault, first run\)/);
    } finally {
      cleanupDir(root);
    }
  });

  it('lints only notes changed since the seeded state timestamp', async () => {
    const root = tmpDir('lts-changed-');
    try {
      const vault = makeVault(root);
      writeNote(vault.path, 'Old.md', '# Old\n', T0 - 1000);
      writeNote(vault.path, 'New.md', '# New\n', T0 + 1000);
      const stateDir = path.join(root, 'state');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(
        path.join(stateDir, 'lint-then-sync-state.json'),
        JSON.stringify({ vaults: { Notes: T0 } }),
        'utf8',
      );
      const linted = [];
      const ob = fakeOb();
      const logs = collector();
      const startedAt = T0 + 10000;

      const res = await runLintThenSync({
        cfg: { vaults: [vault] },
        stateDir,
        now: () => startedAt,
        lint: (req) => { linted.push(...req.files.map((f) => path.basename(f))); return { status: 0, out: '' }; },
        run: ob.run,
        ...logs,
      });

      assert.equal(res.exitCode, 0);
      assert.deepEqual(linted, ['New.md']);
      assert.equal(loadState(path.join(stateDir, 'lint-then-sync-state.json')).vaults.Notes, startedAt);
    } finally {
      cleanupDir(root);
    }
  });

  it('skips a vault whose lock is held by a live process, without linting or syncing', async () => {
    const root = tmpDir('lts-locked-');
    try {
      const vault = makeVault(root);
      writeNote(vault.path, 'A.md', '# A\n');
      const stateDir = path.join(root, 'state');
      const lock = acquireLock(vault, { stateDir });
      assert.equal(lock.acquired, true);
      try {
        let lintCalls = 0;
        const ob = fakeOb();
        const logs = collector();
        const res = await runLintThenSync({
          cfg: { vaults: [vault] },
          stateDir,
          lint: () => { lintCalls++; return { status: 0, out: '' }; },
          run: ob.run,
          ...logs,
        });
        assert.equal(res.exitCode, 0, 'a locked vault is skipped, not a failure');
        assert.equal(res.results[0].status, 'skipped-locked');
        assert.equal(res.results[0].holderPid, process.pid);
        assert.equal(lintCalls, 0);
        assert.deepEqual(ob.calls, []);
        assert.match(logs.text(), /skipped: lock held/);
        assert.equal(fs.existsSync(lock.lockPath), true, 'holder lock untouched');
      } finally {
        lock.release();
      }
      assert.equal(fs.existsSync(lock.lockPath), false);
    } finally {
      cleanupDir(root);
    }
  });

  it('reclaims a stale lock whose holder is dead', async () => {
    const root = tmpDir('lts-stale-');
    try {
      const vault = makeVault(root);
      writeNote(vault.path, 'A.md', '# A\n');
      const stateDir = path.join(root, 'state');
      fs.mkdirSync(stateDir, { recursive: true });
      const lockPath = lockPathForVault(vault, stateDir);
      fs.writeFileSync(lockPath, '424242\n2020-01-01T00:00:00.000Z\n', 'utf8');

      const holderDuringLint = [];
      const ob = fakeOb();
      const logs = collector();
      const res = await runLintThenSync({
        cfg: { vaults: [vault] },
        stateDir,
        now: () => T0 + 1000,
        isProcessAlive: () => false,
        lint: () => {
          holderDuringLint.push(fs.readFileSync(lockPath, 'utf8').split(/\s+/)[0]);
          return { status: 0, out: '' };
        },
        run: ob.run,
        ...logs,
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.results[0].status, 'ok');
      assert.deepEqual(holderDuringLint, [String(process.pid)], 'stale lock replaced by our pid');
      assert.equal(fs.existsSync(lockPath), false, 'lock released afterwards');
    } finally {
      cleanupDir(root);
    }
  });

  it('logs an unlintable note by vault-relative path and still syncs (exit 0)', async () => {
    const root = tmpDir('lts-unlintable-');
    try {
      const vault = makeVault(root);
      writeNote(vault.path, 'Broken.md', '---\n: [broken\n---\n# Broken\n');
      writeNote(vault.path, 'Good.md', '# Good\n');
      const stateDir = path.join(root, 'state');
      const ob = fakeOb();
      const logs = collector();
      const startedAt = T0 + 5000;

      const res = await runLintThenSync({
        cfg: { vaults: [vault] },
        stateDir,
        now: () => startedAt,
        lint: () => ({
          status: 2,
          out: 'obsidian-linter: Broken.md: YAML parse error',
          errors: [{ path: 'Broken.md', message: 'YAML parse error' }],
        }),
        run: ob.run,
        ...logs,
      });

      assert.equal(res.exitCode, 0, 'lint failures must not fail the run');
      assert.equal(res.results[0].status, 'ok');
      assert.equal(res.results[0].lintErrors[0].path, 'Broken.md');
      assert.match(logs.text(), /could not lint Broken\.md: YAML parse error/);
      assert.deepEqual(ob.calls, [['ob', 'sync', '--path', vault.path]], 'sync still runs');
      assert.equal(loadState(path.join(stateDir, 'lint-then-sync-state.json')).vaults.Notes, startedAt);
    } finally {
      cleanupDir(root);
    }
  });

  it('logs a broken-YAML note through the real headless linter (lint.cjs subprocess) and still syncs', async () => {
    const root = tmpDir('lts-real-lint-');
    try {
      const vault = makeVault(root);
      installThrowingLinter(vault.path, { file: 'Broken.md' });
      writeNote(vault.path, 'Broken.md', '# Broken\n\nBody\n');
      const goodPath = writeNote(vault.path, 'Good.md', '# Good\n\nBody   \n');

      const stateDir = path.join(root, 'state');
      const ob = fakeOb();
      const logs = collector();
      const res = await runLintThenSync({
        cfg: { vaults: [vault] },
        stateDir,
        now: () => T0 + 9000,
        // No injected lint: the default lint.cjs subprocess runs.
        run: ob.run,
        ...logs,
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.results[0].status, 'ok');
      assert.equal(res.results[0].lintErrors[0].path, 'Broken.md');
      assert.match(logs.text(), /could not lint Broken\.md/);
      assert.match(fs.readFileSync(goodPath, 'utf8'), /Body\n$/, 'good note was linted in place');
      assert.deepEqual(ob.calls, [['ob', 'sync', '--path', vault.path]]);
    } finally {
      cleanupDir(root);
    }
  });

  it('sync failure exits non-zero, redacts secrets, and does not advance the timestamp', async () => {
    const root = tmpDir('lts-syncfail-');
    try {
      const vault = makeVault(root);
      writeNote(vault.path, 'A.md', '# A\n', T0 + 1000);
      const stateDir = path.join(root, 'state');
      fs.mkdirSync(stateDir, { recursive: true });
      const stateFile = path.join(stateDir, 'lint-then-sync-state.json');
      fs.writeFileSync(stateFile, JSON.stringify({ vaults: { Notes: T0 } }), 'utf8');

      const ob = fakeOb({ status: 3, out: 'ob failed token=sync-secret-123 ref op://<vault>/<item>/password' });
      const logs = collector();
      const res = await runLintThenSync({
        cfg: { vaults: [vault] },
        stateDir,
        now: () => T0 + 20000,
        lint: () => ({ status: 0, out: '' }),
        run: ob.run,
        env: { OBSIDIAN_PASSWORD: 'sync-secret-123' },
        secretsToRedact: ['sync-secret-123'],
        ...logs,
      });

      assert.equal(res.exitCode, 1);
      assert.equal(res.ok, false);
      assert.equal(res.results[0].status, 'sync-failed');
      assert.equal(loadState(stateFile).vaults.Notes, T0, 'timestamp not advanced on sync failure');
      assert.ok(!logs.text().includes('sync-secret-123'), 'secret must not appear in logs');
      assert.ok(!logs.text().includes('op://'), 'op:// references must not appear in logs');
      assert.ok(!res.results[0].sync.out.includes('sync-secret-123'));
      assert.match(logs.text(), /sync failed \(exit 3\)/);
    } finally {
      cleanupDir(root);
    }
  });

  it('--dry-run lints in check mode only: no sync, no state update, exit 0', async () => {
    const root = tmpDir('lts-dry-');
    try {
      const vault = makeVault(root);
      writeNote(vault.path, 'New.md', '# New\n', T0 + 1000);
      const stateDir = path.join(root, 'state');
      fs.mkdirSync(stateDir, { recursive: true });
      const stateFile = path.join(stateDir, 'lint-then-sync-state.json');
      fs.writeFileSync(stateFile, JSON.stringify({ vaults: { Notes: T0 } }), 'utf8');

      const lintRequests = [];
      const ob = fakeOb();
      const logs = collector();
      const res = await runLintThenSync({
        cfg: { vaults: [vault] },
        stateDir,
        dryRun: true,
        now: () => T0 + 30000,
        lint: (req) => { lintRequests.push(req); return { status: 1, out: 'would change: New.md' }; },
        run: ob.run,
        ...logs,
      });

      assert.equal(res.exitCode, 0);
      assert.equal(res.results[0].status, 'dry-run');
      assert.equal(lintRequests[0].dryRun, true);
      assert.deepEqual(ob.calls, [], 'dry-run must not sync');
      assert.equal(loadState(stateFile).vaults.Notes, T0, 'dry-run must not update state');
      assert.match(logs.text(), /dry-run: lint check only/);

      // The CLI plumbing of --dry-run / --vault reaches the same path.
      const logs2 = collector();
      const code = await main(['--dry-run', '--vault', 'Notes'], {
        cfg: { vaults: [vault] },
        stateDir,
        now: () => T0 + 40000,
        lint: () => ({ status: 0, out: '' }),
        run: ob.run,
        ...logs2,
      });
      assert.equal(code, 0);
      assert.deepEqual(ob.calls, []);
    } finally {
      cleanupDir(root);
    }
  });

  it('a missing vault directory is a sync failure (exit 1) and ob is not called', async () => {
    const root = tmpDir('lts-missing-');
    try {
      const vault = makeVault(root, 'Ghost');
      fs.rmSync(vault.path, { recursive: true, force: true });
      const ob = fakeOb();
      const logs = collector();
      const res = await runLintThenSync({
        cfg: { vaults: [vault] },
        stateDir: path.join(root, 'state'),
        now: () => T0 + 1000,
        lint: () => { throw new Error('lint must not run for a missing vault'); },
        run: ob.run,
        ...logs,
      });
      assert.equal(res.exitCode, 1);
      assert.equal(res.results[0].status, 'sync-failed');
      assert.deepEqual(ob.calls, []);
      assert.match(logs.text(), /vault directory missing/);
    } finally {
      cleanupDir(root);
    }
  });

  it('--vault selects a single configured vault; an unknown folder is an error', async () => {
    const root = tmpDir('lts-filter-');
    try {
      const notes = makeVault(root, 'Notes');
      const work = makeVault(root, 'Work');
      writeNote(notes.path, 'A.md', '# A\n');
      writeNote(work.path, 'B.md', '# B\n');
      const stateDir = path.join(root, 'state');
      const ob = fakeOb();
      const logs = collector();

      const res = await runLintThenSync({
        cfg: { vaults: [notes, work] },
        vault: 'Work',
        stateDir,
        now: () => T0 + 1000,
        lint: () => ({ status: 0, out: '' }),
        run: ob.run,
        ...logs,
      });
      assert.equal(res.results.length, 1);
      assert.equal(res.results[0].folder, 'Work');
      assert.deepEqual(ob.calls, [['ob', 'sync', '--path', work.path]]);

      await assert.rejects(
        () => runLintThenSync({
          cfg: { vaults: [notes, work] },
          vault: 'Nope',
          stateDir,
          lint: () => ({ status: 0, out: '' }),
          run: ob.run,
          ...logs,
        }),
        /vault "Nope" is not configured/,
      );
    } finally {
      cleanupDir(root);
    }
  });
});

describe('lint-then-sync framework report (warn-only)', () => {
  const okLint = () => ({ status: 0, out: '', errors: [], changed: [] });
  const writeFrameworkConfig = (vaultPath, value) => {
    fs.mkdirSync(path.join(vaultPath, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(vaultPath, 'scripts', 'framework.config.json'),
      typeof value === 'string' ? value : JSON.stringify(value));
  };
  const config = {
    version: 1,
    statuses: ['unproven', 'proven'],
    folders: { reference: { statuses: ['unproven', 'proven'] } },
  };

  it('logs findings for changed notes and still syncs (exit 0)', async () => {
    const root = tmpDir('lts-framework-');
    try {
      const vault = makeVault(root);
      writeFrameworkConfig(vault.path, config);
      writeNote(vault.path, 'reference/Good.md', '---\nstatus: proven\n---\n# Good\n');
      writeNote(vault.path, 'reference/NoStatus.md', '---\ntitle: x\n---\n# No status\n');
      const ob = fakeOb();
      const logs = collector();
      const res = await runLintThenSync({
        cfg: { vaults: [vault] }, stateDir: path.join(root, 'state'), now: () => T0, lint: okLint, run: ob.run, ...logs,
      });
      assert.equal(res.exitCode, 0);
      assert.deepEqual(res.results[0].framework, { checked: 2, errors: 1, warnings: 0 });
      assert.match(logs.text(), /\[Notes\] reference\/NoStatus\.md: error \[status\]/);
      assert.match(logs.text(), /\[Notes\] framework: 2 note\(s\) checked, 1 error\(s\)/);
      assert.equal(ob.calls.length, 1, 'sync still runs');
    } finally {
      cleanupDir(root);
    }
  });

  it('an invalid framework config is logged and never holds back the sync', async () => {
    const root = tmpDir('lts-framework-bad-');
    try {
      const vault = makeVault(root);
      writeFrameworkConfig(vault.path, '{ not json');
      writeNote(vault.path, 'reference/Note.md', '# Note\n');
      const ob = fakeOb();
      const logs = collector();
      const res = await runLintThenSync({
        cfg: { vaults: [vault] }, stateDir: path.join(root, 'state'), now: () => T0, lint: okLint, run: ob.run, ...logs,
      });
      assert.equal(res.exitCode, 0);
      assert.equal(res.results[0].framework, undefined);
      assert.match(logs.text(), /framework check skipped: Cannot parse JSON in scripts\/framework\.config\.json/);
      assert.equal(ob.calls.length, 1);
    } finally {
      cleanupDir(root);
    }
  });

  it('a vault without a framework config adds no framework output', async () => {
    const root = tmpDir('lts-framework-none-');
    try {
      const vault = makeVault(root);
      writeNote(vault.path, 'reference/Note.md', '# Note\n');
      const logs = collector();
      const res = await runLintThenSync({
        cfg: { vaults: [vault] }, stateDir: path.join(root, 'state'), now: () => T0, lint: okLint, run: fakeOb().run, ...logs,
      });
      assert.equal(res.results[0].framework, undefined);
      assert.doesNotMatch(logs.text(), /framework:|framework check|\[status\]/);
    } finally {
      cleanupDir(root);
    }
  });
});
