'use strict';
// Stamp `updated` (and `created` when missing) on agent-edited notes, but
// only when the comparable content actually changed.
//
// Delegated-timestamp mode: when a vault's Linter settings disable the
// yaml-timestamp modified date (`date-modified: false`), a dedicated
// timestamp plugin owns dates for in-app edits. This module covers the
// agent path (filesystem edits via harness tools): scripts/hooks/
// agent-hook.cjs calls stampUpdatedFiles after a successful post-edit
// lint, and this module stamps only when the comparable content (the
// whole file minus the modified-date line, with frontmatter key order
// ignored because the Linter's yaml-key-sort routinely reorders keys
// between touches) differs from the last stamped hash in the
// per-machine ledger. The ledger stores the hash of the stamped file,
// so inserting a missing `created` line does not re-stamp on the next
// touch. Identical rewrites and lint passes with no net change write
// nothing, apart from the first touch of a file: with no ledger entry
// there is no baseline to compare against, so first touch always
// stamps. Sync arrivals never reach this code (hooks fire on agent
// tool use, not on sync), so foreign stamps are never re-stamped
// locally.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const configLib = require('../lib/config.cjs');

const LEDGER_DIR = 'obsidian-vault-tools';
const LEDGER_FILE = 'frontmatter-stamp-ledger.json';
const CANONICAL_FORMAT_CORE = 'YYYY-MM-DDTHH:mm:ssZ';

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getLedgerPath(opts = {}) {
  if (opts.ledgerPath) return opts.ledgerPath;
  return path.join(configLib.machineBaseDir('state', opts), LEDGER_DIR, LEDGER_FILE);
}

function loadLedger(ledgerPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
      return { version: 1, files: parsed.files };
    }
  } catch { /* missing or malformed: start empty, never block linting */ }
  return { version: 1, files: {} };
}

function saveLedger(ledgerPath, ledger) {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const tmp = `${ledgerPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, ledgerPath);
}

// Split into frontmatter and body. Returns null when there is no
// frontmatter block. EOL style is detected from the first line break.
// An empty frontmatter block (`---\n---`) yields no lines.
function splitFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)(?:\r?\n|^)---(\r?\n|$)/m);
  if (!m) return null;
  return {
    fmLines: m[1] === '' ? [] : m[1].split(/\r?\n/),
    body: text.slice(m.index + m[0].length),
    eol: m[0].includes('\r\n') ? '\r\n' : '\n',
  };
}

// The top-level YAML key a frontmatter line introduces, or null for a
// continuation line (indented, list item, comment, blank).
function topLevelKeyOf(line) {
  const m = String(line).match(/^([^:\s#][^:]*):(?:\s|$)/);
  return m ? m[1] : null;
}

function comparableHash(text, modifiedKey) {
  const split = splitFrontmatter(text);
  if (!split) return crypto.createHash('sha256').update(text).digest('hex');
  const keyRe = new RegExp(`^${escapeRegExp(modifiedKey)}:`);
  // Group lines by top-level key (continuation lines stay with their
  // key, in order), then sort the groups by key: frontmatter key order
  // is not content, and yaml-key-sort changes it between touches.
  const groups = [];
  for (const ln of split.fmLines) {
    if (keyRe.test(ln)) continue;
    const key = topLevelKeyOf(ln);
    if (key !== null || groups.length === 0) {
      groups.push({ key: key === null ? '' : key, lines: [ln] });
    } else {
      groups[groups.length - 1].lines.push(ln);
    }
  }
  groups.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const payload = JSON.stringify({ fm: groups.map((g) => [g.key, ...g.lines]), body: split.body });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

// Format a Date with the canonical ISO-like format the vaults use.
// Returns null for any other format string (caller skips stamping).
function formatTimestamp(date, { format, convertToUTC } = {}) {
  const raw = String(format || `"${CANONICAL_FORMAT_CORE}"`).trim();
  const quoted = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2;
  const core = quoted ? raw.slice(1, -1) : raw;
  if (core !== CANONICAL_FORMAT_CORE) return null;
  let y, mo, d, h, mi, s, offset;
  if (convertToUTC) {
    y = date.getUTCFullYear(); mo = date.getUTCMonth() + 1; d = date.getUTCDate();
    h = date.getUTCHours(); mi = date.getUTCMinutes(); s = date.getUTCSeconds();
    offset = '+00:00';
  } else {
    y = date.getFullYear(); mo = date.getMonth() + 1; d = date.getDate();
    h = date.getHours(); mi = date.getMinutes(); s = date.getSeconds();
    const offMin = -date.getTimezoneOffset();
    const sign = offMin < 0 ? '-' : '+';
    const abs = Math.abs(offMin);
    offset = `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  }
  const rendered = `${y}-${pad2(mo)}-${pad2(d)}T${pad2(h)}:${pad2(mi)}:${pad2(s)}${offset}`;
  return quoted ? `"${rendered}"` : rendered;
}

