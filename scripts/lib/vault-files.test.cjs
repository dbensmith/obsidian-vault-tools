'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  isMarkdownPath, isHiddenRel, toVaultRel,
  collectVaultFiles, collectVaultMd, collectTargetFiles, collectChangedMdInVault,
} = require('./vault-files.cjs');
const { tmpDir, cleanupDir, writeNote } = require('./test-helpers.cjs');

describe('vault path predicates', () => {
  it('isMarkdownPath matches .md case-insensitively', () => {
    assert.equal(isMarkdownPath('a.md'), true);
    assert.equal(isMarkdownPath('a.MD'), true);
    assert.equal(isMarkdownPath('a.txt'), false);
    assert.equal(isMarkdownPath(''), false);
    assert.equal(isMarkdownPath(null), false);
  });

  it('isHiddenRel flags dot segments and node_modules', () => {
    assert.equal(isHiddenRel('sub/Note.md'), false);
    assert.equal(isHiddenRel('.obsidian/Note.md'), true);
    assert.equal(isHiddenRel('sub/.hidden.md'), true);
    assert.equal(isHiddenRel('node_modules/pkg/x.md'), true);
    assert.equal(isHiddenRel('sub\\Note.md'), false);
  });

  it('toVaultRel returns posix relative paths', () => {
    const vault = path.resolve('some vault');
    assert.equal(toVaultRel(vault, path.join(vault, 'sub', 'Note.md')), 'sub/Note.md');
  });
});

describe('vault file collection', () => {
  it('collectVaultMd skips hidden paths; collectVaultFiles with mdOnly:false keeps other files', () => {
    const root = tmpDir('vault-files-');
    try {
      const a = writeNote(root, 'A.md');
      writeNote(root, 'sub/B.md');
      writeNote(root, '.obsidian/Hidden.md');
      const txt = path.join(root, 'c.txt');
      fs.writeFileSync(txt, 'x', 'utf8');
      const mds = collectVaultMd(root).map((f) => path.relative(root, f));
      assert.deepEqual(mds, ['A.md', path.join('sub', 'B.md')].sort());
      assert.ok(collectVaultFiles(root, { mdOnly: false }).includes(txt));
      assert.ok(collectVaultMd(root).includes(a));
    } finally { cleanupDir(root); }
  });

  it('collectTargetFiles resolves cwd-first, falls back to vault-relative, and dedupes', () => {
    const root = tmpDir('vault-files-');
    try {
      const vault = path.join(root, 'vault');
      const cwd = path.join(root, 'cwd');
      fs.mkdirSync(vault, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      const inVault = writeNote(vault, 'Only.md');
      const inCwd = writeNote(cwd, 'Shared.md');
      writeNote(vault, 'Shared.md');
      assert.deepEqual(collectTargetFiles(vault, ['Only.md'], { cwd }), [inVault]);
      assert.deepEqual(collectTargetFiles(vault, ['Shared.md'], { cwd }), [inCwd], 'cwd wins over vault');
      assert.deepEqual(
        collectTargetFiles(vault, ['Only.md', 'Only.md', 'missing.md'], { cwd }),
        [inVault],
        'duplicates collapse, missing targets skipped',
      );
      assert.deepEqual(collectTargetFiles(vault, [], { cwd }), collectVaultFiles(vault, { mdOnly: false }));
    } finally { cleanupDir(root); }
  });

  it('collectChangedMdInVault without .git returns notes modified inside the window', () => {
    const root = tmpDir('vault-files-');
    try {
      const now = Date.now();
      writeNote(root, 'Fresh.md', '# Fresh\n', now);
      writeNote(root, 'Old.md', '# Old\n', now - 3600000);
      assert.deepEqual(
        collectChangedMdInVault(root, { windowMs: 60000 }).map((f) => path.basename(f)),
        ['Fresh.md'],
      );
    } finally { cleanupDir(root); }
  });
});
