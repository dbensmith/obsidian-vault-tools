'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  readText, readJson, tryReadJson, serializeJson, sha256Hex, compareStrings,
  writeAtomic, writeJsonIfChanged, writeTextIfChanged, walkFiles,
} = require('./fs.cjs');
const { tmpDir, cleanupDir, withTmpDir } = require('./test-helpers.cjs');

describe('errorText (the one error-to-string helper)', () => {
  it('prefers message, else String(err), and is the same function cli.cjs re-exports', () => {
    const { errorText } = require('./fs.cjs');
    assert.equal(errorText(new Error('boom')), 'boom');
    assert.equal(errorText('plain'), 'plain');
    assert.equal(errorText(null), 'null');
    assert.equal(errorText({ message: 'obj' }), 'obj');
    assert.equal(require('./cli.cjs').errorText, errorText);
  });
});

describe('readText / serializeJson', () => {
  it('reads existing text and returns null for a missing file', async () => {
    await withTmpDir('fs-read-', (dir) => {
      const file = path.join(dir, 'a.txt');
      fs.writeFileSync(file, 'hello', 'utf8');
      assert.equal(readText(file), 'hello');
      assert.equal(readText(path.join(dir, 'missing.txt')), null);
    });
  });

  it('serializes with 2-space indent and a trailing newline', () => {
    assert.equal(serializeJson({ b: 1 }), '{\n  "b": 1\n}\n');
  });
});

