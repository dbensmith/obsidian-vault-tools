'use strict';
// The one writer for JSON files setup shares with Obsidian inside a vault's
// .obsidian/ (app.json, community-plugins.json): only the keys this tool
// owns change. Node builtins and lib/fs.cjs only.
const fs = require('node:fs');
const util = require('node:util');
const fsLib = require('./fs.cjs');

// Managed JSON: update only the keys the caller owns inside a JSON file
// somebody else also writes (a vault's app.json / community-plugins.json,
// rewritten by Obsidian itself), never clobbering unrelated settings.
// applyManagedJson(file, desired, opts) is the one writer for that job:
//
//   - Missing file: the existing value is {} for an object `desired`, []
//     for an array one (a scalar desired replaces unconditionally).
//   - Malformed JSON, an unreadable file, or an existing value whose
//     top-level shape does not match `desired`'s: throw, naming the file,
//     and leave the bytes untouched (fail closed, as readJson and the
//     former deploy-local merge did). opts.expected overrides the shape
//     wording ("expected a JSON object" / "expected a JSON array").
//   - Merge: plain objects merge recursively with `desired` winning the
//     keys it sets and every other key kept in its original order (new
//     keys append in `desired` order). Arrays and scalars in `desired`
//     replace the existing value, unless opts.arrayMode is 'union', in
//     which case an array keeps its existing entries (order and
//     duplicates) and gains the `desired` entries not already present
//     (by deep equality) -- the community-plugins.json id union.
//   - Comparison is by value (util.isDeepStrictEqual): a value-equal file
//     is status 'ok' and its bytes are not touched, whatever their key
//     order, indent, or trailing newline.
//   - When writing, the existing file's style is kept: indent (2 or 4
//     spaces, or a tab; default 2) and trailing newline present/absent
//     (default absent, which is Obsidian's own format). The write itself
//     is the atomic fsLib.writeAtomic.
//   - Returns { status, file, differingKeys, merged, exists } with status
//     'ok' (value-equal, nothing written), 'changed' (written), or, with
//     { check: true }, 'drift' (nothing written). differingKeys names the
//     top-level keys whose merged value differs from the existing one
//     (for a top-level array: the entries present in the merged value but
//     not the existing one, e.g. the plugin ids a union would add).

function isPlainManagedObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneManagedValue(value) {
  if (Array.isArray(value)) return value.map(cloneManagedValue);
  if (isPlainManagedObject(value)) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = cloneManagedValue(entry);
    return out;
  }
  return value;
}

function managedArrayMode(opts = {}) {
  const mode = opts.arrayMode === undefined ? 'replace' : opts.arrayMode;
  if (mode !== 'replace' && mode !== 'union') {
    throw new Error(`Unknown managed JSON arrayMode: ${String(mode)} (expected 'replace' or 'union')`);
  }
  return mode;
}

function mergeManagedValue(existing, desired, arrayMode) {
  if (isPlainManagedObject(existing) && isPlainManagedObject(desired)) {
    const out = {};
    for (const key of Object.keys(existing)) {
      out[key] = Object.prototype.hasOwnProperty.call(desired, key)
        ? mergeManagedValue(existing[key], desired[key], arrayMode)
        : cloneManagedValue(existing[key]);
    }
    for (const key of Object.keys(desired)) {
      if (!Object.prototype.hasOwnProperty.call(existing, key)) {
        out[key] = cloneManagedValue(desired[key]);
      }
    }
    return out;
  }
  if (Array.isArray(existing) && Array.isArray(desired)) {
    if (arrayMode !== 'union') return cloneManagedValue(desired);
    const out = existing.map(cloneManagedValue);
    for (const item of desired) {
      if (!out.some((entry) => util.isDeepStrictEqual(entry, item))) {
        out.push(cloneManagedValue(item));
      }
    }
    return out;
  }
  return cloneManagedValue(desired);
}

// The pure merge behind applyManagedJson (exported for tests): opts are
// { arrayMode } as above. An undefined existing value is the missing-file
// default for `desired`'s type.
function mergeManagedJson(existing, desired, opts = {}) {
  const fallback = Array.isArray(desired) ? [] : isPlainManagedObject(desired) ? {} : null;
  return mergeManagedValue(existing === undefined ? fallback : existing, desired, managedArrayMode(opts));
}

