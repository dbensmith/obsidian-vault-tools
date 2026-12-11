'use strict';
// Vault file collection for the linter runners (headless lint.cjs, the
// Obsidian-CLI obsidian-lint.cjs, and headless/lint-then-sync.cjs), moved
// here from obsidian-linter/lint-shared.cjs in wave 3. Built on lib/fs.cjs
// walkFiles: sorted output, unreadable subdirectories skipped instead of
// aborting the whole run. Node builtins only (plus lib/config, lib/fs,
// lib/process). Nothing here has side effects on require.
const fs = require('node:fs');
const path = require('node:path');

const configLib = require('./config.cjs');
const fsLib = require('./fs.cjs');
const processLib = require('./process.cjs');
const { extractHookFilePaths } = require('./hook-payload.cjs');

// ---------------------------------------------------------------------------------------------
// Small path helpers
// ---------------------------------------------------------------------------------------------
function isMarkdownPath(p) {
  return /\.md$/i.test(String(p || ''));
}

function isHiddenRel(rel) {
  return String(rel || '').split(/[\\/]+/).some((seg) => seg.startsWith('.') || seg === 'node_modules');
}

function toVaultRel(vaultDir, absPath) {
  return configLib.toPosixPath(path.relative(path.resolve(vaultDir), path.resolve(absPath)));
}

// The vault-relative guard shared by both linters: a vault-relative path
// is usable only when it is non-empty, stays inside the vault, and is
// not hidden. Anything else (escaping, absolute, hidden) is outside.
function isOutsideVaultRel(rel) {
  const s = String(rel || '');
  return !s || s.startsWith('..') || path.isAbsolute(s) || isHiddenRel(s);
}

// ---------------------------------------------------------------------------------------------
// Vault file walking / target collection
// ---------------------------------------------------------------------------------------------
function collectVaultFiles(dir, { mdOnly = true } = {}) {
  return fsLib.walkFiles(dir, { ext: mdOnly ? 'md' : null })
    .filter((abs) => !isHiddenRel(toVaultRel(dir, abs)));
}

function collectVaultMd(vaultDir) {
  return collectVaultFiles(vaultDir, { mdOnly: true });
}

// Resolve targets to absolute files, deduplicated. Relative targets resolve
// against cwd first (the documented mise-task behaviour: paths are relative
// to the current directory); when no such path exists, the vault-relative
// path is tried as a fallback. Directories expand to their files (sorted).
// Missing targets are skipped, as lint.cjs always did.
function collectTargetFiles(vaultDir, targets = [], { cwd = process.cwd() } = {}) {
  if (!targets || targets.length === 0) return collectVaultFiles(vaultDir, { mdOnly: false });
  const out = [];
  const seen = new Set();
  const add = (abs) => {
    const key = configLib.pathKey(abs);
    if (!seen.has(key)) { seen.add(key); out.push(abs); }
  };
  const addPath = (abs) => {
    let st;
    try { st = fs.statSync(abs); } catch { return; }
    if (st.isDirectory()) for (const f of collectVaultFiles(abs, { mdOnly: false })) add(f);
    else add(abs);
  };
  for (const t of targets) {
    const s = String(t);
    const fromCwd = path.isAbsolute(s) ? path.resolve(s) : path.resolve(cwd, s);
    if (fs.existsSync(fromCwd)) { addPath(fromCwd); continue; }
    if (!path.isAbsolute(s) && vaultDir) {
      const fromVault = path.resolve(vaultDir, s);
      if (fs.existsSync(fromVault)) addPath(fromVault);
    }
  }
  return out;
}

// The one mtime filter: keep files whose mtime is after sinceMs
// (strictly greater, or >= when inclusive). Unreadable files drop out.
// collectChangedMdInVault's fallback scans with inclusive at its cutoff;
// lint-then-sync selects strictly after its recorded run timestamp.
function filterFilesModifiedAfter(files, sinceMs, { inclusive = false } = {}) {
  return (files || []).filter((abs) => {
    try {
      const mtimeMs = fs.statSync(abs).mtimeMs;
      return inclusive ? mtimeMs >= sinceMs : mtimeMs > sinceMs;
    } catch { return false; }
  });
}

// Changed .md files in a vault: git porcelain when the vault is a repo,
// otherwise files modified within the recent window (mtime scan).
// opts: { windowMs = 120000, spawnSync }.
function collectChangedMdInVault(vaultDir, opts = {}) {
  const windowMs = opts.windowMs !== undefined ? opts.windowMs : 120000;
  const spawnSync = opts.spawnSync;
  if (fs.existsSync(path.join(vaultDir, '.git'))) {
    const r = processLib.runSync('git', ['-C', vaultDir, 'status', '--porcelain', '-uall'], {
      encoding: 'utf8',
      timeout: 15000,
      spawnSync,
    });
    if (r.status === 0) {
      const files = [];
      for (const rawLine of String(r.stdout || '').split(/\r?\n/)) {
        if (!rawLine || rawLine.length < 4) continue;
        const status = rawLine.slice(0, 2);
        if (status.includes('D')) continue;
        let rel = rawLine.slice(3).trim();
        if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
        if (rel.startsWith('"') && rel.endsWith('"')) {
          try { rel = JSON.parse(rel); } catch { rel = rel.slice(1, -1); }
        }
        if (!isMarkdownPath(rel)) continue;
        const abs = path.resolve(vaultDir, rel);
        try { if (fs.statSync(abs).isFile()) files.push(abs); } catch { /* gone */ }
      }
      return files;
    }
    // fall back to mtime scan
  }
  const cutoff = Date.now() - windowMs;
  return filterFilesModifiedAfter(collectVaultMd(vaultDir), cutoff, { inclusive: true });
}

// The shared --hook target resolution for both linters: given a parsed
// hook payload (see hook-payload.cjs parseHookPayloadText), resolve the
// one vault and its lint targets. Returns null when there is nothing to
// lint (no vault matches, or a sweep with no changed notes) — callers
// exit 0. opts: { payload, sweep, vaultArg, cfg, cwd }.
function resolveHookTargets({ payload = {}, sweep = false, vaultArg, cfg, cwd = process.cwd() } = {}) {
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const filePaths = extractHookFilePaths(p).filter(isMarkdownPath);
  if (filePaths.length && !sweep) {
    const absList = filePaths.map((fp) => path.resolve(cwd, fp));
    const vault = configLib.resolveVaultDir(vaultArg, cfg, { targetPath: absList[0], cwd });
    if (!vault) return null;
    return { vault, targets: absList };
  }
  // Stop sweep or a tool without direct file paths: lint changed .md
  // files if cwd (or --vault) is inside a configured vault.
  const cwdCandidate = p.cwd || cwd;
  const vault = configLib.resolveVaultDir(vaultArg, cfg, { cwd: cwdCandidate });
  if (!vault) return null;
  const targets = collectChangedMdInVault(vault);
  if (targets.length === 0) return null;
  return { vault, targets };
}

module.exports = {
  isMarkdownPath,
  isHiddenRel,
  toVaultRel,
  isOutsideVaultRel,
  collectVaultFiles,
  collectVaultMd,
  collectTargetFiles,
  filterFilesModifiedAfter,
  collectChangedMdInVault,
  resolveHookTargets,
};