describe('sha256Hex / compareStrings', () => {
  it('hashes strings and Buffers, and returns null for null/undefined', () => {
    // SHA-256 of "abc" (FIPS 180-4 example vector).
    assert.equal(
      sha256Hex('abc'),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    assert.equal(sha256Hex(Buffer.from('abc')), sha256Hex('abc'));
    assert.equal(sha256Hex(null), null);
    assert.equal(sha256Hex(undefined), null);
  });

  it('compares strings in code-unit order', () => {
    assert.equal(compareStrings('a', 'b'), -1);
    assert.equal(compareStrings('b', 'a'), 1);
    assert.equal(compareStrings('a', 'a'), 0);
    assert.deepEqual(['b', 'a', 'c'].sort(compareStrings), ['a', 'b', 'c']);
  });
});

describe('readJson missing vs malformed', () => {
  it('returns the fallback for a missing file only when supplied', async () => {
    await withTmpDir('fs-json-', (dir) => {
      const missing = path.join(dir, 'missing.json');
      assert.deepEqual(readJson(missing, { fallback: { vaults: [] } }), { vaults: [] });
      assert.equal(readJson(missing, { fallback: null }), null);
      assert.throws(() => readJson(missing), /Cannot read JSON file/);
      assert.throws(() => readJson(missing, { label: 'tracked config' }), /tracked config/);
    });
  });

  it('throws a clear error naming the file for malformed JSON, even with a fallback', async () => {
    await withTmpDir('fs-json-', (dir) => {
      const file = path.join(dir, 'bad.json');
      fs.writeFileSync(file, '{not json', 'utf8');
      assert.throws(
        () => readJson(file, { fallback: {} }),
        (err) => {
          assert.match(err.message, /Cannot parse JSON in/);
          assert.ok(err.message.includes(file), err.message);
          return true;
        },
      );
      assert.throws(() => readJson(file, { label: 'local config' }), /local config/);
    });
  });

  it('parses valid JSON', async () => {
    await withTmpDir('fs-json-', (dir) => {
      const file = path.join(dir, 'ok.json');
      fs.writeFileSync(file, '{"a":[1,2]}', 'utf8');
      assert.deepEqual(readJson(file), { a: [1, 2] });
    });
  });
});

describe('tryReadJson', () => {
  it('distinguishes missing, valid, and malformed', async () => {
    await withTmpDir('fs-try-', (dir) => {
      assert.deepEqual(tryReadJson(path.join(dir, 'nope.json')), {
        exists: false, text: null, parsed: null, parseError: null,
      });
      const good = path.join(dir, 'good.json');
      fs.writeFileSync(good, '{"x":1}', 'utf8');
      assert.deepEqual(tryReadJson(good), { exists: true, text: '{"x":1}', parsed: { x: 1 }, parseError: null });
      const bad = path.join(dir, 'bad.json');
      fs.writeFileSync(bad, '{bad', 'utf8');
      const info = tryReadJson(bad);
      assert.equal(info.exists, true);
      assert.equal(info.text, '{bad');
      assert.equal(info.parsed, null);
      assert.equal(typeof info.parseError, 'string');
    });
  });
});

describe('writeAtomic', () => {
  it('creates parent dirs, writes content, and leaves no temp file', async () => {
    await withTmpDir('fs-atomic-', (dir) => {
      const file = path.join(dir, 'deep', 'nested', 'file.txt');
      const returned = writeAtomic(file, 'payload');
      assert.equal(returned, file);
      assert.equal(fs.readFileSync(file, 'utf8'), 'payload');
      assert.deepEqual(fs.readdirSync(path.dirname(file)), ['file.txt']);
      // Overwrite + Buffer data.
      writeAtomic(file, Buffer.from('second'));
      assert.equal(fs.readFileSync(file, 'utf8'), 'second');
    });
  });
});

describe('writeJsonIfChanged / writeTextIfChanged', () => {
  it('reports changed, then unchanged, and drift in check mode', async () => {
    await withTmpDir('fs-changed-', (dir) => {
      const file = path.join(dir, 'cfg.json');
      assert.equal(writeJsonIfChanged(file, { a: 1 }, { check: true }), 'drift');
      assert.equal(fs.existsSync(file), false);
      assert.equal(writeJsonIfChanged(file, { a: 1 }), 'changed');
      assert.equal(fs.readFileSync(file, 'utf8'), serializeJson({ a: 1 }));
      assert.equal(writeJsonIfChanged(file, { a: 1 }), 'unchanged');
      assert.equal(writeJsonIfChanged(file, { a: 1 }, { check: true }), 'unchanged');
      assert.equal(writeJsonIfChanged(file, { a: 2 }, { check: true }), 'drift');
      assert.equal(writeJsonIfChanged(file, { a: 2 }), 'changed');
    });
  });

  it('writeTextIfChanged handles text and Buffer payloads', async () => {
    await withTmpDir('fs-changed-', (dir) => {
      const file = path.join(dir, 'unit.txt');
      assert.equal(writeTextIfChanged(file, 'one', { check: true }), 'drift');
      assert.equal(writeTextIfChanged(file, 'one'), 'changed');
      assert.equal(writeTextIfChanged(file, Buffer.from('one')), 'unchanged');
      assert.equal(writeTextIfChanged(file, 'two'), 'changed');
      assert.equal(fs.readFileSync(file, 'utf8'), 'two');
    });
  });
});

describe('walkFiles', () => {
  function seed(root) {
    const write = (rel) => {
      const abs = path.join(root, ...rel.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, 'x', 'utf8');
      return abs;
    };
    return {
      aMd: write('a.md'),
      bMd: write('sub/B.MD'),
      txt: write('c.txt'),
      hidden: write('.hidden/secret.md'),
      nm: write('node_modules/pkg/index.md'),
      dotfile: write('.dot.md'),
    };
  }

  it('collects sorted absolute .md files, skipping dot dirs and node_modules', async () => {
    const dir = tmpDir('fs-walk-');
    try {
      const seeded = seed(dir);
      // Dot FILES are included (skipDotDirs skips directories only);
      // vault callers filter hidden rel paths themselves.
      const expected = [seeded.dotfile, seeded.aMd, seeded.bMd].sort();
      assert.deepEqual(walkFiles(dir, { ext: 'md' }), expected);
      // '.md' spelling and case-insensitivity are equivalent.
      assert.deepEqual(walkFiles(dir, { ext: '.MD' }), expected);
    } finally { cleanupDir(dir); }
  });

  it('include dot dirs with skipDotDirs:false but still skips node_modules by default', async () => {
    const dir = tmpDir('fs-walk-');
    try {
      const seeded = seed(dir);
      const got = walkFiles(dir, { ext: 'md', skipDotDirs: false });
      assert.ok(got.includes(seeded.hidden));
      assert.ok(!got.includes(seeded.nm));
    } finally { cleanupDir(dir); }
  });

  it('accepts every file without ext and honors a custom skipDirs list', async () => {
    const dir = tmpDir('fs-walk-');
    try {
      const seeded = seed(dir);
      const all = walkFiles(dir, { skipDirs: [] });
      assert.ok(all.includes(seeded.txt));
      assert.ok(all.includes(seeded.nm), 'empty skipDirs stops skipping node_modules');
      assert.ok(!all.includes(seeded.hidden), 'dot dirs still skipped by default');
    } finally { cleanupDir(dir); }
  });

  it('returns [] for a missing directory instead of throwing', async () => {
    const dir = tmpDir('fs-walk-');
    try {
      assert.deepEqual(walkFiles(path.join(dir, 'missing')), []);
    } finally { cleanupDir(dir); }
  });
});
