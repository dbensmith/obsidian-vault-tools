#!/usr/bin/env node
'use strict';
// PII guard for this PUBLIC repo: scan tracked files (or, with --staged, the
// staged blobs) and fail with file:line, the matched rule, and no more than
// the matched text itself.
//
// Rules:
//   home-path        Windows or Unix home-directory paths whose user name is
//                    not a generic placeholder (user, runner, USERNAME,
//                    $USER, <name>).
//   email            Email addresses other than @example.com/@example.org
//                    and noreply@ senders.
//   onepassword-ref  1Password secret references whose vault/item segments
//                    are not angle-bracket placeholders (<...>) — in
//                    *.example* files only placeholder segments are allowed,
//                    and real-looking segments are flagged everywhere.
//                    Bare prefix checks (no segments) and dynamically built
//                    template-literal references are not matches.
//   onepassword-id   Standalone 26-character lower-case 1Password-style IDs
//                    ([a-z0-9]{26} as a whole token).
//   ipv4-address     IPv4 addresses other than the RFC 5737 documentation
//                    ranges (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24).
//   deny-list        Literals from the optional gitignored
//                    config/pii-guard.local.txt (one per line; see
//                    config/pii-guard.local.example.txt), matched
//                    case-insensitively.
//
// Third-party plugin bundles (scripts/obsidian-plugins/<id>/main.js and
// styles.css) are skipped for every rule except the deny list. Binary files
// are likewise scanned for the deny list only.
//
// Usage: node scripts/pii-guard.cjs [--staged] [--root <dir>]
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const DENY_LIST_FILE = path.join('config', 'pii-guard.local.txt');
const ALLOWED_HOME_NAMES = new Set(['user', 'runner', 'username']);
const DOCUMENTATION_V4_PREFIXES = [[192, 0, 2], [198, 51, 100], [203, 0, 113]];
const BUNDLE_RE = /^scripts\/obsidian-plugins\/[^/]+\/(main\.js|styles\.css)$/;

function usage() {
  return [
    'Usage: node scripts/pii-guard.cjs [--staged] [--root <dir>]',
    '',
    'Scan tracked files (git ls-files), or with --staged the staged blobs,',
    'for personal data: real home-directory paths, non-example email',
    'addresses, non-placeholder 1Password references, 26-character',
    '1Password-style IDs, non-documentation IPv4 addresses, and literals',
    'from config/pii-guard.local.txt when present. Exits 1 with',
    'file:line, rule, and the matched text only (never more).',
    'Third-party plugin bundles under scripts/obsidian-plugins/<id>/',
    '(main.js, styles.css) are scanned for the deny list only.',
  ].join('\n');
}

function parseArgs(argv = []) {
  const out = { staged: false, root: null, help: false };
  const args = [...argv];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--staged') out.staged = true;
    else if (a === '--root') {
      if (!args[i + 1]) throw new Error('--root requires a directory');
      out.root = String(args[++i]);
    } else if (a.startsWith('--root=')) {
      out.root = a.slice('--root='.length);
      if (!out.root) throw new Error('--root requires a directory');
    } else if (a === '--help' || a === '-h') out.help = true;
    else if (a.startsWith('-')) throw new Error(`unknown option: ${a}`);
    else throw new Error(`unexpected argument: ${a}`);
  }
  return out;
}
const parseCliArgs = parseArgs;

function normalizeRelPath(p) {
  return String(p || '').split(path.sep).join('/').replace(/\\/g, '/');
}

function isSkippedBundle(relPath) {
  return BUNDLE_RE.test(normalizeRelPath(relPath));
}

