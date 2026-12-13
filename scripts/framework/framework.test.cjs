'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readNote, parseFrontmatterText } = require('./note.cjs');
const frameworkConfig = require('./config.cjs');
const check = require('./check.cjs');
const framework = require('./framework.cjs');
const { REPO_ROOT } = require('../lib/config.cjs');
const { withTmpDir, writeNote, writeJson } = require('../lib/test-helpers.cjs');

const EXAMPLE_FILE = path.join(REPO_ROOT, 'config', 'framework.config.example.json');
const example = () => JSON.parse(fs.readFileSync(EXAMPLE_FILE, 'utf8'));
const NOW = Date.UTC(2026, 5, 15);

function note(fields, body = '# Title\n\nBody\n') {
  const lines = ['---'];
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) {
      lines.push(`${k}:`);
      for (const item of v) lines.push(`  - ${item}`);
    } else lines.push(`${k}: ${v}`);
  }
  lines.push('---');
  return `${lines.join('\n')}\n${body}`;
}

function vaultWithConfig(dir, cfg = example()) {
  writeJson(path.join(dir, 'scripts', 'framework.config.json'), cfg);
  return dir;
}

function rules(result) {
  return result.findings.map((f) => `${f.file} ${f.severity} ${f.rule}`).sort();
}

describe('framework note reader', () => {
  it('reads Linter-style frontmatter: scalars, quotes, block and inline lists', () => {
    const fm = parseFrontmatterText([
      'title: My Note',
      'description: "Quoted: with colon"',
      "alias: 'it''s'",
      'tags:',
      '  - one',
      '  - "two"',
      'inline: [a, "b, c"]',
      'empty:',
      'created: "2026-01-02T03:04:05-06:00"',
      'nested:',
      '  child: value',
      'text: |',
      '  line one',
      '  line two',
    ].join('\n'));
    assert.deepEqual(fm, {
      title: 'My Note',
      description: 'Quoted: with colon',
      alias: "it's",
      tags: ['one', 'two'],
      inline: ['a', 'b, c'],
      empty: null,
      created: '2026-01-02T03:04:05-06:00',
      nested: { nested: true },
      text: 'line one\nline two',
    });
  });

  it('reports unsupported or broken YAML instead of guessing', () => {
    assert.throws(() => parseFrontmatterText('a: 1\na: 2'), /duplicate key "a"/);
    assert.throws(() => parseFrontmatterText('not yaml'), /line 2: expected "key: value"/);
    assert.throws(() => parseFrontmatterText('a: "open'), /unterminated/);
    assert.throws(() => parseFrontmatterText('a: {b: 1}'), /inline mappings/);
    assert.match(readNote('---\ntitle: x\n').error, /not closed/);
  });

  it('collects headings outside code fences, with CRLF and a BOM', () => {
    const res = readNote('﻿---\r\ntitle: x\r\n---\r\n# Top\r\n```md\r\n## Not a heading\r\n```\r\n## Closure ##\r\n');
    assert.equal(res.error, null);
    assert.deepEqual(res.headings.map((h) => [h.level, h.text, h.line]), [[1, 'Top', 4], [2, 'Closure', 8]]);
  });

  it('treats a note without frontmatter as having none', () => {
    assert.deepEqual(readNote('# Just a note\n'), { frontmatter: null, error: null, headings: [{ level: 1, text: 'Just a note', line: 1 }] });
  });
});

describe('framework config', () => {
  it('accepts the example config and normalizes defaults', () => {
    const cfg = frameworkConfig.validateFrameworkConfig(example());
    assert.equal(cfg.enforce, 'report');
    assert.equal(cfg.statusField, 'status');
    assert.equal(cfg.folders.length, 5);
    assert.equal(cfg.folders.find((f) => f.folder === 'reference').description,
      'Objective descriptions of systems, configurations, schemas, and conventions.');
    assert.equal(cfg.rules.length, 3);
  });

  it('rejects typos and inconsistent references', () => {
    const bad = (mutate, pattern) => {
      const cfg = example();
      mutate(cfg);
      assert.throws(() => frameworkConfig.validateFrameworkConfig(cfg), pattern);
    };
    bad((c) => { c.enfroce = 'block'; }, /unknown key "enfroce"/);
    bad((c) => { c.enforce = 'warn'; }, /enforce: expected one of report, block/);
    bad((c) => { c.version = 2; }, /only version 1/);
    bad((c) => { c.folders.reference.statuses = ['done']; }, /unknown status "done"/);
    bad((c) => { c.folders.reference.description = '  '; }, /folders\.reference\.description: expected a non-empty string/);
    bad((c) => { c.rules[0].when.status = 'verified'; }, /unknown status "verified"/);
    bad((c) => { c.rules[0].when.folder = 'notes'; }, /"notes" is not a configured folder/);
    bad((c) => { c.rules.push({ when: {} }); }, /needs requireFields or requireSections/);
    bad((c) => { c.stale[0].days = 0; }, /positive integer/);
    bad((c) => { c.fields.outcome.format = 'time'; }, /format: expected one of date/);
    bad((c) => { c.folders = {}; }, /at least one folder/);
    bad((c) => { c.folders['../outside'] = { statuses: ['proven'] }; }, /vault-relative folder/);
  });

  it('loads null for a vault without config, and fails closed on malformed JSON', async () => {
    await withTmpDir('framework-cfg-', (dir) => {
      assert.equal(frameworkConfig.loadFrameworkConfig(dir), null);
      fs.mkdirSync(path.join(dir, 'scripts'));
      fs.writeFileSync(frameworkConfig.frameworkConfigPath(dir), '{ nope', 'utf8');
      assert.throws(() => frameworkConfig.loadFrameworkConfig(dir), (err) => err instanceof frameworkConfig.FrameworkConfigError
        && /^Cannot parse JSON in scripts\/framework\.config\.json/.test(err.message));
    });
  });
});

