'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tmpDir, cleanupDir } = require('../lib/test-helpers.cjs');
const stamp = require('./stamp-updated.cjs');

const NOW = new Date(2026, 11, 15, 10, 30, 0); // local time, 2026-12-15 10:30

function makeVault(t) {
  const vault = tmpDir('stamp-vault-');
  t.after(() => cleanupDir(vault));
  const pluginDir = path.join(vault, '.obsidian', 'plugins', 'obsidian-linter');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, 'data.json'),
    JSON.stringify({
      ruleConfigs: {
        'yaml-timestamp': {
          enabled: true,
          'date-created': false,
          'date-modified': false,
          'date-created-key': 'created',
          'date-modified-key': 'updated',
          'date-created-source-of-truth': 'frontmatter',
          'date-modified-source-of-truth': 'user or Linter edits',
          format: '"YYYY-MM-DDTHH:mm:ssZ"',
          'convert-to-utc': false,
          'update-on-file-contents-updated': 'never',
        },
      },
    }),
    'utf8',
  );
  const ledgerPath = path.join(vault, '.ledger.json');
  return { vault, ledgerPath };
}

function writeNote(vault, name, body, updated = '"2001-09-09T01:46:40-06:00"') {
  const p = path.join(vault, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(
    p,
    `---\ntitle: ${name}\ncreated: "2001-09-09T01:46:40-06:00"\nupdated: ${updated}\n---\n${body}\n`,
    'utf8',
  );
  return p;
}

function updatedLine(file) {
  const m = fs.readFileSync(file, 'utf8').match(/^updated:\s*(.*)$/m);
  return m ? m[1] : null;
}

test('first touch stamps updated and records the ledger', (t) => {
  const { vault, ledgerPath } = makeVault(t);
  const note = writeNote(vault, 'A.md', 'hello');
  const res = stamp.stampUpdatedFiles(vault, [note], { ledgerPath, now: NOW });
  assert.deepEqual(res.stamped, [note]);
  assert.match(updatedLine(note), /^"2026-12-15T10:30:00[+-]\d{2}:\d{2}"$/);
  assert.equal(fs.existsSync(ledgerPath), true);
});

test('identical rewrite does not re-stamp (hash equal)', (t) => {
  const { vault, ledgerPath } = makeVault(t);
  const note = writeNote(vault, 'A.md', 'hello');
  stamp.stampUpdatedFiles(vault, [note], { ledgerPath, now: NOW });
  const firstStamp = updatedLine(note);
  const later = new Date(2026, 11, 15, 11, 0, 0);
  const res = stamp.stampUpdatedFiles(vault, [note], { ledgerPath, now: later });
  assert.deepEqual(res.stamped, []);
  assert.deepEqual(res.unchanged, [note]);
  assert.equal(updatedLine(note), firstStamp);
});

test('real content change re-stamps', (t) => {
  const { vault, ledgerPath } = makeVault(t);
  const note = writeNote(vault, 'A.md', 'hello');
  stamp.stampUpdatedFiles(vault, [note], { ledgerPath, now: NOW });
  fs.writeFileSync(
    note,
    fs.readFileSync(note, 'utf8').replace('hello', 'hello world'),
    'utf8',
  );
  const later = new Date(2026, 11, 15, 11, 0, 0);
  const res = stamp.stampUpdatedFiles(vault, [note], { ledgerPath, now: later });
  assert.deepEqual(res.stamped, [note]);
  assert.match(updatedLine(note), /^"2026-12-15T11:00:00[+-]\d{2}:\d{2}"$/);
});

test('changing only the updated line does not re-stamp', (t) => {
  const { vault, ledgerPath } = makeVault(t);
  const note = writeNote(vault, 'A.md', 'hello');
  stamp.stampUpdatedFiles(vault, [note], { ledgerPath, now: NOW });
  fs.writeFileSync(
    note,
    fs.readFileSync(note, 'utf8').replace(/^updated:.*$/m, 'updated: "1999-01-01T00:00:00-06:00"'),
    'utf8',
  );
  const res = stamp.stampUpdatedFiles(vault, [note], { ledgerPath, now: new Date(2026, 11, 15, 12, 0, 0) });
  assert.deepEqual(res.stamped, []);
  assert.equal(updatedLine(note), '"1999-01-01T00:00:00-06:00"');
});

test('no stamp when delegated mode is off (date-modified not false)', (t) => {
  const { vault, ledgerPath } = makeVault(t);
  const dataPath = path.join(vault, '.obsidian', 'plugins', 'obsidian-linter', 'data.json');
  const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
  data.ruleConfigs['yaml-timestamp']['date-modified'] = true;
  fs.writeFileSync(dataPath, JSON.stringify(data), 'utf8');
  const note = writeNote(vault, 'A.md', 'hello');
  const res = stamp.stampUpdatedFiles(vault, [note], { ledgerPath, now: NOW });
  assert.equal(res.delegated, false);
  assert.deepEqual(res.stamped, []);
  assert.equal(updatedLine(note), '"2001-09-09T01:46:40-06:00"');
});

test('inserts created and updated when both are missing', (t) => {
  const { vault, ledgerPath } = makeVault(t);
  const note = path.join(vault, 'New.md');
  fs.writeFileSync(note, '---\ntitle: New\n---\nbody\n', 'utf8');
  const res = stamp.stampUpdatedFiles(vault, [note], { ledgerPath, now: NOW });
  assert.deepEqual(res.stamped, [note]);
  const text = fs.readFileSync(note, 'utf8');
  assert.match(text, /^created: "2026-12-15T10:30:00[+-]\d{2}:\d{2}"$/m);
  assert.match(text, /^updated: "2026-12-15T10:30:00[+-]\d{2}:\d{2}"$/m);
});

test('formatTimestamp honors UTC conversion and rejects unknown formats', () => {
  const d = new Date(Date.UTC(2026, 11, 15, 16, 30, 0));
  assert.equal(
    stamp.formatTimestamp(d, { format: '"YYYY-MM-DDTHH:mm:ssZ"', convertToUTC: true }),
    '"2026-12-15T16:30:00+00:00"',
  );
  assert.equal(stamp.formatTimestamp(d, { format: 'dddd, MMMM Do YYYY', convertToUTC: false }), null);
});
