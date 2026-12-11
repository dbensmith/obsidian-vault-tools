'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  isMarkdownPath, isHiddenRel, toVaultRel, isOutsideVaultRel,
  collectVaultFiles, collectVaultMd, collectTargetFiles,
  filterFilesModifiedAfter, collectChangedMdInVault, resolveHookTargets,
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

  it('isOutsideVaultRel flags empty, escaping, absolute, and hidden relatives', () => {
    assert.equal(isOutsideVaultRel('sub/Note.md'), false);
    assert.equal(isOutsideVaultRel('Note.md'), false);
    assert.equal(isOutsideVaultRel(''), true);
    assert.equal(isOutsideVaultRel(null), true);
    assert.equal(isOutsideVaultRel('../Outside.md'), true);
    assert.equal(isOutsideVaultRel('..\\Outside.md'), true);
    assert.equal(isOutsideVaultRel('.obsidian/Note.md'), true);
    assert.equal(isOutsideVaultRel(path.resolve('abs.md')), true);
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

  it('filterFilesModifiedAfter is strict by default and inclusive on request', () => {
    const root = tmpDir('vault-files-');
    try {
      const t0 = 1700000000000;
      const at = writeNote(root, 'At.md', '# At\n', t0);
      const after = writeNote(root, 'After.md', '# After\n', t0 + 1000);
      const before = writeNote(root, 'Before.md', '# Before\n', t0 - 1000);
      assert.deepEqual(filterFilesModifiedAfter([before, at, after], t0), [after]);
      assert.deepEqual(filterFilesModifiedAfter([before, at, after], t0, { inclusive: true }), [at, after]);
      assert.deepEqual(filterFilesModifiedAfter([path.join(root, 'missing.md')], t0), []);
    } finally { cleanupDir(root); }
  });

  it('resolveHookTargets resolves payload paths in their vault, sweeps by cwd, and returns null outside', () => {
    const root = tmpDir('vault-files-');
    try {
      const vault = path.join(root, 'vault');
      fs.mkdirSync(vault, { recursive: true });
      const note = writeNote(vault, 'Hook.md');
      const cfg = { vaults: [{ folder: 'Notes', remoteVault: 'Notes', path: vault }] };

      const direct = resolveHookTargets({
        payload: { tool_input: { file_path: note } }, vaultArg: null, cfg, cwd: root,
      });
      assert.equal(direct.vault, vault);
      assert.deepEqual(direct.targets, [note]);

      const swept = resolveHookTargets({
        payload: { cwd: vault }, sweep: true, vaultArg: null, cfg, cwd: root,
      });
      assert.equal(swept.vault, vault);
      assert.deepEqual(swept.targets.map((f) => path.basename(f)), ['Hook.md']);

      assert.equal(resolveHookTargets({
        payload: { tool_input: { file_path: path.join(root, 'elsewhere.md') } },
        vaultArg: null, cfg, cwd: root,
      }), null);
      assert.equal(resolveHookTargets({
        payload: { cwd: root }, sweep: true, vaultArg: null, cfg, cwd: root,
      }), null);
    } finally { cleanupDir(root); }
  });
});
