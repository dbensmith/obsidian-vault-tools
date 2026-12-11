'use strict';
// Shared file/JSON IO: tolerant-exists helpers where callers may fall back,
// strict parsing where malformed user data must never be silently replaced
// (SETUP-5), atomic writes (same-directory temp + rename), and one sorted
// tree walker. Node builtins only.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// The one error-to-string helper (cli.cjs's errorText, moved here so every
// lib module can import it without a cycle): message when present, else
// String(err).
function errorText(err) {
  return err && err.message ? String(err.message) : String(err);
}

// File text, or null when unreadable for any reason (writers.cjs variant).
function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

// 2-space JSON with a trailing newline: the serializer every writer in this
// repo already agreed on.
function serializeJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// Hex SHA-256 of string/Buffer data, or null for null/undefined input: an
// unreadable lockfile must fail a stamp comparison closed instead of
// throwing (the setup-machine linter-deps stamp).
function sha256Hex(data) {
  if (data === null || data === undefined) return null;
  return crypto.createHash('sha256').update(data).digest('hex');
}

// Non-throwing JSON probe (writers.cjs readJsonInfo shape, kept canonical):
// { exists, text, parsed, parseError }. An unreadable file reports
// exists:false; an existing but malformed file reports parseError.
function tryReadJson(file) {
  const text = readText(file);
  if (text === null) return { exists: false, text: null, parsed: null, parseError: null };
  try {
    return { exists: true, text, parsed: JSON.parse(text), parseError: null };
  } catch (err) {
    return { exists: true, text, parsed: null, parseError: errorText(err) };
  }
}

// Parse a JSON file, distinguishing missing from malformed:
//   - missing (ENOENT): return opts.fallback when the caller supplied the
//     option (any value, including null/undefined); otherwise throw.
//   - malformed: ALWAYS throw a clear error naming the file (labelled by
//     opts.label, default the file path). A fallback never rescues
//     malformed user data -- that silent replacement is the SETUP-5 drift
//     being retired; callers that must tolerate corruption use tryReadJson.
function readJson(file, opts = {}) {
  const label = opts.label || String(file);
  const hasFallback = Object.prototype.hasOwnProperty.call(opts, 'fallback');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT' && hasFallback) return opts.fallback;
    throw new Error(`Cannot read JSON file ${label}: ${errorText(err)}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Cannot parse JSON in ${label}: ${errorText(err)}`);
  }
}

// Atomic write: temp file in the same directory, then rename over the
// destination (lint-then-sync saveState scheme). Creates parent dirs.
// Note the rename replaces the destination entry itself, so a symlink at
// `file` is replaced rather than written through. Returns the resolved
// destination path; the temp file is removed on failure.
function writeAtomic(file, data) {
  const dest = path.resolve(String(file));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, dest);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  return dest;
}

// Write JSON only when its serialized bytes differ from what is on disk.
// Returns 'unchanged' | 'changed'; with { check: true } a would-change
// (including a missing file) reports 'drift' and nothing is written.
// Comparison is bytewise (ensureBytes semantics): callers that must refuse
// to overwrite malformed user settings probe tryReadJson first (writers).
function writeJsonIfChanged(file, value, opts = {}) {
  const desired = serializeJson(value);
  if (readText(file) === desired) return 'unchanged';
  if (opts.check) return 'drift';
  writeAtomic(file, desired);
  return 'changed';
}

// writeJsonIfChanged for text/Buffer payloads (systemd units, generated
// plugin files); same 'unchanged' | 'changed' | 'drift' contract.
function writeTextIfChanged(file, content, opts = {}) {
  const desired = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  let existing = null;
  try { existing = fs.readFileSync(file); } catch { existing = null; }
  if (existing && existing.equals(desired)) return 'unchanged';
  if (opts.check) return 'drift';
  writeAtomic(file, desired);
  return 'changed';
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Sorted absolute paths of regular files under dir (symlinks are not
// followed, matching every existing walker here). opts.ext is one
// extension ('md' or '.md', case-insensitive) or an array of them; null
// accepts every file. Dot directories are skipped unless
// { skipDotDirs: false } (dot FILES are still collected; vault callers
// filter hidden rel paths themselves); { skipDirs: [...] } replaces the default extra
// skip list ['node_modules']. Unreadable directories (including a missing
// root) are skipped, never thrown: a sweep must not die on one bad subdir.
function walkFiles(dir, opts = {}) {
  const root = path.resolve(String(dir));
  let exts = null;
  if (opts.ext !== null && opts.ext !== undefined) {
    const list = Array.isArray(opts.ext) ? opts.ext : [opts.ext];
    exts = list.map((e) => {
      const s = String(e).toLowerCase();
      return s.startsWith('.') ? s : `.${s}`;
    });
  }
  const skipDotDirs = opts.skipDotDirs !== false;
  const skipDirs = new Set(opts.skipDirs || ['node_modules']);
  const out = [];
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareStrings(a.name, b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (skipDotDirs && entry.name.startsWith('.')) continue;
        if (skipDirs.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) {
        if (exts && !exts.includes(path.extname(entry.name).toLowerCase())) continue;
        out.push(full);
      }
    }
  };
  walk(root);
  out.sort(compareStrings);
  return out;
}

module.exports = {
  errorText,
  readText,
  readJson,
  tryReadJson,
  serializeJson,
  sha256Hex,
  compareStrings,
  writeAtomic,
  writeJsonIfChanged,
  writeTextIfChanged,
  walkFiles,
};
