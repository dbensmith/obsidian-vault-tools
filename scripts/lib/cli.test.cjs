'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const {
  parseArgs, UsageError, readStdin, errorText,
  createLogger, formatStep, createReporter, runMain,
} = require('./cli.cjs');

describe('parseArgs', () => {
  const spec = { booleans: ['--force', '--dry-run'], values: ['--from-json'] };

  it('parses booleans and values in both forms with camelCase keys and defaults', () => {
    assert.deepEqual(parseArgs([], spec), {
      flags: { force: false, dryRun: false, help: false },
      values: { fromJson: null },
      command: null,
      rest: [],
    });
    const got = parseArgs(['--force', '--dry-run', '--from-json', 'items.json'], spec);
    assert.deepEqual(got.flags, { force: true, dryRun: true, help: false });
    assert.equal(got.values.fromJson, 'items.json');
    assert.equal(parseArgs(['--from-json=items.json'], spec).values.fromJson, 'items.json');
    assert.equal(parseArgs(['-h'], spec).flags.help, true);
    assert.equal(parseArgs(['--help'], spec).flags.help, true);
  });

  it('accumulates multi-value flags in order (multis), defaulting to []', () => {
    const multiSpec = { multis: ['--harness'] };
    assert.deepEqual(parseArgs([], multiSpec).values, { harness: [] });
    assert.deepEqual(
      parseArgs(['--harness', 'claude', '--harness=agy,opencode', '--harness', 'claude'], multiSpec).values.harness,
      ['claude', 'agy,opencode', 'claude'],
      'occurrences accumulate verbatim, in order, duplicates kept (list parsing is the caller\'s)',
    );
    assert.throws(() => parseArgs(['--harness'], multiSpec), /--harness requires a value/);
    assert.throws(() => parseArgs(['--harness='], multiSpec), /--harness requires a value/);
  });

  it('accepts dash-less spec entries', () => {
    const got = parseArgs(['--dry-run'], { booleans: ['dry-run'] });
    assert.equal(got.flags.dryRun, true);
  });

  it('rejects unknown flags, missing values, empty values, and bool-with-value as usage errors', () => {
    assert.throws(() => parseArgs(['--bogus'], spec), (err) => {
      assert.ok(err instanceof UsageError);
      assert.equal(err.isUsageError, true);
      assert.match(err.message, /unknown option: --bogus/);
      return true;
    });
    assert.throws(() => parseArgs(['-x'], spec), /unknown option: -x/);
    assert.throws(() => parseArgs(['--from-json'], spec), /--from-json requires a value/);
    assert.throws(() => parseArgs(['--from-json='], spec), /--from-json requires a value/);
    assert.throws(() => parseArgs(['--force=yes'], spec), /--force does not take a value/);
  });

  it('collects positionals into rest and honors the -- terminator', () => {
    assert.deepEqual(parseArgs(['a.md', 'b.md'], spec).rest, ['a.md', 'b.md']);
    assert.deepEqual(parseArgs(['--', '--force'], spec).rest, ['--force']);
    assert.deepEqual(parseArgs(['-'], spec).rest, ['-']);
  });

  it('validates a positional command when spec.commands is given', () => {
    const cmdSpec = { booleans: [], values: ['--repo'], commands: ['apply', 'check'] };
    assert.equal(parseArgs(['apply', '--repo', 'o/r'], cmdSpec).command, 'apply');
    assert.equal(parseArgs(['check'], cmdSpec).command, 'check');
    assert.throws(() => parseArgs(['bogus'], cmdSpec), /unknown command: bogus \(expected apply or check\)/);
    assert.throws(() => parseArgs(['apply', 'extra'], cmdSpec), /unexpected argument: extra/);
  });

  it('collects everything after restAfter verbatim into rest', () => {
    const got = parseArgs(
      ['--checker', '--names', 'A', '--bogus'],
      { booleans: [], values: [], restAfter: '--checker' },
    );
    assert.deepEqual(got.rest, ['--names', 'A', '--bogus']);
  });
});

describe('readStdin / errorText', () => {
  it('reads a fake stream and returns empty for a TTY', async () => {
    assert.equal(await readStdin(Readable.from(['ab', 'cd'])), 'abcd');
    assert.equal(await readStdin({ isTTY: true }), '');
  });

  it('errorText prefers message, else String(err)', () => {
    assert.equal(errorText(new Error('boom')), 'boom');
    assert.equal(errorText('plain'), 'plain');
    assert.equal(errorText(null), 'null');
    assert.equal(errorText({ message: 'obj' }), 'obj');
  });
});

