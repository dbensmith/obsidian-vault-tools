'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  scanText,
  scanContent,
  scanFiles,
  isSkippedBundle,
  loadDenyList,
  main,
} = require('./pii-guard.cjs');

// Sample bad values are built by concatenation so this test file itself
// stays clean when the guard scans the repo.
const OP = 'op' + '://';
const badWinHome = 'C:\\Users\\' + 'someowner' + '\\vaults';
const badUnixHome = '/home/' + 'someowner' + '/vaults';
const badEmail = 'someone' + '@' + 'somehost.invalid';
const badOpRef = `${OP}somevault/someitem/password`;
const placeholderOpRef = `${OP}<vault-id>/<item-id>/password`;
const id26 = 'a1'.repeat(13);
const hash64 = 'abcdef0123'.repeat(6) + 'abcd';
const ip = (...octets) => octets.join('.');
const rulesFor = (text, file = 'note.md', opts) => scanText(text, file, opts).map((f) => f.rule);

describe('pii-guard home paths', () => {
  it('flags real-looking Windows and Unix home user names', () => {
    assert.deepEqual(rulesFor(`path ${badWinHome} here`), ['home-path']);
    assert.deepEqual(rulesFor(`path ${badUnixHome} here`), ['home-path']);
    assert.deepEqual(rulesFor(`"${'/Users/' + 'someowner' + '/vaults'}"`), ['home-path']);
  });

  it('allows generic placeholder user names', () => {
    for (const ok of [
      'C:\\Users\\user\\vaults',
      'C:/Users/runner/work',
      '/home/user/vaults',
      '/home/runner/vaults',
      '/home/USERNAME/vaults',
      '/home/$USER/vaults',
      '/home/<name>/vaults',
    ]) {
      assert.deepEqual(rulesFor(ok), [], ok);
    }
  });
});

describe('pii-guard email addresses', () => {
  it('flags non-example emails and allows example/noreply ones', () => {
    assert.deepEqual(rulesFor(`mail ${badEmail}`), ['email']);
    assert.deepEqual(rulesFor('a@example.com b@example.org noreply@somehost.invalid'), []);
  });
});

describe('pii-guard 1Password references and IDs', () => {
  it('flags non-placeholder references everywhere, including example files', () => {
    assert.deepEqual(rulesFor(`x ${badOpRef}`), ['onepassword-ref']);
    assert.deepEqual(rulesFor(`x ${badOpRef}`, 'config/secrets.env.tpl.example'), ['onepassword-ref']);
  });

  it('allows placeholder-segment references and bare prefix checks', () => {
    assert.deepEqual(rulesFor(`x ${placeholderOpRef}`, 'config/secrets.env.tpl.example'), []);
    assert.deepEqual(rulesFor(`x ${placeholderOpRef}`), []);
    assert.deepEqual(rulesFor("startsWith('op" + "://')"), []);
  });

  it('flags standalone 26-character lower-case IDs but not longer hashes', () => {
    assert.equal(id26.length, 26);
    assert.deepEqual(rulesFor(`id ${id26} end`), ['onepassword-id']);
    assert.deepEqual(rulesFor(`hash ${hash64} end`), []);
  });
});

describe('pii-guard IPv4 addresses', () => {
  it('flags private and public addresses except documentation ranges', () => {
    assert.deepEqual(rulesFor(`a ${ip(10, 0, 0, 1)}`), ['ipv4-address']);
    assert.deepEqual(rulesFor(`a ${ip(172, 16, 5, 4)}`), ['ipv4-address']);
    assert.deepEqual(rulesFor(`a ${ip(192, 168, 1, 1)}`), ['ipv4-address']);
    assert.deepEqual(rulesFor(`a ${ip(203, 0, 113, 7)}`), [], 'documentation range');
    assert.deepEqual(rulesFor(`a ${ip(198, 51, 100, 7)}`), []);
    assert.deepEqual(rulesFor(`a ${ip(192, 0, 2, 7)}`), []);
    assert.deepEqual(rulesFor(`a ${ip(8, 8, 8, 8)}`), ['ipv4-address'], 'public non-documentation');
  });
});