// Read the vault's Linter yaml-timestamp settings. Returns null (no
// stamping) unless delegated mode is on: date-modified explicitly false.
function readDelegatedSettings(vaultDir) {
  const dataPath = path.join(vaultDir, '.obsidian', 'plugins', configLib.LINTER_PLUGIN_ID, 'data.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
  } catch {
    return null;
  }
  const yt = data && data.ruleConfigs ? data.ruleConfigs['yaml-timestamp'] : null;
  if (!yt || yt['date-modified'] !== false) return null;
  // Where a newly inserted key belongs so the stamped file is already
  // in yaml-key-sort order (the stamp runs after lint, so appending
  // would leave a sort diff behind): the priority list when the sort
  // is enabled, else null (append).
  const sortCfg = data.ruleConfigs['yaml-key-sort'];
  let sortPriority = null;
  if (sortCfg && sortCfg.enabled) {
    sortPriority = sortCfg['priority-keys-at-start-of-yaml'] === false
      ? []
      : (sortCfg['yaml-key-priority-sort-order'] || []).map((e) => String(e).replace(/:\s*$/, '').trim());
  }
  return {
    modifiedKey: yt['date-modified-key'] || 'updated',
    createdKey: yt['date-created-key'] || 'created',
    format: yt.format || `"${CANONICAL_FORMAT_CORE}"`,
    convertToUTC: Boolean(yt['convert-to-utc']),
    sortPriority,
  };
}

// Set a top-level key, replacing its first line in place. A missing key
// is inserted in yaml-key-sort position when sortPriority is a list
// (priority keys first in list order, other keys alphabetical), and
// appended otherwise.
function setFrontmatterValue(fmLines, key, value, sortPriority = null) {
  const re = new RegExp(`^${escapeRegExp(key)}:`);
  const idx = fmLines.findIndex((ln) => re.test(ln));
  if (idx >= 0) {
    fmLines[idx] = `${key}: ${value}`;
    return;
  }
  let insertAt = fmLines.length;
  if (Array.isArray(sortPriority)) {
    const myPrio = sortPriority.indexOf(key);
    const myCat = myPrio >= 0 ? 0 : 1;
    for (let i = 0; i < fmLines.length; i++) {
      const entryKey = topLevelKeyOf(fmLines[i]);
      if (entryKey === null) continue;
      const entryPrio = sortPriority.indexOf(entryKey);
      const entryCat = entryPrio >= 0 ? 0 : 1;
      const entryAfter = entryCat !== myCat
        ? entryCat > myCat
        : (entryCat === 0 ? entryPrio > myPrio : entryKey.toLowerCase() > key.toLowerCase());
      if (entryAfter) { insertAt = i; break; }
    }
  }
  fmLines.splice(insertAt, 0, `${key}: ${value}`);
}

// Stamp updated (and created when missing) on files whose comparable
// content changed since the ledger's last stamped hash. opts:
// { ledgerPath, now, env, homedir } (env/homedir feed the per-machine
// ledger path). Returns { stamped, unchanged, skipped, delegated };
// per-file problems (unreadable file, no frontmatter, failed write)
// land in skipped and never abort the batch; only ledger IO errors
// throw (callers decide how to surface those).
function stampUpdatedFiles(vaultDir, absTargets, opts = {}) {
  const settings = readDelegatedSettings(vaultDir);
  if (!settings) return { stamped: [], unchanged: [], skipped: [...absTargets], delegated: false };
  const now = opts.now || new Date();
  const stampedValue = formatTimestamp(now, settings);
  if (!stampedValue) return { stamped: [], unchanged: [], skipped: [...absTargets], delegated: true };
  const ledgerPath = getLedgerPath(opts);
  const ledger = loadLedger(ledgerPath);
  const stamped = [];
  const unchanged = [];
  const skipped = [];
  let ledgerDirty = false;

  for (const abs of absTargets || []) {
    const filePath = path.resolve(abs);
    try {
      const text = fs.readFileSync(filePath, 'utf8');
      const split = splitFrontmatter(text);
      if (!split) {
        skipped.push(filePath);
        continue;
      }
      const hash = comparableHash(text, settings.modifiedKey);
      const ledgerKey = configLib.pathKey(filePath);
      const entry = ledger.files[ledgerKey];
      if (entry && entry.hash === hash) {
        unchanged.push(filePath);
        continue;
      }
      const fmLines = [...split.fmLines];
      const hadCreated = fmLines.some((ln) => new RegExp(`^${escapeRegExp(settings.createdKey)}:`).test(ln));
      if (!hadCreated) setFrontmatterValue(fmLines, settings.createdKey, stampedValue, settings.sortPriority);
      setFrontmatterValue(fmLines, settings.modifiedKey, stampedValue, settings.sortPriority);
      const newText = `---${split.eol}${fmLines.join(split.eol)}${split.eol}---${split.eol}${split.body}`;
      if (newText !== text) {
        fs.writeFileSync(filePath, newText, 'utf8');
        stamped.push(filePath);
      } else {
        unchanged.push(filePath);
      }
      // Ledger the stamped content's hash, not the pre-stamp one:
      // inserting a missing `created` line changes the comparable
      // content, and the pre-stamp hash would re-stamp on next touch.
      ledger.files[ledgerKey] = { hash: comparableHash(newText, settings.modifiedKey), updated: stampedValue };
      ledgerDirty = true;
    } catch {
      skipped.push(filePath);
    }
  }

  if (ledgerDirty) saveLedger(ledgerPath, ledger);
  return { stamped, unchanged, skipped, delegated: true };
}

module.exports = {
  LEDGER_DIR,
  LEDGER_FILE,
  CANONICAL_FORMAT_CORE,
  getLedgerPath,
  loadLedger,
  saveLedger,
  splitFrontmatter,
  comparableContentHash: comparableHash,
  formatTimestamp,
  readDelegatedSettings,
  stampUpdatedFiles,
};
