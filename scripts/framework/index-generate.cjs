#!/usr/bin/env node
'use strict';
// Generate the `## Files` list in each configured folder's index.md from
// note frontmatter, so folder indexes are never hand-maintained. The
// generator owns exactly one region of each index, delimited by:
//
//   <!-- generated-index:start -->
//   <!-- generated-index:end -->
//
// Everything outside the markers (the folder definition, the Bases status
// views) is left untouched. A folder index without markers is bootstrapped
// on first run: the content after its `## Files` heading is the legacy
// hand-maintained list and is replaced by the marked region (the Files
// section is conventionally last). A missing index.md is created as a
// `## Files` skeleton. Malformed markers (a start without its end, or
// duplicates) are an error; nothing is guessed at.
//
// Entries come from frontmatter (title, status, outcome, description) via
// the framework note reader. A note that cannot be read still gets a
// bullet: title falls back to its first heading, then its file name, and
// the status/description parts are omitted when absent. Notes are listed
// from the vault's framework config scope: configured folders, honoring
// `ignore` globs, never dot-paths and never an index.md. Each index lists
// its immediate notes plus its immediate subfolders (linked as `name/`,
// with the recursive in-scope note count). Every subfolder holding
// in-scope notes gets its own generated index, recursively; subfolders
// with none (empty, media-only, or ignored) are skipped entirely.
// Sorted by title, case-insensitively, then by path.
//
// The root index.md gets the same treatment for its folders: the
// `## Subdirectories` bullet list is generated from the configured
// folders (alphabetical, with each folder's config `description` when
// present), between the same markers. Bootstrap replaces the legacy
// list under that heading up to the next `## ` heading; a missing root
// index is created as a minimal OKF skeleton. Everything else in the
// root index (intro prose, Bases views, operations links) is preserved.
//
// Usage:
//   node index-generate.cjs [--vault <dir|name>] [--all] [--check]
// Exit codes: 0 ok (and, with --check, nothing stale), 1 stale (--check
// only), 2 usage error, unknown vault, or an invalid/malformed target.
const fs = require('node:fs');
const path = require('node:path');
const configLib = require('../lib/config.cjs');
const cliLib = require('../lib/cli.cjs');
const vaultFiles = require('../lib/vault-files.cjs');
const frameworkConfig = require('./config.cjs');
const check = require('./check.cjs');
const { readNote } = require('./note.cjs');

const START_MARKER = '<!-- generated-index:start -->';
const END_MARKER = '<!-- generated-index:end -->';
const EMPTY_TEXT = 'None yet.';

const USAGE = [
  'Usage: node index-generate.cjs [--vault <dir|name>] [--all] [--check]',
  'Regenerate the generated-index region of every configured folder index',
  'from note frontmatter.',
  '  --all    run in every configured vault that has a framework config',
  '  --check  write nothing; exit 1 when any index would change',
].join('\n');

const collapseWs = (value) => String(value).replace(/\s+/g, ' ').trim();
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// One index bullet for a note: `- [Title](rel.md) (status, outcome) - description`.
// The parenthetical and the description are omitted when the note has no
// status/outcome/description to show.
function entryLine(entry) {
  const title = collapseWs(entry.title).replace(/\[/g, '\\[').replace(/\]/g, '\\]');
  const target = entry.rel.replace(/ /g, '%20');
  let line = `- [${title}](${target})`;
  if (entry.statusLabel) line += ` (${entry.statusLabel})`;
  if (entry.description) line += ` - ${entry.description}`;
  return line;
}

function renderEntries(entries) {
  return entries.length ? entries.map(entryLine) : [EMPTY_TEXT];
}

function folderOf(config, rel) {
  for (const f of config.folders) {
    if (rel.toLowerCase().startsWith(`${f.folder.toLowerCase()}/`)) return f;
  }
  return null;
}

function prettyFolder(folder) {
  // 'how-to-guides' -> 'How-to guides'; 'media-room' -> 'Media room'.
  const parts = String(folder).split('/').pop().split(/[-_]+/).filter(Boolean);
  const joined = parts.length > 2
    ? `${parts.slice(0, -1).join('-')} ${parts[parts.length - 1]}`
    : parts.join(' ');
  return joined ? joined.charAt(0).toUpperCase() + joined.slice(1) : folder;
}