describe('pii-guard deny list and bundle skipping', () => {
  it('flags deny-list literals case-insensitively, with the match only', () => {
    const findings = scanText('hello DENYWORD-ZZZTEST world trailing-secret-sentence', 'a.md', {
      denyList: ['denyword-zzztest'],
    });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, 'deny-list');
    assert.equal(findings[0].line, 1);
    assert.match(findings[0].match, /DENYWORD-ZZZTEST/i);
    assert.ok(!findings[0].match.includes('trailing-secret-sentence'));
  });

  it('skips third-party bundles for every rule except the deny list', () => {
    const bundle = 'scripts/obsidian-plugins/some-plugin/main.js';
    assert.equal(isSkippedBundle(bundle), true);
    assert.equal(isSkippedBundle('scripts/obsidian-plugins/some-plugin/styles.css'), true);
    assert.equal(isSkippedBundle('scripts/lib/secrets.cjs'), false);
    const dirty = `${badEmail} ${ip(10, 1, 1, 1)} ${id26} ${badWinHome}`;
    assert.deepEqual(scanText(dirty, bundle), []);
    const withDeny = scanText(dirty, bundle, { denyList: ['someowner'] });
    assert.deepEqual(withDeny.map((f) => f.rule), ['deny-list']);
  });

  it('scans binary content for the deny list only', () => {
    const content = Buffer.concat([
      Buffer.from(`x ${badEmail} `, 'utf8'),
      Buffer.from([0]),
      Buffer.from(' denyword-zzztest ', 'utf8'),
    ]);
    const findings = scanContent(content, 'blob.bin', { denyList: ['denyword-zzztest'] });
    assert.deepEqual(findings.map((f) => f.rule), ['deny-list']);
  });

  it('loads the deny list from config/pii-guard.local.txt when present', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-guard-deny-'));
    try {
      fs.mkdirSync(path.join(tmp, 'config'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'config', 'pii-guard.local.txt'), '# comment\n\nfirst-literal\nsecond-literal\n', 'utf8');
      assert.deepEqual(loadDenyList(tmp), ['first-literal', 'second-literal']);
      assert.deepEqual(loadDenyList(path.join(tmp, 'missing')), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('pii-guard CLI over a temp git repo', () => {
  function git(cwd, args) {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stdout}${r.stderr}`);
    return r;
  }

  it('passes clean tracked files and finds staged/worktree violations with file:line', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-guard-repo-'));
    try {
      git(tmp, ['init', '-q']);
      git(tmp, ['config', 'user.email', 'tester@example.com']);
      git(tmp, ['config', 'user.name', 'Tester']);
      const clean = path.join(tmp, 'clean.md');
      fs.writeFileSync(clean, 'nothing to see here\n', 'utf8');
      git(tmp, ['add', 'clean.md']);

      const run = (argv) => {
        const out = [];
        const err = [];
        const code = main(argv, {
          root: tmp,
          log: (m) => out.push(String(m)),
          errorLog: (m) => err.push(String(m)),
        });
        return { code, out: out.join('\n'), err: err.join('\n') };
      };

      assert.equal(run([]).code, 0, 'clean tracked file passes');

      // Worktree violation (tracked path): default mode flags it,
      // --staged still sees the clean staged blob.
      fs.appendFileSync(clean, `contact ${badEmail} trailing-words-here\n`, 'utf8');
      const worktree = run([]);
      assert.equal(worktree.code, 1);
      assert.match(worktree.err, /clean\.md:2: email:/);
      assert.ok(worktree.err.includes(badEmail.split('@')[0] + '@'), 'the match itself may be shown');
      assert.ok(!worktree.err.includes('trailing-words-here'), 'never print more than the match');
      assert.equal(run(['--staged']).code, 0, 'staged blob is still clean');

      git(tmp, ['add', 'clean.md']);
      const staged = run(['--staged']);
      assert.equal(staged.code, 1);
      assert.match(staged.err, /clean\.md:2: email:/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('scanFiles aggregates findings across files', () => {
    const findings = scanFiles([
      { path: 'a.md', content: `${badEmail}\n` },
      { path: 'b.md', content: `ok ${ip(192, 0, 2, 1)}\n` },
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].file, 'a.md');
    assert.equal(findings[0].line, 1);
  });
});