describe('createLogger', () => {
  it('falls back error/warn to the info function', () => {
    const lines = [];
    const logger = createLogger({ log: (m) => lines.push(m) });
    logger.log('a');
    logger.error('b');
    logger.warn('c');
    assert.deepEqual(lines, ['a', 'b', 'c']);
  });

  it('quiet silences log/warn but never error', () => {
    const lines = [];
    const errs = [];
    const logger = createLogger({ quiet: true, log: (m) => lines.push(m), error: (m) => errs.push(m) });
    logger.log('a');
    logger.warn('b');
    logger.error('c');
    assert.deepEqual(lines, []);
    assert.deepEqual(errs, ['c']);
  });

  it('stringifies messages and honors separate error/warn fns', () => {
    const seen = [];
    const logger = createLogger({
      log: (m) => seen.push(['log', m]),
      error: (m) => seen.push(['error', m]),
      warn: (m) => seen.push(['warn', m]),
    });
    logger.log(42);
    logger.error(null);
    logger.warn('w');
    assert.deepEqual(seen, [['log', '42'], ['error', 'null'], ['warn', 'w']]);
  });
});

describe('formatStep / createReporter', () => {
  it('renders the exact padded labels', () => {
    assert.equal(formatStep('Local config', 'ok'), '[ok     ] Local config');
    assert.equal(formatStep('Local config', 'changed', 'seeded'), '[changed] Local config — seeded');
    assert.equal(formatStep('Local config', 'drift', 'missing'), '[DRIFT  ] Local config — missing');
    assert.equal(formatStep('Sync', 'skip', '--no-sync'), '[skip   ] Sync — --no-sync');
    assert.equal(formatStep('Sync', 'fail', 'bad'), '[FAILED ] Sync — bad');
  });

  it('throws on an unknown status', () => {
    assert.throws(() => formatStep('X', 'skipped'), /unknown step status: skipped/);
  });

  it('scopes counters per reporter and resets them', () => {
    const linesA = [];
    const linesB = [];
    const a = createReporter({ log: (m) => linesA.push(m) });
    const b = createReporter({ log: (m) => linesB.push(m) });
    a.step('One', 'ok');
    a.step('Two', 'drift', 'd');
    a.step('Three', 'fail');
    assert.deepEqual(a.counts(), { ok: 1, changed: 0, drift: 1, skip: 0, fail: 1 });
    assert.deepEqual(b.counts(), { ok: 0, changed: 0, drift: 0, skip: 0, fail: 0 });
    assert.equal(linesA[0], '[ok     ] One');
    assert.equal(linesB.length, 0);
    a.reset();
    assert.deepEqual(a.counts(), { ok: 0, changed: 0, drift: 0, skip: 0, fail: 0 });
  });
});

describe('runMain', () => {
  function capture() {
    const out = [];
    const err = [];
    return { out, err, opts: { log: (m) => out.push(String(m)), errorLog: (m) => err.push(String(m)) } };
  }

  it('returns the numeric code from fn and passes argv/ctx', async () => {
    const c = capture();
    let seenCtx = null;
    const code = await runMain((argv, ctx) => { seenCtx = { argv, ctx }; return 3; }, { ...c.opts, argv: ['--x'] });
    assert.equal(code, 3);
    assert.deepEqual(seenCtx.argv, ['--x']);
    assert.equal(typeof seenCtx.ctx.logger.log, 'function');
    assert.equal(await runMain(() => undefined, { ...c.opts, argv: [] }), 0);
  });

  it('maps UsageError to 2 with message plus usage', async () => {
    const c = capture();
    const code = await runMain(
      () => { throw new UsageError('unknown option: --bogus'); },
      { ...c.opts, argv: [], usage: 'Usage: thing' },
    );
    assert.equal(code, 2);
    assert.deepEqual(c.err, ['unknown option: --bogus\nUsage: thing']);
  });

  it('maps other errors to 1 by default and honors errorExit', async () => {
    const c = capture();
    assert.equal(await runMain(() => { throw new Error('boom'); }, { ...c.opts, argv: [] }), 1);
    assert.deepEqual(c.err, ['boom']);
    assert.equal(await runMain(() => { throw new Error('boom2'); }, { ...c.opts, argv: [], errorExit: 2 }), 2);
  });

  it('awaits async fn results and async rejections', async () => {
    const c = capture();
    assert.equal(await runMain(async () => 5, { ...c.opts, argv: [] }), 5);
    assert.equal(await runMain(async () => { throw new UsageError('bad'); }, { ...c.opts, argv: [] }), 2);
  });

  it('does not set process.exitCode', async () => {
    const before = process.exitCode;
    const c = capture();
    await runMain(() => { throw new Error('x'); }, { ...c.opts, argv: [] });
    assert.equal(process.exitCode, before);
  });
});
