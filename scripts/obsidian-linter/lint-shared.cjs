'use strict';
// Pure helpers shared by the three lint runners: lint.cjs (headless),
// obsidian-lint.cjs (Obsidian CLI) and headless/lint-then-sync.cjs.
//
// Nothing here has side effects on require. That matters: lint.cjs loads
// npm deps (and exits when they are missing) and installs fake browser
// globals at require time, so it must never be required just for a helper
// (formerly obsidian-lint.cjs required it for lineDiff and the --hook
// helpers, which could exit the CLI backend mid-print).
//
// TODO(lib): move the lint-result/vault-files pieces to scripts/lib/
// (lint-result.cjs for lineDiff / formatLintResult / parseLintOutput,
// vault-files.cjs for the collectors) once the shared library gains them.
// Wave 1 deliberately excluded those modules, so they stay lint-area-owned
// here in wave 2; see .handoff/dry/wave2-lint.md "Library requests".
// (Hook payload extraction already delegates to lib/hook-payload.cjs.)
const fs = require('node:fs');
const path = require('node:path');

const configLib = require('../lib/config.cjs');
const fsLib = require('../lib/fs.cjs');
const processLib = require('../lib/process.cjs');

// ---------------------------------------------------------------------------------------------
// Small path / diff helpers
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