// Every in-scope note under one configured folder, at any depth, parsed
// once: { rel (vault-relative), title, statusLabel, description }.
function collectFolderNotes(vaultDir, config, folderSpec, opts = {}) {
  const readFile = opts.readFile || ((abs) => fs.readFileSync(abs, 'utf8'));
  const listNotes = opts.listNotes || vaultFiles.collectVaultMd;
  const ignoreRes = config.ignore.map(check.globToRegExp);
  const notes = [];
  for (const abs of listNotes(vaultDir)) {
    const rel = vaultFiles.toVaultRel(vaultDir, abs);
    const folder = folderOf(config, rel);
    if (!folder || folder.folder !== folderSpec.folder) continue;
    if (path.posix.basename(rel).toLowerCase() === 'index.md') continue;
    if (ignoreRes.some((re) => re.test(rel))) continue;
    let text = '';
    try { text = readFile(abs); } catch { text = ''; }
    const note = readNote(text);
    const fm = note.frontmatter || {};
    const heading = (note.headings || []).find((h) => h.level === 1);
    const title = isNonEmptyString(fm.title)
      ? fm.title
      : heading && isNonEmptyString(heading.text)
        ? heading.text
        : path.posix.basename(rel, '.md');
    const statusParts = [fm[config.statusField], fm.outcome].filter(isNonEmptyString);
    notes.push({
      rel,
      title,
      statusLabel: statusParts.join(', '),
      description: isNonEmptyString(fm.description) ? collapseWs(fm.description) : '',
    });
  }
  return notes;
}

// The entries for one indexed folder (`indexedRel`, vault-relative):
// its immediate notes, plus one entry per immediate subfolder that
// holds in-scope notes (recursive count as the description, linked as
// `name/`). Deeper notes appear only in their own folder's index.
function entriesForFolder(notes, indexedRel) {
  const prefix = `${indexedRel}/`;
  const entries = [];
  const subCounts = new Map();
  for (const note of notes) {
    if (!note.rel.startsWith(prefix)) continue;
    const rest = note.rel.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash < 0) {
      entries.push({
        title: note.title,
        rel: rest,
        statusLabel: note.statusLabel,
        description: note.description,
      });
    } else {
      const name = rest.slice(0, slash);
      subCounts.set(name, (subCounts.get(name) || 0) + 1);
    }
  }
  for (const [name, count] of subCounts) {
    entries.push({
      title: `${name}/`,
      rel: `${name}/`,
      statusLabel: '',
      description: count === 1 ? '1 note' : `${count} notes`,
    });
  }
  entries.sort((a, b) => byString(a.title.toLowerCase(), b.title.toLowerCase())
    || byString(a.rel.toLowerCase(), b.rel.toLowerCase()));
  return entries;
}

// Every folder that needs an index under one configured folder: the
// folder itself plus each ancestor directory (below the configured
// folder) of an in-scope note. Shallowest first.
function indexedFoldersFor(notes, configuredFolder) {
  const found = new Set([configuredFolder]);
  for (const note of notes) {
    const parts = note.rel.split('/');
    for (let i = configuredFolder.split('/').length + 1; i < parts.length; i += 1) {
      found.add(parts.slice(0, i).join('/'));
    }
  }
  return [...found].sort((a, b) => (a.split('/').length - b.split('/').length)
    || byString(a.toLowerCase(), b.toLowerCase()));
}

// The entries for a configured folder's own index.
function buildEntries(vaultDir, config, folderSpec, opts = {}) {
  return entriesForFolder(collectFolderNotes(vaultDir, config, folderSpec, opts), folderSpec.folder);
}

function regionLines(entries) {
  return [START_MARKER, ...renderEntries(entries), END_MARKER];
}

// Root-index entries: one per configured folder, alphabetical by folder.
function buildFolderEntries(config) {
  return [...config.folders]
    .sort((a, b) => byString(a.folder.toLowerCase(), b.folder.toLowerCase()))
    .map((f) => ({
      title: prettyFolder(f.folder),
      rel: `${f.folder}/`,
      statusLabel: '',
      description: isNonEmptyString(f.description) ? collapseWs(f.description) : '',
    }));
}

// Replace the marked region in `lines`. Returns the new lines, or null
// when there are no markers. Throws on malformed markers.
function replaceMarkedRegion(lines, region, label) {
  const starts = [];
  const ends = [];
  lines.forEach((line, i) => {
    if (line.trim() === START_MARKER) starts.push(i);
    if (line.trim() === END_MARKER) ends.push(i);
  });
  if (starts.length === 0 && ends.length === 0) return null;
  if (starts.length === 1 && ends.length === 1 && starts[0] < ends[0]) {
    return [...lines.slice(0, starts[0]), ...region, ...lines.slice(ends[0] + 1)];
  }
  throw new Error(
    `${label}: malformed generated-index markers `
    + `(${starts.length} start, ${ends.length} end); fix the markers by hand, then re-run`,
  );
}

