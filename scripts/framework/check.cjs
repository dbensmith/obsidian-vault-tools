'use strict';
// The framework checker: semantic checks of notes against a vault's
// framework config (see config.cjs). It never changes a note; the Obsidian
// Linter stays the only formatter.
//
// A note is in scope when it is a Markdown file inside one of the
// configured folders and matches no `ignore` pattern. For each one:
//   frontmatter      present and readable (note.cjs YAML subset)
//   type             equals the folder's `type`, when one is set
//   status           present, listed in `statuses`, allowed in the folder
//   field-value      a field with `values` holds only those values
//   field-format     a field with format "date" holds YYYY-MM-DD dates
//   link             a field with link: true points at an existing note
//   required-field   every matching rule's requireFields are non-empty
//   required-section every matching rule's requireSections are headings
//   stale            (warning) a matching stale entry's date field is
//                    older than its `days`
// Everything except `stale` is an error.
const fs = require('node:fs');
const path = require('node:path');
const { readNote } = require('./note.cjs');
const vaultFiles = require('../lib/vault-files.cjs');

const DAY_MS = 24 * 60 * 60 * 1000;

function globToRegExp(glob) {
  let re = '';
  const g = String(glob).replace(/\\/g, '/');
  for (let i = 0; i < g.length; i += 1) {
    const ch = g[i];
    if (ch === '*') {
      if (g[i + 1] === '*') {
        i += 1;
        if (g[i + 1] === '/') { i += 1; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

function folderOf(config, rel) {
  for (const f of config.folders) {
    if (rel.toLowerCase().startsWith(`${f.folder.toLowerCase()}/`)) return f;
  }
  return null;
}

function inScope(config, rel, ignoreRes) {
  if (!vaultFiles.isMarkdownPath(rel) || vaultFiles.isOutsideVaultRel(rel)) return null;
  const folder = folderOf(config, rel);
  if (!folder) return null;
  if (ignoreRes.some((re) => re.test(rel))) return null;
  return folder;
}

function selectorMatches(when, folder, status) {
  if (when.folders && !when.folders.includes(folder.folder)) return false;
  if (when.statuses && !when.statuses.includes(status)) return false;
  return true;
}

const asList = (value) => (Array.isArray(value) ? value : [value]);
const isEmpty = (value) => value === undefined || value === null
  || (typeof value === 'string' && value.trim() === '')
  || (Array.isArray(value) && value.length === 0);

// YYYY-MM-DD at the start of a value (an ISO timestamp also passes).
function parseDate(value) {
  const m = typeof value === 'string' && value.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(ms);
  if (d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
  return ms;
}

// Index of the vault's notes for link checks, built on first use.
function createNoteIndex(vaultDir, listNotes) {
  let index = null;
  return () => {
    if (index) return index;
    const byPath = new Set();
    const byName = new Set();
    for (const abs of listNotes(vaultDir)) {
      const rel = vaultFiles.toVaultRel(vaultDir, abs).toLowerCase();
      byPath.add(rel);
      byName.add(path.posix.basename(rel, '.md'));
    }
    index = { byPath, byName };
    return index;
  };
}

// Does a link value point at an existing note? Accepts [[wikilinks]]
// (with |alias and #heading), [text](relative/path.md), and bare names
// or vault-relative paths.
function linkResolves(value, noteRel, getIndex) {
  const s = String(value).trim();
  let target;
  let relativeTo = null;
  const wiki = s.match(/^\[\[([^\]]+)\]\]$/);
  const md = s.match(/^\[[^\]]*\]\(([^)]+)\)$/);
  if (wiki) target = wiki[1].split('|')[0].split('#')[0].trim();
  else if (md) {
    try { target = decodeURI(md[1].split('#')[0].trim()); } catch { return false; }
    relativeTo = path.posix.dirname(noteRel);
  } else target = s.split('#')[0].trim();
  if (!target) return false;
  const { byPath, byName } = getIndex();
  const withExt = /\.md$/i.test(target) ? target : `${target}.md`;
  if (relativeTo !== null) {
    const rel = path.posix.normalize(path.posix.join(relativeTo, withExt)).toLowerCase();
    return byPath.has(rel);
  }
  if (target.includes('/')) return byPath.has(path.posix.normalize(withExt.replace(/^\/+/, '')).toLowerCase());
  return byName.has(withExt.slice(0, -3).toLowerCase());
}

function checkNote({ rel, text, folder, config, getIndex, now }) {
  const findings = [];
  const add = (severity, rule, message) => findings.push({ file: rel, severity, rule, message });
  const note = readNote(text);
  if (note.error) { add('error', 'frontmatter', note.error); return findings; }
  if (!note.frontmatter) { add('error', 'frontmatter', 'note has no YAML frontmatter'); return findings; }
  const fm = note.frontmatter;

  if (folder.type !== null && fm.type !== folder.type) {
    add('error', 'type', `type is ${isEmpty(fm.type) ? 'missing' : `"${fm.type}"`}; notes in ${folder.folder}/ must be "${folder.type}"`);
  }

  const status = fm[config.statusField];
  let statusValue = null;
  if (isEmpty(status)) {
    add('error', 'status', `${config.statusField} is missing (allowed in ${folder.folder}/: ${folder.statuses.join(', ')})`);
  } else if (typeof status !== 'string') {
    add('error', 'status', `${config.statusField} must be a single value`);
  } else if (!config.statuses.includes(status)) {
    add('error', 'status', `${config.statusField} "${status}" is not one of: ${config.statuses.join(', ')}`);
  } else if (!folder.statuses.includes(status)) {
    add('error', 'status', `${config.statusField} "${status}" is not allowed in ${folder.folder}/ (allowed: ${folder.statuses.join(', ')})`);
    statusValue = status;
  } else statusValue = status;

  for (const [name, spec] of Object.entries(config.fields)) {
    if (isEmpty(fm[name])) continue;
    for (const item of asList(fm[name])) {
      if (typeof item !== 'string') { add('error', 'field-value', `${name} has an unsupported value`); continue; }
      if (spec.values && !spec.values.includes(item)) add('error', 'field-value', `${name} "${item}" is not one of: ${spec.values.join(', ')}`);
      if (spec.format === 'date' && parseDate(item) === null) add('error', 'field-format', `${name} "${item}" is not a YYYY-MM-DD date`);
      if (spec.link && !linkResolves(item, rel, getIndex)) add('error', 'link', `${name} "${item}" does not point at a note in this vault`);
    }
  }

  const headings = new Set(note.headings.map((h) => h.text.trim().toLowerCase()));
  for (const rule of config.rules) {
    if (!selectorMatches(rule.when, folder, statusValue)) continue;
    for (const name of rule.requireFields) {
      if (isEmpty(fm[name])) add('error', 'required-field', `${name} is required here (rules[${rule.index}])`);
    }
    for (const section of rule.requireSections) {
      if (!headings.has(section.trim().toLowerCase())) add('error', 'required-section', `section "${section}" is required here (rules[${rule.index}])`);
    }
  }

  for (const entry of config.stale) {
    if (!selectorMatches(entry.when, folder, statusValue)) continue;
    const ms = parseDate(Array.isArray(fm[entry.field]) ? fm[entry.field][0] : fm[entry.field]);
    if (ms === null) continue;
    const ageDays = Math.floor((now - ms) / DAY_MS);
    if (ageDays > entry.days) add('warning', 'stale', `${entry.field} is ${ageDays} days old (stale after ${entry.days})`);
  }
  return findings;
}

// Check the given note files (absolute paths) of one vault. Files outside
// the framework's scope are skipped silently. Returns
// { checked: [rel], findings: [{ file, severity, rule, message }] }.
function checkFiles(vaultDir, files, config, opts = {}) {
  const now = opts.now !== undefined ? opts.now : Date.now();
  const readFile = opts.readFile || ((abs) => fs.readFileSync(abs, 'utf8'));
  const getIndex = createNoteIndex(vaultDir, opts.listNotes || vaultFiles.collectVaultMd);
  const ignoreRes = config.ignore.map(globToRegExp);
  const checked = [];
  const findings = [];
  const seen = new Set();
  for (const abs of files) {
    const rel = vaultFiles.toVaultRel(vaultDir, abs);
    if (seen.has(rel.toLowerCase())) continue;
    seen.add(rel.toLowerCase());
    const folder = inScope(config, rel, ignoreRes);
    if (!folder) continue;
    let text;
    try { text = readFile(abs); } catch { continue; }
    checked.push(rel);
    findings.push(...checkNote({ rel, text, folder, config, getIndex, now }));
  }
  return { checked, findings };
}

function checkVault(vaultDir, config, opts = {}) {
  const listNotes = opts.listNotes || vaultFiles.collectVaultMd;
  return checkFiles(vaultDir, listNotes(vaultDir), config, { ...opts, listNotes });
}

function summarize(result) {
  const errors = result.findings.filter((f) => f.severity === 'error').length;
  return { checked: result.checked.length, errors, warnings: result.findings.length - errors };
}

// Human-readable findings, one per line, then a summary line.
function formatResult(result, { label = '' } = {}) {
  const prefix = label ? `${label} ` : '';
  const lines = result.findings.map((f) => `${prefix}${f.file}: ${f.severity} [${f.rule}] ${f.message}`);
  const s = summarize(result);
  lines.push(`${prefix}framework: ${s.checked} note(s) checked, ${s.errors} error(s), ${s.warnings} warning(s)`);
  return lines.join('\n');
}

module.exports = {
  checkFiles,
  checkNote,
  checkVault,
  formatResult,
  globToRegExp,
  linkResolves,
  parseDate,
  summarize,
};
