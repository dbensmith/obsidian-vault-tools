'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  applyManagedJson, mergeManagedJson, detectJsonStyle, serializeManagedJson,
} = require('./managed-json.cjs');
const { withTmpDir } = require('./test-helpers.cjs');

function write(file, text) {
  fs.writeFileSync(file, text, 'utf8');
  return text;
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

describe('mergeManagedJson (pure deep merge)', () => {
  it('deep-merges plain objects: desired wins, other keys kept in original order, new keys appended', () => {
    const existing = { z: 1, a: { keep: 1, owned: 'old' }, m: 2 };
    const desired = { a: { owned: 'new', added: 3 }, newKey: 4 };
    const merged = mergeManagedJson(existing, desired);
    assert.deepEqual(merged, { z: 1, a: { keep: 1, owned: 'new', added: 3 }, m: 2, newKey: 4 });
    assert.deepEqual(Object.keys(merged), ['z', 'a', 'm', 'newKey']);
    assert.deepEqual(Object.keys(merged.a), ['keep', 'owned', 'added']);
  });

  it('replaces arrays and scalars in desired (including a type change)', () => {
    const merged = mergeManagedJson(
      { list: [1, 2], nested: { arr: ['x', 'y'] }, scalar: 1, shape: { deep: true } },
      { list: [3], nested: { arr: [] }, scalar: 'three', shape: [1] },
    );
    assert.deepEqual(merged, { list: [3], nested: { arr: [] }, scalar: 'three', shape: [1] });
  });

  it('union mode adds missing array entries, keeps existing order, and does not duplicate', () => {
    assert.deepEqual(
      mergeManagedJson(['b', 'a'], ['a', 'c', 'b', 'd'], { arrayMode: 'union' }),
      ['b', 'a', 'c', 'd'],
    );
    assert.deepEqual(
      mergeManagedJson({ ids: ['x'] }, { ids: ['y', 'x'] }, { arrayMode: 'union' }),
      { ids: ['x', 'y'] },
    );
    assert.throws(() => mergeManagedJson({}, {}, { arrayMode: 'bogus' }), /arrayMode/);
  });

  it('does not mutate its inputs', () => {
    const existing = { a: { x: 1 }, list: [1] };
    const desired = { a: { y: 2 }, list: [2] };
    const merged = mergeManagedJson(existing, desired);
    merged.a.x = 99;
    merged.list.push(99);
    assert.deepEqual(existing, { a: { x: 1 }, list: [1] });
    assert.deepEqual(desired, { a: { y: 2 }, list: [2] });
  });
});

describe('detectJsonStyle / serializeManagedJson', () => {
  it('detects 2-space, 4-space and tab indents and trailing-newline presence', () => {
    assert.deepEqual(detectJsonStyle('{\n  "a": 1\n}\n'), { indent: 2, trailingNewline: true });
    assert.deepEqual(detectJsonStyle('{\n    "a": {\n        "b": 1\n    }\n}'), { indent: 4, trailingNewline: false });
    assert.deepEqual(detectJsonStyle('{\n\t"a": 1\n}'), { indent: '\t', trailingNewline: false });
    assert.deepEqual(detectJsonStyle('{"a":1}'), { indent: 2, trailingNewline: false });
    assert.deepEqual(detectJsonStyle(''), { indent: 2, trailingNewline: false });
  });

  it('serializes with the given style and defaults to 2-space, no trailing newline', () => {
    assert.equal(serializeManagedJson({ a: 1 }), '{\n  "a": 1\n}');
    assert.equal(serializeManagedJson({ a: 1 }, { indent: 4, trailingNewline: true }), '{\n    "a": 1\n}\n');
    assert.equal(serializeManagedJson({ a: 1 }, { indent: '\t' }), '{\n\t"a": 1\n}');
  });
});

describe('applyManagedJson', () => {
  it('creates a missing object file with the defaults (2-space, no trailing newline) and a missing array file as []-based', async () => {
    await withTmpDir('managed-json-', (dir) => {
      const obj = path.join(dir, 'app.json');
      const res = applyManagedJson(obj, { a: 1 });
      assert.equal(res.status, 'changed');
      assert.equal(res.exists, false);
      assert.deepEqual(res.differingKeys, ['a']);
      assert.equal(read(obj), '{\n  "a": 1\n}');

      const arr = path.join(dir, 'community-plugins.json');
      const arrRes = applyManagedJson(arr, ['one'], { arrayMode: 'union' });
      assert.equal(arrRes.status, 'changed');
      assert.equal(arrRes.exists, false);
      assert.equal(read(arr), '[\n  "one"\n]');
    });
  });

  it('deep-merges into an existing file, desired wins, unrelated keys and their order survive', async () => {
    await withTmpDir('managed-json-', (dir) => {
      const file = path.join(dir, 'app.json');
      write(file, `${JSON.stringify({ unrelated: 'keep-me', nested: { keep: true, owned: 'old' } }, null, 2)}\n`);
      const res = applyManagedJson(file, { nested: { owned: 'new' }, added: 1 });
      assert.equal(res.status, 'changed');
      const parsed = JSON.parse(read(file));
      assert.deepEqual(parsed, { unrelated: 'keep-me', nested: { keep: true, owned: 'new' }, added: 1 });
      assert.deepEqual(Object.keys(parsed), ['unrelated', 'nested', 'added']);
      assert.deepEqual(Object.keys(parsed.nested), ['keep', 'owned']);
    });
  });

  it('replaces arrays by default and unions them in union mode (keeping existing order)', async () => {
    await withTmpDir('managed-json-', (dir) => {
      const file = path.join(dir, 'data.json');
      write(file, JSON.stringify({ list: [1, 2] }, null, 2));
      applyManagedJson(file, { list: [3] });
      assert.deepEqual(JSON.parse(read(file)), { list: [3] });

      const community = path.join(dir, 'community-plugins.json');
      write(community, '["custom-other"]');
      const res = applyManagedJson(community, ['obsidian-linter', 'custom-other'], {
        arrayMode: 'union',
        expected: 'a JSON array of plugin ids',
      });
      assert.equal(res.status, 'changed');
      assert.deepEqual(res.differingKeys, ['obsidian-linter']);
      assert.deepEqual(JSON.parse(read(community)), ['custom-other', 'obsidian-linter']);
    });
  });

  it('value-equal is a no-op in apply and check modes: status ok, bytes untouched', async () => {
    await withTmpDir('managed-json-', (dir) => {
      const file = path.join(dir, 'app.json');
      // Obsidian-ish bytes: reordered keys, compact single line, no newline.
      const bytes = write(file, '{ "b": 2, "a": 1 }');
      for (const check of [false, true]) {
        const res = applyManagedJson(file, { a: 1 }, { check });
        assert.equal(res.status, 'ok');
        assert.deepEqual(res.differingKeys, []);
        assert.equal(read(file), bytes);
      }
    });
  });

  it('keeps the existing file style when writing: 4-space + trailing newline, tab, and 2-space compact-source defaults', async () => {
    await withTmpDir('managed-json-', (dir) => {
      const four = path.join(dir, 'four.json');
      write(four, `${JSON.stringify({ unrelated: 1, owned: 'old' }, null, 4)}\n`);
      applyManagedJson(four, { owned: 'new' });
      assert.equal(
        read(four),
        `${JSON.stringify({ unrelated: 1, owned: 'new' }, null, 4)}\n`,
      );

      const tab = path.join(dir, 'tab.json');
      write(tab, JSON.stringify({ unrelated: 1, owned: 'old' }, null, '\t'));
      applyManagedJson(tab, { owned: 'new' });
      assert.equal(read(tab), JSON.stringify({ unrelated: 1, owned: 'new' }, null, '\t'));

      const two = path.join(dir, 'two.json');
      write(two, `${JSON.stringify({ owned: 'old' }, null, 2)}\n`);
      applyManagedJson(two, { owned: 'new' });
      assert.equal(read(two), `${JSON.stringify({ owned: 'new' }, null, 2)}\n`);

      // No indented line to detect: default 2-space indent, but the
      // existing trailing newline is still kept.
      const compact = path.join(dir, 'compact.json');
      write(compact, '{"owned":"old"}\n');
      applyManagedJson(compact, { owned: 'new' });
      assert.equal(read(compact), `${JSON.stringify({ owned: 'new' }, null, 2)}\n`);
    });
  });

  it('malformed JSON fails closed in apply and check modes, file untouched', async () => {
    await withTmpDir('managed-json-', (dir) => {
      const file = path.join(dir, 'app.json');
      const bytes = write(file, '{not json\n');
      for (const check of [false, true]) {
        assert.throws(
          () => applyManagedJson(file, { a: 1 }, { check }),
          new RegExp(`Cannot parse JSON in ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
        );
        assert.equal(read(file), bytes);
      }
    });
  });

  it('wrong-shaped existing JSON fails closed with the expected-shape wording, file untouched', async () => {
    await withTmpDir('managed-json-', (dir) => {
      const obj = path.join(dir, 'app.json');
      const objBytes = write(obj, '["not","an","object"]');
      assert.throws(
        () => applyManagedJson(obj, { a: 1 }),
        /Cannot merge .*app\.json: expected a JSON object/,
      );
      assert.equal(read(obj), objBytes);

      const arr = path.join(dir, 'community-plugins.json');
      const arrBytes = write(arr, '{"not":"an array"}');
      assert.throws(
        () => applyManagedJson(arr, ['one'], { arrayMode: 'union', expected: 'a JSON array of plugin ids' }),
        /Cannot merge .*community-plugins\.json: expected a JSON array of plugin ids/,
      );
      assert.equal(read(arr), arrBytes);

      const nul = path.join(dir, 'null.json');
      const nulBytes = write(nul, 'null');
      assert.throws(() => applyManagedJson(nul, { a: 1 }), /expected a JSON object/);
      assert.equal(read(nul), nulBytes);
    });
  });

  it('check mode reports drift with the differing top-level keys and writes nothing', async () => {
    await withTmpDir('managed-json-', (dir) => {
      const file = path.join(dir, 'app.json');
      const bytes = write(file, JSON.stringify({ a: 1, b: 2, nested: { x: 1, y: 2 } }, null, 2));
      const res = applyManagedJson(file, { a: 9, nested: { x: 8 }, c: 3 }, { check: true });
      assert.equal(res.status, 'drift');
      assert.deepEqual(res.differingKeys, ['a', 'nested', 'c']);
      assert.deepEqual(res.merged, { a: 9, b: 2, nested: { x: 8, y: 2 }, c: 3 });
      assert.equal(read(file), bytes);

      const missing = path.join(dir, 'missing.json');
      const missingRes = applyManagedJson(missing, { a: 1 }, { check: true });
      assert.equal(missingRes.status, 'drift');
      assert.deepEqual(missingRes.differingKeys, ['a']);
      assert.equal(fs.existsSync(missing), false);
    });
  });

  it('a second apply after a write is ok with no write (idempotent)', async () => {
    await withTmpDir('managed-json-', (dir) => {
      const file = path.join(dir, 'app.json');
      write(file, '{"unrelated":true}');
      const first = applyManagedJson(file, { owned: 1 });
      assert.equal(first.status, 'changed');
      const afterFirst = read(file);
      const second = applyManagedJson(file, { owned: 1 });
      assert.equal(second.status, 'ok');
      assert.equal(read(file), afterFirst);
    });
  });
});