const finishText = (lines) => `${lines.join('\n').replace(/\s+$/, '')}\n`;

// The new index text for one folder. `existing` is null when index.md does
// not exist yet. Output is LF throughout with one trailing newline.
function applyToIndexText(existing, entries, folder) {
  const region = regionLines(entries);
  if (existing === null || existing === undefined) {
    return [`# ${prettyFolder(folder)}`, '', '## Files', '', ...region, ''].join('\n');
  }
  const lines = String(existing).replace(/\r\n?/g, '\n').split('\n');
  const marked = replaceMarkedRegion(lines, region, `${folder}/index.md`);
  if (marked) return finishText(marked);
  const filesAt = lines.findIndex((line) => /^##\s+Files\s*$/.test(line));
  if (filesAt >= 0) {
    // Bootstrap: everything after the Files heading was the legacy list.
    return finishText([...lines.slice(0, filesAt + 1), '', ...region]);
  }
  const head = lines.join('\n').replace(/\s+$/, '').split('\n');
  return finishText([...head, '', '## Files', '', ...region]);
}

// The new root index text: the folder entries under
// `## Subdirectories`. Unlike a folder index, bootstrap replaces only
// up to the next `## ` heading, preserving the rest of the root index
// (Bases views, operations links). `existing` null creates a minimal
// OKF skeleton named from the vault directory.
function applyRootIndexText(existing, folderEntries, vaultName) {
  const region = regionLines(folderEntries);
  if (existing === null || existing === undefined) {
    return [
      '---', 'okf_version: "0.1"', '---', '',
      `# ${prettyFolder(vaultName)}`, '',
      '## Subdirectories', '', ...region, '',
    ].join('\n');
  }
  const lines = String(existing).replace(/\r\n?/g, '\n').split('\n');
  const marked = replaceMarkedRegion(lines, region, 'index.md');
  if (marked) return finishText(marked);
  const subAt = lines.findIndex((line) => /^##\s+Subdirectories\s*$/.test(line));
  if (subAt >= 0) {
    let nextAt = -1;
    for (let i = subAt + 1; i < lines.length; i += 1) {
      if (/^##\s+/.test(lines[i])) { nextAt = i; break; }
    }
    const head = [...lines.slice(0, subAt + 1), '', ...region];
    return finishText(nextAt >= 0 ? [...head, '', ...lines.slice(nextAt)] : head);
  }
  const head = lines.join('\n').replace(/\s+$/, '').split('\n');
  return finishText([...head, '', '## Subdirectories', '', ...region]);
}

// Write one index file when its generated text differs (unless
// checkOnly). Returns { created, changed }.
function processIndexFile(vaultDir, indexRel, next, opts = {}) {
  const indexAbs = path.join(vaultDir, ...indexRel.split('/'));
  let existing = null;
  try { existing = fs.readFileSync(indexAbs, 'utf8'); } catch { existing = null; }
  const normalizedExisting = existing === null ? null : existing.replace(/\r\n?/g, '\n');
  const changed = normalizedExisting !== next;
  if (changed && !opts.checkOnly) {
    fs.mkdirSync(path.dirname(indexAbs), { recursive: true });
    fs.writeFileSync(indexAbs, next, 'utf8');
  }
  return { created: existing === null, changed };
}

// Regenerate (or, with checkOnly, only report) every configured folder
// index plus the root index's folder list in one vault. Returns
// { configured, folders: [{ folder, indexRel, created, changed }],
// root: { indexRel, created, changed } }. A vault without a framework
// config is a no-op. Throws on an invalid config or malformed markers.
function generateVault(vaultDir, opts = {}) {
  const config = opts.config || frameworkConfig.loadFrameworkConfig(vaultDir);
  if (!config) return { configured: false, folders: [], root: null };
  const results = [];
  for (const folderSpec of config.folders) {
    const notes = collectFolderNotes(vaultDir, config, folderSpec, opts);
    for (const indexedRel of indexedFoldersFor(notes, folderSpec.folder)) {
      const entries = entriesForFolder(notes, indexedRel);
      const indexRel = `${indexedRel}/index.md`;
      let existing = null;
      try { existing = fs.readFileSync(path.join(vaultDir, ...indexRel.split('/')), 'utf8'); } catch { existing = null; }
      const next = applyToIndexText(existing, entries, indexedRel);
      results.push({ folder: indexedRel, indexRel, ...processIndexFile(vaultDir, indexRel, next, opts) });
    }
  }
  let rootExisting = null;
  try { rootExisting = fs.readFileSync(path.join(vaultDir, 'index.md'), 'utf8'); } catch { rootExisting = null; }
  const rootNext = applyRootIndexText(
    rootExisting,
    buildFolderEntries(config),
    path.basename(path.resolve(vaultDir)),
  );
  const root = { indexRel: 'index.md', ...processIndexFile(vaultDir, 'index.md', rootNext, opts) };
  return { configured: true, folders: results, root };
}

function parseArgs(argv) {
  const parsed = cliLib.parseArgs(argv, { booleans: ['--all', '--check'], values: ['--vault'] });
  if (parsed.flags.all && (parsed.values.vault || parsed.rest.length)) {
    throw new cliLib.UsageError('--all takes no --vault and no paths');
  }
  if (parsed.rest.length) {
    throw new cliLib.UsageError(`unexpected argument: ${parsed.rest[0]}`);
  }
  return { help: parsed.flags.help, all: parsed.flags.all, check: parsed.flags.check, vault: parsed.values.vault };
}

function runVault(vaultDir, opts = {}) {
  return generateVault(vaultDir, { checkOnly: opts.check, config: opts.config });
}

async function main(argv = process.argv.slice(2), ctx = {}, opts = {}) {
  const log = ctx.log || ((m) => console.log(m));
  const errorLog = ctx.errorLog || ((m) => console.error(m));
  const args = parseArgs(argv);
  if (args.help) { log(USAGE); return 0; }
  const cwd = opts.cwd || process.cwd();
  const cfg = opts.cfg || configLib.loadConfigSafe();

  let targets;
  if (args.all) {
    try {
      configLib.requireVaults(cfg);
    } catch (err) {
      errorLog(`index: ${cliLib.errorText(err)}`);
      return 2;
    }
    targets = cfg.vaults.map((v) => ({ dir: v.path, label: `[${v.folder}]` }));
  } else {
    const dir = configLib.resolveVaultDir(args.vault, cfg, { cwd, env: opts.env });
    if (!dir) {
      errorLog('index: could not determine the vault — pass --vault <dir|name> or run inside a configured vault');
      return 2;
    }
    targets = [{ dir, label: '' }];
  }

  let worst = 0;
  for (const target of targets) {
    let res;
    try {
      res = runVault(target.dir, { check: args.check });
    } catch (err) {
      errorLog(`${target.label ? `${target.label} ` : ''}index: ${cliLib.errorText(err)}`);
      worst = 2;
      continue;
    }
    if (!res.configured) {
      if (!args.all) log(`index: no ${frameworkConfig.FRAMEWORK_CONFIG_REL} in ${target.dir}; nothing to generate`);
      continue;
    }
    let changedCount = 0;
    const allIndexes = res.root ? [...res.folders, res.root] : res.folders;
    for (const f of allIndexes) {
      if (!f.changed) {
        if (!args.all) log(`${target.label ? `${target.label} ` : ''}${f.indexRel}: ok`);
        continue;
      }
      changedCount += 1;
      const verb = args.check ? 'stale' : f.created ? 'created' : 'updated';
      log(`${target.label ? `${target.label} ` : ''}${f.indexRel}: ${verb}`);
    }
    const summary = `${target.label ? `${target.label} ` : ''}index: ${allIndexes.length} index(es), ${changedCount} changed`;
    log(summary);
    if (args.check && changedCount > 0) worst = Math.max(worst, 1);
  }
  return worst;
}

if (require.main === module) {
  Promise.resolve(cliLib.runMain((argv, ctx) => main(argv, ctx), { usage: USAGE, errorExit: 2 }))
    .then((code) => { process.exitCode = code; });
}

module.exports = {
  START_MARKER,
  END_MARKER,
  EMPTY_TEXT,
  entryLine,
  renderEntries,
  buildEntries,
  collectFolderNotes,
  entriesForFolder,
  indexedFoldersFor,
  buildFolderEntries,
  applyToIndexText,
  applyRootIndexText,
  generateVault,
  parseArgs,
  runVault,
  main,
};