describe('framework checks', () => {
  const cfg = () => frameworkConfig.validateFrameworkConfig(example());

  it('passes notes that follow the lifecycle', async () => {
    await withTmpDir('framework-ok-', (dir) => {
      const files = [
        writeNote(dir, 'investigations/202601010000-dns.md', note({ type: 'Investigation', status: 'investigating', updated: '"2026-06-01T10:00:00-06:00"' })),
        writeNote(dir, 'investigations/202601020000-wifi.md', note({ type: 'Investigation', status: 'archived', outcome: 'resolved' }, '# Wifi\n\n## Closure\n\nDone.\n\n## Promotes to\n\n- [[202601030000-wifi-fix]]\n')),
        writeNote(dir, 'how-to-guides/202601030000-wifi-fix.md', note({ type: '"How-to guide"', status: 'proven', last_verified: '2026-06-01' })),
        writeNote(dir, 'reference/old.md', note({ type: 'Reference', status: 'superseded', superseded_by: '"[[new]]"' })),
        writeNote(dir, 'reference/new.md', note({ type: 'Reference', status: 'unproven', supersedes: '"[old](old.md)"' })),
      ];
      const res = check.checkFiles(dir, files, cfg(), { now: NOW });
      assert.deepEqual(res.findings, []);
      assert.equal(res.checked.length, 5);
    });
  });

  it('reports each kind of problem with its rule id', async () => {
    await withTmpDir('framework-bad-', (dir) => {
      const files = [
        writeNote(dir, 'how-to-guides/no-fm.md', '# No frontmatter\n'),
        writeNote(dir, 'how-to-guides/broken.md', '---\ntitle: "open\n---\n'),
        writeNote(dir, 'how-to-guides/wrong-type.md', note({ type: 'Reference', status: 'unproven' })),
        writeNote(dir, 'how-to-guides/no-status.md', note({ type: '"How-to guide"' })),
        writeNote(dir, 'how-to-guides/live-hypothesis.md', note({ type: '"How-to guide"', status: 'investigating' })),
        writeNote(dir, 'how-to-guides/made-up.md', note({ type: '"How-to guide"', status: 'done' })),
        writeNote(dir, 'how-to-guides/proven-unverified.md', note({ type: '"How-to guide"', status: 'proven' })),
        writeNote(dir, 'how-to-guides/bad-date.md', note({ type: '"How-to guide"', status: 'proven', last_verified: '2026-02-30' })),
        writeNote(dir, 'reference/dangling.md', note({ type: 'Reference', status: 'superseded', superseded_by: '"[[missing-note]]"' })),
        writeNote(dir, 'investigations/closed.md', note({ type: 'Investigation', status: 'archived', outcome: 'fixed' })),
      ];
      const res = check.checkFiles(dir, files, cfg(), { now: NOW });
      assert.deepEqual(rules(res), [
        'how-to-guides/bad-date.md error field-format',
        'how-to-guides/broken.md error frontmatter',
        'how-to-guides/live-hypothesis.md error status',
        'how-to-guides/made-up.md error status',
        'how-to-guides/no-fm.md error frontmatter',
        'how-to-guides/no-status.md error status',
        'how-to-guides/proven-unverified.md error required-field',
        'how-to-guides/wrong-type.md error type',
        'investigations/closed.md error field-value',
        'investigations/closed.md error required-section',
        'investigations/closed.md error required-section',
        'reference/dangling.md error link',
      ]);
      const live = res.findings.find((f) => f.file === 'how-to-guides/live-hypothesis.md');
      assert.match(live.message, /"investigating" is not allowed in how-to-guides\/ \(allowed: unproven, proven, superseded\)/);
    });
  });

  it('warns (never errors) on stale notes', async () => {
    await withTmpDir('framework-stale-', (dir) => {
      const files = [
        writeNote(dir, 'reference/old-proof.md', note({ type: 'Reference', status: 'proven', last_verified: '2025-01-01' })),
        writeNote(dir, 'investigations/idle.md', note({ type: 'Investigation', status: 'investigating', updated: '"2026-01-01T00:00:00-06:00"' })),
      ];
      const res = check.checkFiles(dir, files, cfg(), { now: NOW });
      assert.deepEqual(rules(res), ['investigations/idle.md warning stale', 'reference/old-proof.md warning stale']);
      assert.deepEqual(check.summarize(res), { checked: 2, errors: 0, warnings: 2 });
    });
  });

  it('skips notes outside configured folders, ignored notes, and hidden paths', async () => {
    await withTmpDir('framework-scope-', (dir) => {
      const files = [
        writeNote(dir, 'README.md', '# Readme\n'),
        writeNote(dir, 'reference/index.md', '# Index\n'),
        writeNote(dir, 'reference/sub/index.md', '# Index\n'),
        writeNote(dir, 'reference/.hidden/x.md', '# Hidden\n'),
        writeNote(dir, 'referenced/x.md', '# Other folder\n'),
        writeNote(dir, 'reference/image.png', 'png'),
      ];
      const res = check.checkFiles(dir, files, cfg(), { now: NOW });
      assert.deepEqual(res, { checked: [], findings: [] });
    });
  });

  it('globs: ** spans folders, * stays in one', () => {
    assert.ok(check.globToRegExp('**/index.md').test('index.md'));
    assert.ok(check.globToRegExp('**/index.md').test('a/b/index.md'));
    assert.ok(check.globToRegExp('templates/*').test('templates/x.md'));
    assert.ok(!check.globToRegExp('templates/*').test('templates/a/x.md'));
    assert.ok(check.globToRegExp('templates/**').test('templates/a/x.md'));
  });
});

