'use strict';
// Linter result formatting and scraping, shared byte-for-byte by the lint
// runners (headless lint.cjs, the Obsidian-CLI obsidian-lint.cjs) and by
// headless/lint-then-sync.cjs's injected-lint normalisation. Moved here
// from obsidian-linter/lint-shared.cjs in wave 3. Node builtins only (plus
// lib/vault-files.cjs for vault-relative error paths). Nothing here has
// side effects on require.
const path = require('node:path');
const { toVaultRel } = require('./vault-files.cjs');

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

// Human result formatting. `version` is the label after "Obsidian Linter "
// (e.g. a manifest version for lint.cjs, "<ver> (CLI)" for obsidian-lint.cjs).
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

// Scraping human linter output (kept for injected lint fakes in
// lint-then-sync tests; the real subprocess path uses lint.cjs --json).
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
  formatLintResult,
  parseLintOutput,
  normalizeLintError,
  normalizeLintResult,
};