function managedDifferingKeys(existing, merged) {
  if (isPlainManagedObject(existing) && isPlainManagedObject(merged)) {
    const keys = [];
    for (const key of Object.keys(merged)) {
      if (!Object.prototype.hasOwnProperty.call(existing, key)
        || !util.isDeepStrictEqual(existing[key], merged[key])) {
        keys.push(key);
      }
    }
    for (const key of Object.keys(existing)) {
      if (!Object.prototype.hasOwnProperty.call(merged, key)) keys.push(key);
    }
    return keys;
  }
  if (Array.isArray(existing) && Array.isArray(merged)) {
    return merged
      .filter((item) => !existing.some((entry) => util.isDeepStrictEqual(entry, item)))
      .map(cloneManagedValue);
  }
  // A scalar top level has no keys to name; the status carries the drift.
  return [];
}

// Indent/trailing-newline style of an existing JSON text: the smallest
// line indent in the text (a tab anywhere means tab indent; otherwise
// 2 or 4 spaces; anything else, or no indented line, defaults to 2), and
// whether the text ends with a newline.
function detectJsonStyle(text) {
  const s = typeof text === 'string' ? text : '';
  let indent = 2;
  let minSpaces = null;
  let sawTab = false;
  for (const match of s.matchAll(/\n([ \t]+)(?=\S)/g)) {
    if (match[1].startsWith('\t')) sawTab = true;
    else if (minSpaces === null || match[1].length < minSpaces) minSpaces = match[1].length;
  }
  if (sawTab) indent = '\t';
  else if (minSpaces === 4) indent = 4;
  return { indent, trailingNewline: s.endsWith('\n') };
}

// Serialize a managed value in a detected (or default) style: the given
// indent (2, 4, or '\t') and a trailing newline only when requested.
// Unlike serializeJson (this repo's own files), the managed default is
// NO trailing newline, Obsidian's own format.
function serializeManagedJson(value, style = {}) {
  const indent = style.indent === undefined ? 2 : style.indent;
  const body = JSON.stringify(value, null, indent);
  return style.trailingNewline ? `${body}\n` : body;
}

function applyManagedJson(file, desired, opts = {}) {
  const arrayMode = managedArrayMode(opts);
  const label = opts.label || String(file);
  let text = null;
  let exists = false;
  try {
    text = fs.readFileSync(file, 'utf8');
    exists = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw new Error(`Cannot read JSON file ${label}: ${fsLib.errorText(err)}`);
    }
  }
  let existing = Array.isArray(desired) ? [] : isPlainManagedObject(desired) ? {} : null;
  if (exists) {
    try {
      existing = JSON.parse(text);
    } catch (err) {
      throw new Error(`Cannot parse JSON in ${label}: ${fsLib.errorText(err)}`);
    }
    if (Array.isArray(desired) && !Array.isArray(existing)) {
      throw new Error(`Cannot merge ${label}: expected ${opts.expected || 'a JSON array'}`);
    }
    if (isPlainManagedObject(desired) && !isPlainManagedObject(existing)) {
      throw new Error(`Cannot merge ${label}: expected ${opts.expected || 'a JSON object'}`);
    }
  }
  const merged = mergeManagedValue(existing, desired, arrayMode);
  if (exists && util.isDeepStrictEqual(existing, merged)) {
    return { status: 'ok', file: String(file), differingKeys: [], merged, exists: true };
  }
  const differingKeys = managedDifferingKeys(existing, merged);
  if (opts.check) {
    return { status: 'drift', file: String(file), differingKeys, merged, exists };
  }
  const style = exists
    ? detectJsonStyle(text)
    : { indent: 2, trailingNewline: false };
  fsLib.writeAtomic(file, serializeManagedJson(merged, style));
  return { status: 'changed', file: String(file), differingKeys, merged, exists };
}

module.exports = {
  applyManagedJson,
  mergeManagedJson,
  detectJsonStyle,
  serializeManagedJson,
};
