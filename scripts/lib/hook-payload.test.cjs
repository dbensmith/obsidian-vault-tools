'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { normalizePayload, cwdFrom, parseHookPayloadText, extractHookFilePaths } = require('./hook-payload.cjs');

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

describe('hook-payload parseHookPayloadText', () => {
  it('parses a JSON object payload and yields {} for blank/malformed/non-object input', () => {
    assert.deepEqual(parseHookPayloadText('{"cwd":"C:\\\\vault"}'), { cwd: 'C:\\vault' });
    assert.deepEqual(parseHookPayloadText(''), {});
    assert.deepEqual(parseHookPayloadText('   '), {});
    assert.deepEqual(parseHookPayloadText('not json'), {});
    assert.deepEqual(parseHookPayloadText('[1,2]'), {});
    assert.deepEqual(parseHookPayloadText(null), {});
    assert.deepEqual(parseHookPayloadText(undefined), {});
  });

  it('reads the Claude tool_input shapes the linter --hook mode accepted (via the plural extractor)', () => {
    assert.deepEqual(extractHookFilePaths({ tool_input: { file_path: 'a.md' } }), ['a.md']);
    assert.deepEqual(extractHookFilePaths({ tool_input: { Path: 'b.md' } }), ['b.md']);
    assert.deepEqual(extractHookFilePaths({ tool_input: { path: 'c.md' } }), ['c.md']);
    assert.deepEqual(extractHookFilePaths({ toolInput: { TargetFile: 'd.md' } }), ['d.md']);
    assert.deepEqual(extractHookFilePaths({ file_path: 'e.md' }), ['e.md']);
    assert.deepEqual(extractHookFilePaths({ tool_input: { command: 'echo hi' } }), []);
    assert.deepEqual(extractHookFilePaths(null), []);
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

  it('does not change normalizePayload single-view semantics', () => {
    const payload = { tool_input: { file_path: 'a.md' }, toolInput: { file_path: 'b.md' } };
    assert.deepEqual(normalizePayload(payload, 'claude', 'post-edit').filePaths, ['a.md']);
  });
});