function loadDenyList(root, opts = {}) {
  if (Array.isArray(opts.denyList)) return opts.denyList.map(String).filter((s) => s.trim() !== '');
  const denyFile = opts.denyFile || path.join(root, DENY_LIST_FILE);
  let text;
  try {
    text = fs.readFileSync(denyFile, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    out.push(line);
  }
  return out;
}

function capMatch(match) {
  const text = String(match == null ? '' : match).replace(/[\r\n\t]+/g, ' ').trim();
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function isAllowedHomeName(name) {
  const n = String(name || '').replace(/[.,;:)\]]+$/, '');
  if (n === '<name>' || n === '$USER' || n === '${USER}') return true;
  return ALLOWED_HOME_NAMES.has(n.toLowerCase());
}

function isPlaceholderSegment(segment) {
  return /^<[^<>]+>$/.test(segment);
}

function isDynamicSegment(segment) {
  return segment.includes('$') || segment.includes('{') || segment.includes('}');
}

function isDocumentationIpv4(octets) {
  return DOCUMENTATION_V4_PREFIXES.some(([a, b, c]) => octets[0] === a && octets[1] === b && octets[2] === c);
}

function scanLine(line, relPath, lineNo, denyLower, findings) {
  const add = (rule, match) => findings.push({ file: relPath, line: lineNo, rule, match: capMatch(match) });

  // deny-list applies to every file, including skipped bundles.
  if (denyLower.length) {
    const lower = line.toLowerCase();
    for (const literal of denyLower) {
      const idx = lower.indexOf(literal);
      if (idx !== -1) add('deny-list', line.slice(idx, idx + literal.length));
    }
  }
  if (isSkippedBundle(relPath)) return;

  for (const m of line.matchAll(/\b[A-Za-z]:[\\/]Users[\\/]([^\s\\/"'`]+)/g)) {
    if (!isAllowedHomeName(m[1])) add('home-path', m[0]);
  }
  for (const m of line.matchAll(/(^|[\s"'`=:(,\[])(\/(?:home|Users)\/([^\s\/"'`]+))/g)) {
    if (!isAllowedHomeName(m[3])) add('home-path', m[2]);
  }
  for (const m of line.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
    const at = m[0].indexOf('@');
    const local = m[0].slice(0, at).toLowerCase();
    const domain = m[0].slice(at + 1).toLowerCase();
    if (domain === 'example.com' || domain === 'example.org' || local === 'noreply') continue;
    add('email', m[0]);
  }
  for (const m of line.matchAll(/op:\/\/([^\s\/"'`\\]+)\/([^\s\/"'`\\]+)/g)) {
    const [, vaultSegment, itemSegment] = m;
    if (isDynamicSegment(vaultSegment) || isDynamicSegment(itemSegment)) continue;
    if (!isPlaceholderSegment(vaultSegment) || !isPlaceholderSegment(itemSegment)) add('onepassword-ref', m[0]);
  }
  for (const m of line.matchAll(/(?<![A-Za-z0-9_])[a-z0-9]{26}(?![A-Za-z0-9_])/g)) {
    add('onepassword-id', m[0]);
  }
  for (const m of line.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
    const octets = m[0].split('.').map(Number);
    if (octets.some((o) => o > 255)) continue;
    if (isDocumentationIpv4(octets)) continue;
    add('ipv4-address', m[0]);
  }
}

function scanText(text, relPath, opts = {}) {
  const denyList = Array.isArray(opts.denyList) ? opts.denyList : [];
  const denyLower = denyList.map((s) => String(s).toLowerCase()).filter(Boolean);
  const file = normalizeRelPath(relPath);
  const findings = [];
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  lines.forEach((line, idx) => scanLine(line, file, idx + 1, denyLower, findings));
  return findings;
}

function scanContent(content, relPath, opts = {}) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content == null ? '' : content), 'utf8');
  const head = buf.subarray(0, 8192);
  const isBinary = head.includes(0);
  if (isBinary) {
    // Binary files: deny list only (as lossy text), everything else skipped.
    return scanText(buf.toString('latin1'), relPath, opts)
      .filter((f) => f.rule === 'deny-list');
  }
  void isBinary;
  return scanText(buf.toString('utf8'), relPath, opts);
}

function scanFiles(files, opts = {}) {
  const findings = [];
  for (const f of files || []) {
    findings.push(...scanContent(f.content, f.path, opts));
  }
  return findings;
}

function runGit(root, args, opts = {}) {
  const runner = opts.runGit || opts.gitRun || spawnSync;
  const r = runner('git', args, { cwd: root, timeout: opts.timeout || 60000, windowsHide: true });
  const result = r || {};
  return {
    status: result.error ? -1 : (result.status === undefined || result.status === null ? -1 : result.status),
    buffer: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(String(result.stdout || result.out || ''), 'utf8'),
    text: result.stdout !== undefined && !Buffer.isBuffer(result.stdout)
      ? String(result.stdout || '')
      : (Buffer.isBuffer(result.stdout) ? result.stdout.toString('utf8') : String(result.out || '')),
    error: result.error || null,
  };
}

// Read tracked worktree files (default) or staged blobs (--staged) from a
// git repo rooted at `root`. Injectable via opts.runGit for tests.
function collectTrackedFiles(root, opts = {}) {
  if (opts.staged) {
    const listed = runGit(root, ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACM'], opts);
    if (listed.error || listed.status !== 0) {
      throw new Error(`git diff --cached failed in ${root}: ${listed.text.trim().slice(0, 200) || (listed.error && listed.error.message) || 'unknown error'}`);
    }
    const names = listed.buffer.toString('utf8').split('\0').filter(Boolean);
    return names.map((name) => {
      const shown = runGit(root, ['show', `:${name}`], opts);
      if (shown.error || shown.status !== 0) {
        throw new Error(`git show :${name} failed: ${shown.text.trim().slice(0, 200) || 'unknown error'}`);
      }
      return { path: normalizeRelPath(name), content: shown.buffer };
    });
  }
  const listed = runGit(root, ['ls-files', '-z', '--cached'], opts);
  if (listed.error || listed.status !== 0) {
    throw new Error(`git ls-files failed in ${root}: ${listed.text.trim().slice(0, 200) || (listed.error && listed.error.message) || 'unknown error'}`);
  }
  const names = listed.buffer.toString('utf8').split('\0').filter(Boolean);
  const files = [];
  for (const name of names) {
    const rel = normalizeRelPath(name);
    try {
      files.push({ path: rel, content: fs.readFileSync(path.join(root, rel)) });
    } catch {
      // Tracked but deleted in the worktree: nothing to scan.
    }
  }
  return files;
}

function main(argv = process.argv.slice(2), opts = {}) {
  const log = opts.log || ((m) => console.log(m));
  const errorLog = opts.errorLog || ((m) => console.error(m));
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    errorLog(`${err && err.message ? err.message : String(err)}\n${usage()}`);
    return 2;
  }
  if (parsed.help) {
    log(usage());
    return 0;
  }
  const root = opts.root || parsed.root || REPO_ROOT;
  try {
    const denyList = loadDenyList(root, opts);
    const files = collectTrackedFiles(root, { staged: parsed.staged, runGit: opts.runGit });
    const findings = scanFiles(files, { denyList });
    for (const f of findings) {
      errorLog(`${f.file}:${f.line}: ${f.rule}: ${f.match}`);
    }
    if (findings.length) {
      errorLog(`pii-guard: ${findings.length} finding(s)${opts.staged || parsed.staged ? ' in staged files' : ''} — move/remove the matched text (only the match is shown above)`);
      return 1;
    }
    log(`pii-guard: no findings in ${files.length} file(s)${parsed.staged ? ' (staged)' : ''}`);
    return 0;
  } catch (err) {
    errorLog(err && err.message ? err.message : String(err));
    return 2;
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  REPO_ROOT,
  DENY_LIST_FILE,
  usage,
  parseArgs,
  parseCliArgs,
  normalizeRelPath,
  isSkippedBundle,
  loadDenyList,
  scanText,
  scanContent,
  scanFiles,
  collectTrackedFiles,
  main,
};
