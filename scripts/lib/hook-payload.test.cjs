'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { normalizePayload, cwdFrom, extractHookFilePath, extractHookFilePaths } = require('./hook-payload.cjs');

describe('hook-payload normalizePayload', () => {
  it('defaults a missing harness to claude and a missing event to post-edit', () => {
    assert.deepEqual(
      normalizePayload({ tool_input: { file_path: 'a.md' }, cwd: 'C:\\vault' }),
      { filePaths: ['a.md'], cwd: 'C:\\vault' },
    );
  });

  it('throws on an unknown harness', () => {
    assert.throws(() => normalizePayload({}, 'bogus', 'post-edit'), /unknown harness: bogus/);
  });

  it('extracts cwd from workspace lists and snake_case fields', () => {
    assert.equal(cwdFrom({ workspace_paths: ['C:\\vault'] }), 'C:\\vault');
    assert.equal(cwdFrom({ current_working_directory: 'C:\\vault' }), 'C:\\vault');
    assert.equal(cwdFrom(null), '');
  });
});

describe('hook-payload extractHookFilePath', () => {
  it('reads the Claude tool_input shapes the linter --hook mode accepted', () => {
    assert.equal(extractHookFilePath({ tool_input: { file_path: 'a.md' } }), 'a.md');
    assert.equal(extractHookFilePath({ tool_input: { Path: 'b.md' } }), 'b.md');
    assert.equal(extractHookFilePath({ tool_input: { path: 'c.md' } }), 'c.md');
    assert.equal(extractHookFilePath({ toolInput: { TargetFile: 'd.md' } }), 'd.md');
    assert.equal(extractHookFilePath({ file_path: 'e.md' }), 'e.md');
  });

  it('returns undefined when no file path is present', () => {
    assert.equal(extractHookFilePath({ tool_input: { command: 'echo hi' } }), undefined);
    assert.equal(extractHookFilePath(null), undefined);
    assert.equal(extractHookFilePath('not json'), undefined);
  });

  it('accepts a JSON string payload', () => {
    assert.equal(extractHookFilePath(JSON.stringify({ tool_input: { file_path: 'a.md' } })), 'a.md');
  });
});

describe('hook-payload extractHookFilePaths (plural, all-paths view)', () => {
  it('returns the single path for an ordinary payload', () => {
    assert.deepEqual(extractHookFilePaths({ tool_input: { file_path: 'a.md' } }), ['a.md']);
    assert.deepEqual(extractHookFilePaths({ toolInput: { filePath: 'b.md' } }), ['b.md']);
  });

  it('merges distinct paths under both tool_input and toolInput', () => {
    assert.deepEqual(
      extractHookFilePaths({
        tool_input: { file_path: 'a.md' },
        toolInput: { file_path: 'b.md' },
      }),
      ['a.md', 'b.md'],
    );
  });

  it('keeps direct filePaths alongside tool_input', () => {
    assert.deepEqual(
      extractHookFilePaths({ tool_input: { file_path: 'a.md' }, filePaths: ['c.md', 'a.md'] }),
      ['a.md', 'c.md'],
    );
  });

  it('deduplicates across views and tolerates empty payloads', () => {
    assert.deepEqual(
      extractHookFilePaths({ tool_input: { path: 'a.md' }, toolInput: { path: 'a.md' } }),
      ['a.md'],
    );
    assert.deepEqual(extractHookFilePaths({}), []);
    assert.deepEqual(extractHookFilePaths(null), []);
    assert.deepEqual(extractHookFilePaths(undefined), []);
    assert.deepEqual(extractHookFilePaths('not json'), []);
  });

  it('does not change normalizePayload / extractHookFilePath single-view semantics', () => {
    const payload = { tool_input: { file_path: 'a.md' }, toolInput: { file_path: 'b.md' } };
    assert.deepEqual(normalizePayload(payload, 'claude', 'post-edit').filePaths, ['a.md']);
    assert.equal(extractHookFilePath(payload), 'a.md');
  });
});
