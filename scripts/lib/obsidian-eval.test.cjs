'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parseEvalOutput } = require('./obsidian-eval.cjs');

describe('parseEvalOutput', () => {
  it('returns the value after the => marker, trimmed', () => {
    assert.equal(parseEvalOutput('=> {"init":true}'), '{"init":true}');
    assert.equal(parseEvalOutput('=> false'), 'false');
    assert.equal(parseEvalOutput('=> true'), 'true');
    assert.equal(parseEvalOutput('prefix text\n=>  spaced value  \n'), 'spaced value');
  });

  it('uses the LAST match when => appears earlier in the output (SETUP-3 bug)', () => {
    // waitForVaultReady previously used first-match: an earlier '=> '
    // corrupted the parse until timeout. The last marker is the result.
    assert.equal(parseEvalOutput('noise => earlier\n=> {"ok":true}'), '{"ok":true}');
    assert.equal(parseEvalOutput('=> first\n=> second'), 'second');
  });

  it('preserves a multiline result after the last marker', () => {
    assert.equal(parseEvalOutput('=> line1\nline2'), 'line1\nline2');
  });

  it('returns null when there is no marker', () => {
    assert.equal(parseEvalOutput('no marker here'), null);
    assert.equal(parseEvalOutput(''), null);
    assert.equal(parseEvalOutput(null), null);
    assert.equal(parseEvalOutput(undefined), null);
    assert.equal(parseEvalOutput('=>'), null);
  });

  it('returns an empty string for a marker with no value (obsidian-lint semantics)', () => {
    assert.equal(parseEvalOutput('=> '), '');
  });
});
