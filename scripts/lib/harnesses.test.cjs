'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  HARNESSES, HARNESS_NAMES, HARNESS_ALIASES,
  normalizeHarness, normalizeHarnessOrClaude, parseHarnessList,
  harnessConfigDir, harnessConfigFile, normalizeEventName,
} = require('./harnesses.cjs');

describe('harness table', () => {
  it('has exactly claude, agy, opencode in order with labels, matchers, and timeouts', () => {
    assert.deepEqual([...HARNESS_NAMES], ['claude', 'agy', 'opencode']);
    assert.equal(HARNESSES.claude.label, 'Claude Code');
    assert.equal(HARNESSES.agy.label, 'Antigravity CLI');
    assert.equal(HARNESSES.opencode.label, 'OpenCode');
    assert.equal(HARNESSES.claude.postEditMatcher, 'Write|Edit|MultiEdit');
    assert.equal(HARNESSES.agy.postEditMatcher, 'write_file|edit_file');
    assert.equal(HARNESSES.opencode.postEditMatcher, null);
    assert.equal(HARNESSES.claude.hookTimeoutSec, 60);
    assert.equal(HARNESSES.agy.hookTimeoutSec, 60);
    assert.equal(HARNESSES.opencode.hookTimeoutSec, null);
  });

  it('derives aliases from the table', () => {
    assert.deepEqual({ ...HARNESS_ALIASES }, { antigravity: 'agy', gemini: 'agy' });
    assert.deepEqual([...HARNESSES.agy.binaries], ['agy', 'antigravity']);
  });

  it('is frozen against mutation', () => {
    assert.ok(Object.isFrozen(HARNESSES));
    assert.ok(Object.isFrozen(HARNESSES.claude));
    assert.ok(Object.isFrozen(HARNESS_NAMES));
  });
});

describe('normalizeHarness', () => {
  it('accepts canonical names case/whitespace-insensitively and aliases', () => {
    assert.equal(normalizeHarness('claude'), 'claude');
    assert.equal(normalizeHarness(' AGY '), 'agy');
    assert.equal(normalizeHarness('antigravity'), 'agy');
    assert.equal(normalizeHarness('Gemini'), 'agy');
    assert.equal(normalizeHarness('OpenCode'), 'opencode');
  });

  it('throws on unknown, empty, and missing harness names', () => {
    assert.throws(() => normalizeHarness('bogus'), /unknown harness: bogus/);
    assert.throws(() => normalizeHarness(''), /unknown harness/);
    assert.throws(() => normalizeHarness(null), /unknown harness/);
    assert.throws(() => normalizeHarness(undefined), /unknown harness/);
  });
});

describe('normalizeHarnessOrClaude', () => {
  it('defaults missing/empty to claude and otherwise delegates to normalizeHarness', () => {
    assert.equal(normalizeHarnessOrClaude(null), 'claude');
    assert.equal(normalizeHarnessOrClaude(undefined), 'claude');
    assert.equal(normalizeHarnessOrClaude(''), 'claude');
    assert.equal(normalizeHarnessOrClaude('  '), 'claude');
    assert.equal(normalizeHarnessOrClaude(' AGY '), 'agy');
    assert.equal(normalizeHarnessOrClaude('gemini'), 'agy');
    assert.throws(() => normalizeHarnessOrClaude('bogus'), /unknown harness: bogus/);
  });
});

describe('parseHarnessList', () => {
  it('returns null only for null/undefined input (detect presence)', () => {
    assert.equal(parseHarnessList(null), null);
    assert.equal(parseHarnessList(undefined), null);
  });

  it('returns [] for a non-empty input with nothing valid (select nothing)', () => {
    assert.deepEqual(parseHarnessList('bogus'), []);
    assert.deepEqual(parseHarnessList(''), []);
  });

  it('resolves aliases, dedupes, and preserves input order', () => {
    assert.deepEqual(parseHarnessList('gemini,claude,agy,claude'), ['agy', 'claude']);
    assert.deepEqual(parseHarnessList(['opencode', 'antigravity']), ['opencode', 'agy']);
    assert.deepEqual(parseHarnessList('claude,bogus'), ['claude']);
  });
});

describe('harness config locations', () => {
  const home = '/home/user';
  it('builds config dirs and files under the home directory', () => {
    assert.equal(harnessConfigDir('claude', { homedir: home }), path.join(home, '.claude'));
    assert.equal(harnessConfigFile('claude', { homedir: home }), path.join(home, '.claude', 'settings.json'));
    assert.equal(harnessConfigDir('agy', { homedir: home }), path.join(home, '.gemini'));
    assert.equal(harnessConfigFile('agy', { homedir: home }), path.join(home, '.gemini', 'config', 'hooks.json'));
    assert.equal(harnessConfigDir('opencode', { homedir: home }), path.join(home, '.config', 'opencode'));
    assert.equal(
      harnessConfigFile('opencode', { homedir: home }),
      path.join(home, '.config', 'opencode', 'plugins', 'obsidian-vault-tools.js'),
    );
  });

  it('accepts harness aliases and the homedir spelling only, and throws on unknown', () => {
    assert.equal(harnessConfigDir('gemini', { homedir: home }), path.join(home, '.gemini'));
    assert.equal(harnessConfigDir('claude', { homedir: home }), path.join(home, '.claude'));
    assert.throws(() => harnessConfigDir('bogus', { homedir: home }), /unknown harness/);
    assert.throws(() => harnessConfigFile('bogus', { homedir: home }), /unknown harness/);
  });
});

describe('normalizeEventName', () => {
  it('keeps stop and maps everything else to post-edit', () => {
    assert.equal(normalizeEventName('stop'), 'stop');
    assert.equal(normalizeEventName(' STOP '), 'stop');
    assert.equal(normalizeEventName('post-edit'), 'post-edit');
    assert.equal(normalizeEventName('bogus'), 'post-edit');
    assert.equal(normalizeEventName(undefined), 'post-edit');
  });
});
