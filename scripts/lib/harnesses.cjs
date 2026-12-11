'use strict';
// The single harness table for the agent harnesses this tooling installs
// hooks for (hooks-4): canonical names, aliases, labels, config locations,
// binaries, post-edit matchers, and hook timeouts. Builtins only (plus
// lib/config.cjs home lookup), so the agent-hook fast path can import it.
//
// normalizeHarness THROWS on an unknown harness (brief decision): a typo'd
// --harness must fail loudly instead of silently meaning "generic".
// normalizeHarnessOrClaude is the lenient payload-routing variant: a
// missing/empty harness defaults to 'claude', anything else delegates to
// the throwing normalizeHarness. Forgetting
// a configured harness is parseHarnessList's job: unknown names are
// dropped there, and a non-empty input with nothing valid left yields []
// (selects nothing) -- never null, which means "detect presence".
const path = require('node:path');
const { homeDirOf } = require('./config.cjs');

const HARNESSES = {
  claude: {
    name: 'claude',
    label: 'Claude Code',
    aliases: [],
    configDirSegments: ['.claude'],
    configFileSegments: ['.claude', 'settings.json'],
    binaries: ['claude'],
    postEditMatcher: 'Write|Edit|MultiEdit',
    hookTimeoutSec: 60,
  },
  agy: {
    name: 'agy',
    label: 'Antigravity CLI',
    aliases: ['antigravity', 'gemini'],
    configDirSegments: ['.gemini'],
    configFileSegments: ['.gemini', 'config', 'hooks.json'],
    binaries: ['agy', 'antigravity'],
    postEditMatcher: 'write_file|edit_file',
    hookTimeoutSec: 60,
  },
  opencode: {
    name: 'opencode',
    label: 'OpenCode',
    aliases: [],
    configDirSegments: ['.config', 'opencode'],
    configFileSegments: ['.config', 'opencode', 'plugins', 'obsidian-vault-tools.js'],
    binaries: ['opencode'],
    // No matcher: the generated OpenCode plugin filters tool names itself.
    postEditMatcher: null,
    // No host hook-timeout setting is written for the plugin.
    hookTimeoutSec: null,
  },
};
for (const entry of Object.values(HARNESSES)) {
  for (const key of ['aliases', 'configDirSegments', 'configFileSegments', 'binaries']) {
    Object.freeze(entry[key]);
  }
  Object.freeze(entry);
}
Object.freeze(HARNESSES);

const HARNESS_NAMES = Object.freeze(Object.keys(HARNESSES));

const HARNESS_ALIASES = Object.freeze(Object.fromEntries(
  Object.values(HARNESSES).flatMap((h) => h.aliases.map((a) => [a, h.name])),
));

function normalizeHarness(name) {
  const h = String(name === null || name === undefined ? '' : name).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(HARNESSES, h)) return h;
  if (Object.prototype.hasOwnProperty.call(HARNESS_ALIASES, h)) return HARNESS_ALIASES[h];
  throw new Error(`unknown harness: ${name}`);
}

// Lenient variant for payload routing: missing/empty means 'claude';
// anything else delegates to the throwing normalizeHarness above.
function normalizeHarnessOrClaude(harness) {
  if (harness === null || harness === undefined || String(harness).trim() === '') return 'claude';
  return normalizeHarness(harness);
}

// Strict list parsing for --harness values: comma-joined string or array
// of strings, aliases resolved, input order preserved, duplicates dropped,
// unknown names dropped. null/undefined input -> null ("detect presence");
// any other input with nothing valid left -> [] ("select nothing").
function parseHarnessList(value) {
  if (value === null || value === undefined) return null;
  const raw = Array.isArray(value) ? value.flatMap((v) => String(v).split(',')) : String(value).split(',');
  const out = [];
  for (const part of raw) {
    const h = part.trim().toLowerCase();
    if (!h) continue;
    let canonical = null;
    if (Object.prototype.hasOwnProperty.call(HARNESSES, h)) canonical = h;
    else if (Object.prototype.hasOwnProperty.call(HARNESS_ALIASES, h)) canonical = HARNESS_ALIASES[h];
    if (canonical && !out.includes(canonical)) out.push(canonical);
  }
  return out;
}

// Config directory for a harness under a home directory
// (opts: { homedir } via config.homeDirOf). Throws on unknown.
function harnessConfigDir(harness, opts = {}) {
  const canonical = normalizeHarness(harness);
  return path.join(homeDirOf(opts), ...HARNESSES[canonical].configDirSegments);
}

// Config file a writer manages for a harness. Throws on unknown.
function harnessConfigFile(harness, opts = {}) {
  const canonical = normalizeHarness(harness);
  return path.join(homeDirOf(opts), ...HARNESSES[canonical].configFileSegments);
}

// Agent-hook event names: 'stop' stays 'stop', everything else (including
// missing) is 'post-edit' (agent-hook.cjs semantics, moved here).
function normalizeEventName(event) {
  const e = String(event || 'post-edit').trim().toLowerCase();
  return e === 'stop' ? 'stop' : 'post-edit';
}

module.exports = {
  HARNESSES,
  HARNESS_NAMES,
  HARNESS_ALIASES,
  normalizeHarness,
  normalizeHarnessOrClaude,
  parseHarnessList,
  harnessConfigDir,
  harnessConfigFile,
  normalizeEventName,
};
