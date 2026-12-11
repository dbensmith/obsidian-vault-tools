'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { normalizePayload, cwdFrom, extractHookFilePath } = require('./hook-payload.cjs');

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