// Small LCS line diff for --diff (notes are small; no dependency needed).
function lineDiff(a, b) {
  const x = a.split('\n');
  const y = b.split('\n');
  const n = x.length;
  const m = y.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push(`  ${i + 1}- ${x[i++]}`); else out.push(`  ${i + 1}+ ${y[j++]}`);
  }
  while (i < n) out.push(`  ${i + 1}- ${x[i++]}`);
  while (j < m) out.push(`  ${n}+ ${y[j++]}`);
  return out.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Vault file walking / target collection (built on lib/fs walkFiles: sorted,
// unreadable subdirectories skipped instead of aborting the whole run).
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

// Changed .md files in a vault: git porcelain when the vault is a repo,
// otherwise files modified within the recent window (mtime scan).
function collectChangedMdInVault(vaultDir, recentWindowMs = 120000, opts = {}) {
  const windowMs = recentWindowMs && typeof recentWindowMs === 'object'
    ? (recentWindowMs.windowMs ?? 120000)
    : recentWindowMs;
  const spawnSync = (recentWindowMs && typeof recentWindowMs === 'object' && recentWindowMs.spawnSync) || opts.spawnSync;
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
  return collectVaultMd(vaultDir).filter((abs) => {
    try { return fs.statSync(abs).mtimeMs >= cutoff; } catch { return false; }
  });
}

// ---------------------------------------------------------------------------------------------
// Human result formatting, shared byte-for-byte by both linter backends.
// `version` is the label after "Obsidian Linter " (e.g. a manifest version
// for lint.cjs, "<ver> (CLI)" for obsidian-lint.cjs).
// ---------------------------------------------------------------------------------------------
function formatLintResult({
  considered = 0,
  changed = [],
  errors = [],
  version = '',
  check = false,
  quiet = false,
  hook = false,
  prefix = '',
  diff = false,
  diffs = null,
  log = console.log,
  errorLog = console.error,
} = {}) {
  const verb = check ? 'would change' : 'changed';
  if (diff && diffs) {
    for (const rel of changed) {
      const d = diffs[rel];
      if (d && d.before !== undefined && d.after !== undefined) {
        log(`--- ${prefix}${rel}\n${lineDiff(String(d.before).replace(/\r\n/g, '\n'), d.after)}`);
      }
    }
  }
  if (!quiet || changed.length) {
    for (const c of changed) log(`${verb}: ${prefix}${c}`);
    if (!quiet) log(`Obsidian Linter ${version}: ${prefix}${considered} file(s) checked, ${changed.length} ${verb}, ${errors.length} error(s).`);
  }
  if (errors.length) {
    const lines = errors.map((e) => {
      if (typeof e === 'string') return e;
      if (e && e.path) return `${e.path}: ${e.message || 'could not be linted'}`;
      return String((e && (e.message || e.error)) || e);
    });
    errorLog(`${hook ? 'Obsidian Linter could not lint this note; fix it:\n' : ''}${lines.map((e) => `obsidian-linter: ${e}`).join('\n')}`);
  }
}

// ---------------------------------------------------------------------------------------------
// --hook payload file extraction (all .md paths, not just the first).
// Built on lib/hook-payload.cjs normalizePayload (claude/post-edit view).
// TODO(lib): lib/hook-payload has no plural extractHookFilePaths: its
// claude branch picks tool_input||toolInput and the first non-empty field,
// so a payload carrying distinct paths under both keys (or direct
// filePaths alongside tool_input) needs the second view merged here.
// ---------------------------------------------------------------------------
const { normalizePayload } = require('../lib/hook-payload.cjs');

function extractHookFilePaths(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const out = [];
  const addAll = (list) => {
    for (const v of list || []) {
      const s = String(v).trim();
      if (s && !out.includes(s)) out.push(s);
    }
  };
  addAll(normalizePayload(payload, 'claude', 'post-edit').filePaths);
  if (payload.tool_input && payload.toolInput) {
    addAll(normalizePayload({ ...payload, tool_input: payload.toolInput }, 'claude', 'post-edit').filePaths);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Scraping human linter output (kept for injected lint fakes in
// lint-then-sync tests; the real subprocess path uses lint.cjs --json).
// ---------------------------------------------------------------------------------------------
function parseLintOutput(text) {
  const changed = [];
  const errors = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const changedMatch = line.match(/^(?:changed|would change):\s*(.+)$/);
    if (changedMatch) {
      changed.push(changedMatch[1].trim());
      continue;
    }
    if (line.startsWith('obsidian-linter:')) {
      const rest = line.slice('obsidian-linter:'.length).trim();
      const m = rest.match(/^(.+?):\s+(.*)$/);
      if (m) errors.push({ path: m[1].trim(), message: m[2].trim() });
      else if (rest) errors.push({ path: null, message: rest });
    }
  }
  return { changed, errors };
}

function normalizeLintError(raw, vaultPath) {
  if (raw && typeof raw === 'object') {
    let p = raw.path || raw.file || raw.relPath || null;
    if (p && vaultPath && path.isAbsolute(String(p))) p = toVaultRel(vaultPath, String(p));
    return {
      path: p ? String(p) : null,
      message: String(raw.message || raw.error || raw.details || 'could not be linted'),
    };
  }
  const s = String(raw || '').trim();
  const parsed = parseLintOutput(s.startsWith('obsidian-linter:') ? s : `obsidian-linter: ${s}`);
  if (parsed.errors.length) return normalizeLintError(parsed.errors[0], vaultPath);
  const m = s.match(/^(.+?):\s+(.*)$/);
  if (m && /\.md$/i.test(m[1].trim())) return { path: m[1].trim(), message: m[2].trim() };
  return { path: null, message: s || 'could not be linted' };
}

function normalizeLintResult(raw, vaultPath) {
  if (raw === null || raw === undefined) return { status: 0, out: '', errors: [], changed: [] };
  if (typeof raw === 'number') return { status: raw, out: '', errors: [], changed: [] };
  if (typeof raw === 'string') {
    return { status: 0, out: raw, errors: [], changed: parseLintOutput(raw).changed };
  }
  const status = raw.status ?? raw.exitCode ?? raw.code ?? (raw.error ? 2 : 0);
  const out = (typeof raw.out === 'string' && raw.out !== '')
    ? raw.out
    : `${raw.stdout || ''}${raw.stderr || ''}`.trim();
  const parsed = parseLintOutput(out);
  let errors = [];
  const rawErrors = raw.errors || null;
  if (Array.isArray(rawErrors) && rawErrors.length) {
    errors = rawErrors.map((e) => normalizeLintError(e, vaultPath));
  } else if (parsed.errors.length) {
    errors = parsed.errors.map((e) => normalizeLintError(e, vaultPath));
  } else if (status === 2) {
    if (raw.error) {
      errors = [{ path: null, message: String(raw.error.message || raw.error) }];
    } else {
      const firstLine = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      errors = [{ path: null, message: firstLine || 'linter failed' }];
    }
  }
  return { status, out, errors, changed: parsed.changed };
}

module.exports = {
  lineDiff,
  isMarkdownPath,
  isHiddenRel,
  toVaultRel,
  collectVaultFiles,
  collectVaultMd,
  collectTargetFiles,
  collectChangedMdInVault,
  extractHookFilePaths,
  formatLintResult,
  parseLintOutput,
  normalizeLintError,
  normalizeLintResult,
};