describe('framework CLI', () => {
  const run = async (argv, opts) => {
    const out = [];
    const err = [];
    const code = await framework.main(argv, { log: (m) => out.push(m), errorLog: (m) => err.push(m) }, { now: NOW, ...opts });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  it('is a no-op for a vault without a framework config', async () => {
    await withTmpDir('framework-cli-none-', async (dir) => {
      const res = await run(['--vault', dir]);
      assert.equal(res.code, 0);
      assert.match(res.out, /no scripts\/framework\.config\.json/);
    });
  });

  it('exits 1 on errors in check mode, 0 with --report, and 2 on a bad config', async () => {
    await withTmpDir('framework-cli-', async (dir) => {
      vaultWithConfig(dir);
      writeNote(dir, 'reference/a.md', note({ type: 'Reference', status: 'unproven' }));
      writeNote(dir, 'reference/b.md', note({ type: 'Reference' }));

      const checkRes = await run(['--vault', dir]);
      assert.equal(checkRes.code, 1);
      assert.match(checkRes.out, /reference\/b\.md: error \[status\]/);
      assert.match(checkRes.out, /framework: 2 note\(s\) checked, 1 error\(s\), 0 warning\(s\)/);

      const onlyA = await run(['--vault', dir, 'reference/a.md'], { cwd: dir });
      assert.equal(onlyA.code, 0);
      assert.match(onlyA.out, /1 note\(s\) checked, 0 error/);

      const report = await run(['--vault', dir, '--report', '--json']);
      assert.equal(report.code, 0);
      const parsed = JSON.parse(report.out);
      assert.equal(parsed.errors, 1);
      assert.equal(parsed.enforce, 'report');

      writeJson(frameworkConfig.frameworkConfigPath(dir), { version: 1, statuses: [], folders: {} });
      const bad = await run(['--vault', dir]);
      assert.equal(bad.code, 2);
      assert.match(bad.err, /statuses: must not be empty/);
    });
  });

  it('--all checks every configured vault that has a config', async () => {
    await withTmpDir('framework-cli-all-', async (root) => {
      const a = path.join(root, 'A');
      const b = path.join(root, 'B');
      fs.mkdirSync(b, { recursive: true });
      vaultWithConfig(a);
      writeNote(a, 'reference/x.md', note({ type: 'Reference' }));
      const cfg = { vaults: [{ folder: 'A', path: a }, { folder: 'B', path: b }] };
      const res = await run(['--all'], { cfg });
      assert.equal(res.code, 1);
      assert.match(res.out, /^\[A\] reference\/x\.md: error \[status\]/m);
      assert.doesNotMatch(res.out, /\[B\]/);
    });
  });

  it('rejects unknown flags and --all with a vault', async () => {
    assert.throws(() => framework.parseArgs(['--nope']), /--nope/);
    assert.throws(() => framework.parseArgs(['--all', '--vault', 'x']), /--all takes no --vault/);
  });
});
