'use strict';
// Read the parts of a note the framework checks: its YAML frontmatter and
// its headings. Node builtins only.
//
// The frontmatter parser covers the YAML subset the Obsidian Linter
// writes: top-level `key: value` pairs whose values are plain or quoted
// scalars, inline lists (`[a, b]`), block lists (`  - item`), or block
// scalars (`|` / `>`). A nested mapping is kept as an opaque object (its
// keys are not checked). Anything else is reported as an error instead
// of guessed at: the Linter is the formatter, this is only a reader.

const KEY_RE = /^([A-Za-z0-9_][A-Za-z0-9_ .-]*?)\s*:(?:\s+(.*))?$/;

function unquote(raw, lineNo) {
  const s = raw.trim();
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new Error(`line ${lineNo}: unterminated double-quoted string`);
    try {
      return JSON.parse(s);
    } catch {
      throw new Error(`line ${lineNo}: unsupported escape in double-quoted string`);
    }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new Error(`line ${lineNo}: unterminated single-quoted string`);
    return s.slice(1, -1).replace(/''/g, "'");
  }
  // Plain scalar: drop a trailing comment (` #`), keep everything else as text.
  const hash = s.search(/\s#/);
  return (hash >= 0 ? s.slice(0, hash) : s).trim();
}

function splitInlineList(inner, lineNo) {
  const items = [];
  let cur = '';
  let quote = null;
  for (const ch of inner) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      items.push(cur);
      cur = '';
    } else if (ch === '[' || ch === ']' || ch === '{' || ch === '}') {
      throw new Error(`line ${lineNo}: nested flow collections are not supported`);
    } else {
      cur += ch;
    }
  }
  if (quote) throw new Error(`line ${lineNo}: unterminated string in inline list`);
  if (cur.trim() || items.length) items.push(cur);
  return items.map((item) => unquote(item, lineNo)).filter((item) => item !== '');
}

function parseScalarOrInline(raw, lineNo) {
  const s = raw.trim();
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) throw new Error(`line ${lineNo}: unterminated inline list`);
    return splitInlineList(s.slice(1, -1), lineNo);
  }
  if (s.startsWith('{')) throw new Error(`line ${lineNo}: inline mappings are not supported`);
  return unquote(s, lineNo);
}

const indentOf = (line) => line.length - line.trimStart().length;

// Parse frontmatter text (between the --- fences, without them).
// firstLineNo is the file line number of the first frontmatter line.
function parseFrontmatterText(text, firstLineNo = 2) {
  const lines = String(text).split('\n');
  const out = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const lineNo = firstLineNo + i;
    if (!line.trim() || line.trimStart().startsWith('#')) { i += 1; continue; }
    if (indentOf(line) > 0) throw new Error(`line ${lineNo}: unexpected indentation`);
    const m = line.match(KEY_RE);
    if (!m) throw new Error(`line ${lineNo}: expected "key: value"`);
    const key = m[1];
    if (Object.prototype.hasOwnProperty.call(out, key)) throw new Error(`line ${lineNo}: duplicate key "${key}"`);
    const rest = m[2] === undefined ? '' : m[2].trim();
    i += 1;
    if (rest === '|' || rest === '>' || /^[|>][+-]?$/.test(rest)) {
      const block = [];
      while (i < lines.length && (!lines[i].trim() || indentOf(lines[i]) > 0)) {
        block.push(lines[i].trim());
        i += 1;
      }
      out[key] = rest.startsWith('|') ? block.join('\n').trim() : block.join(' ').replace(/\s+/g, ' ').trim();
      continue;
    }
    if (rest !== '' && !rest.startsWith('#')) {
      out[key] = parseScalarOrInline(rest, lineNo);
      continue;
    }
    // Empty value: a block list, a nested mapping, or null.
    const children = [];
    while (i < lines.length && (!lines[i].trim() || indentOf(lines[i]) > 0 || /^-(\s|$)/.test(lines[i]))) {
      if (lines[i].trim()) children.push({ text: lines[i], lineNo: firstLineNo + i });
      i += 1;
    }
    if (children.length === 0) {
      out[key] = null;
    } else if (children.every((c) => /^\s*-(\s|$)/.test(c.text))) {
      out[key] = children.map((c) => parseScalarOrInline(c.text.trimStart().slice(1), c.lineNo));
    } else if (children.every((c) => indentOf(c.text) > 0 && !/^\s*-(\s|$)/.test(c.text))) {
      out[key] = { nested: true };
    } else {
      throw new Error(`line ${children[0].lineNo}: mixed list and mapping under "${key}"`);
    }
  }
  return out;
}

// Split a note into frontmatter and body and collect its headings.
// Returns { frontmatter, error, headings } where frontmatter is null when
// the note has none, and error is a message when it cannot be read.
function readNote(text) {
  const src = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const result = { frontmatter: null, error: null, headings: [] };
  let body = src;
  let bodyFirstLine = 1;
  if (src.startsWith('---\n') || src === '---') {
    const end = src.indexOf('\n---', 3);
    const endOk = end >= 0 && (src.length === end + 4 || src[end + 4] === '\n');
    if (!endOk) {
      result.error = 'frontmatter is not closed with ---';
      return result;
    }
    const fmText = src.slice(4, end + 1);
    try {
      result.frontmatter = parseFrontmatterText(fmText, 2);
    } catch (err) {
      result.error = `frontmatter: ${err.message}`;
    }
    body = src.slice(end + 4);
    bodyFirstLine = fmText.split('\n').length + 1;
  }
  let fence = null;
  body.split('\n').forEach((line, idx) => {
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = null;
      return;
    }
    if (fence) return;
    const h = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) result.headings.push({ level: h[1].length, text: h[2], line: bodyFirstLine + idx });
  });
  return result;
}

module.exports = {
  parseFrontmatterText,
  readNote,
};
