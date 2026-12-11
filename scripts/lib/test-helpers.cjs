'use strict';
// Shared test fixtures for this repo's node:test suites (CORE-10, hooks-11,
// LINT-8, SETUP-18). Test-only: no runtime file requires this module, and
// node --test discovery (*.test.cjs) does not pick it up as a suite.
// Everything here works in temp directories only and never spawns a real
// tool: runners are injected fakes.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharedFs = require('./fs.cjs');
const { parseSecretsTemplate } = require('./secrets.cjs');
const { AGENT_HOOK_SCRIPT } = require('./config.cjs');

const FAKE_LINTER_DIR = path.join(__dirname, '..', 'obsidian-linter', 'fixtures', 'fake-linter');
const FAKE_NODE = process.platform === 'win32'
  ? 'C:\\Users\\user\\AppData\\Local\\mise\\installs\\node\\26\\node.exe'
  : '/home/user/.local/share/mise/installs/node/26/bin/node';

// Create a temp dir and return its path (existing test copies returned the
// path string; cleanup is cleanupDir / withTmpDir below).
function tmpDir(prefix = 'vault-tools-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), String(prefix)));
}

function cleanupDir(dir) {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}

// Run fn(dir) with a fresh temp dir, always cleaning up afterwards.
// Async-aware: returns a promise for fn's result.
async function withTmpDir(prefix, fn) {
  let p = prefix;
  let f = fn;
  if (typeof p === 'function') { f = p; p = 'vault-tools-'; }
  const dir = tmpDir(p);
  try {
    return await f(dir);
  } finally {
    cleanupDir(dir);
  }
}

// Options pointing a home-based writer at a fake home without touching any
// real tool resolution (writers.test baseOpts shape): a fake stable node
// path, the real agent-hook script path, and existsSync always true.
function fakeHomeOpts(home, extra = {}) {
  return {
    homedir: home,
    nodePath: FAKE_NODE,
    scriptPath: AGENT_HOOK_SCRIPT,
    existsSync: () => true,
    ...extra,
  };
}

// Write a note under a vault (creating parent dirs), optionally setting an
// exact mtime. rel may use '/' or OS separators. Returns the absolute path.
function writeNote(vaultDir, rel, content = '# Note\n\nBody\n', mtimeMs) {
  const abs = path.join(vaultDir, ...String(rel).split(/[\\/]+/).filter(Boolean));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  if (mtimeMs !== undefined) {
    const d = new Date(mtimeMs);
    fs.utimesSync(abs, d, d);
  }
  return abs;
}

// Create a vault directory under root and return its config-object shape
// (lint-then-sync.test makeVault): { folder, remoteVault, path, sync }.
// overrides shallow-merge at the top level, with sync merged over defaults.
function makeVault(root, folder = 'Notes', overrides = {}) {
  const vaultPath = path.join(root, folder);
  fs.mkdirSync(vaultPath, { recursive: true });
  const vault = {
    folder,
    remoteVault: folder,
    path: vaultPath,
    sync: { mode: 'bidirectional', configs: ['app', 'community-plugin', 'community-plugin-data'] },
  };
  return {
    ...vault,
    ...overrides,
    sync: { ...vault.sync, ...(overrides.sync || {}) },
  };
}

// Seed the fake-linter fixture plugin into a vault: copies every file in
// the fixture dir (currently main.js/manifest.json/styles.css) into
// .obsidian/plugins/obsidian-linter/. With
// { mutateData }: read the canonical rules, mutate the parsed object, and
// write it as the vault's data.json (lint.test installFakeLinter shape).
// Returns the plugin dir.
function installFakeLinter(vaultDir, opts = {}) {
  const fixtureDir = opts.fixtureDir || FAKE_LINTER_DIR;
  const pluginDir = path.join(vaultDir, '.obsidian', 'plugins', 'obsidian-linter');
  fs.mkdirSync(pluginDir, { recursive: true });
  for (const entry of fs.readdirSync(fixtureDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    fs.copyFileSync(path.join(fixtureDir, entry.name), path.join(pluginDir, entry.name));
  }
  if (typeof opts.mutateData === 'function') {
    const canonical = path.join(__dirname, '..', '..', 'rules', 'obsidian-linter', 'data.json');
    const data = JSON.parse(fs.readFileSync(canonical, 'utf8'));
    opts.mutateData(data);
    fs.writeFileSync(path.join(pluginDir, 'data.json'), JSON.stringify(data, null, 2), 'utf8');
  }
  return pluginDir;
}

// Seed a fake linter whose runLinterFile throws for one named vault-relative
// file (the broken-YAML subprocess test shape): installs the fake fixture,
// then patches its runLinterFile to throw `message` when file.path matches
// `file` exactly. opts: { file = 'Broken.md', message, fixtureDir }.
// Returns the plugin dir.
function installThrowingLinter(vaultDir, opts = {}) {
  const throwFor = opts.file !== undefined ? String(opts.file) : 'Broken.md';
  const message = opts.message !== undefined ? String(opts.message) : 'YAML parse error: unexpected token';
  const pluginDir = installFakeLinter(vaultDir, { fixtureDir: opts.fixtureDir });
  const mainJs = path.join(pluginDir, 'main.js');
  const src = fs.readFileSync(mainJs, 'utf8');
  const needle = 'async runLinterFile(file) {';
  if (!src.includes(needle)) {
    throw new Error(`installThrowingLinter: fake linter fixture has no runLinterFile to patch (${mainJs})`);
  }
  const guard = `${needle}\n    if (file.path === ${JSON.stringify(throwFor)}) throw new Error(${JSON.stringify(message)});`;
  fs.writeFileSync(mainJs, src.replace(needle, guard), 'utf8');
  return pluginDir;
}

// Recording fake runner for the (cmd, args, opts) => result shape used by
// sync/common/ob runners. calls entries are [cmd, ...args] arrays (the
// shape existing fakes record and assert on). handler may be a function
// (cmd, args, opts) => result (may throw), a plain result object returned
// as-is (shallow-copied), or omitted for a {status: 0, out: ''} success.
function recordingRun(handler) {
  const calls = [];
  const run = (cmd, args = [], opts) => {
    calls.push([cmd, ...(args || [])]);
    if (typeof handler === 'function') return handler(cmd, args, opts);
    if (handler && typeof handler === 'object') return { ...handler };
    return { status: 0, out: '', stdout: '', stderr: '', error: null };
  };
  return { run, calls };
}

// Fake `op run` batch runner for secrets (superset of the three copies):
// fakeRunBatch({ byRef = {}, byName = {}, overrides = {}, calls } = {})
// returns a runBatch(tmpFile, names) function. Resolution per name:
// overrides[name] first; then the reference read from the temp env file
// looked up in byRef (ref -> value); then byName[name], which is either a
// reference (looked up in byRef) or a direct value. Missing resolves to
// null. When calls (an array) is supplied, each invocation records
// { tmpFile, names, content } (content is the references-only temp file).
function fakeRunBatch(spec = {}) {
  const byRef = spec.byRef || {};
  const byName = spec.byName || {};
  const overrides = spec.overrides || {};
  const calls = spec.calls;
  return (tmpFile, names) => {
    const content = fs.readFileSync(tmpFile, 'utf8');
    const parsed = parseSecretsTemplate(content);
    if (Array.isArray(calls)) calls.push({ tmpFile, names: [...names], content });
    const out = {};
    for (const name of names) {
      if (Object.prototype.hasOwnProperty.call(overrides, name)) {
        out[name] = overrides[name] === undefined ? null : overrides[name];
        continue;
      }
      let value = null;
      const ref = parsed[name];
      if (ref !== undefined && Object.prototype.hasOwnProperty.call(byRef, ref)) {
        value = byRef[ref];
      } else if (Object.prototype.hasOwnProperty.call(byName, name)) {
        const named = byName[name];
        if (Object.prototype.hasOwnProperty.call(byRef, named)) value = byRef[named];
        else if (typeof named === 'string' && named.startsWith('op')) value = null;
        else value = named;
      }
      out[name] = value === undefined ? null : value;
    }
    return { status: 0, out: JSON.stringify(out) };
  };
}

// Log capture for tests: { lines, log, error, text() }; error() appends to
// the same lines (collector), text() joins with '\n'.
function collectLogs() {
  const lines = [];
  return {
    lines,
    log: (m) => lines.push(String(m)),
    error: (m) => lines.push(String(m)),
    text: () => lines.join('\n'),
  };
}

// Build a 1Password-style reference from segments (placeholder segments in
// tests, e.g. opRef('<vault>', '<item>', 'password')). Built by
// concatenation so no literal reference shape sits in tracked fixtures.
function opRef(vault, item, field) {
  const parts = [vault, item, field].filter((p) => p !== undefined && p !== null && p !== '');
  return `${'op'}://${parts.join('/')}`;
}

// Test JSON IO (writers.test readJson/writeJson shapes): readJson delegates
// to lib/fs readJson (throws on missing/malformed); writeJson creates
// parents and writes the shared serialized form.
function readJson(file) {
  return sharedFs.readJson(file);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(path.resolve(String(file))), { recursive: true });
  fs.writeFileSync(file, sharedFs.serializeJson(value), 'utf8');
  return file;
}

module.exports = {
  FAKE_LINTER_DIR,
  FAKE_NODE,
  tmpDir,
  cleanupDir,
  withTmpDir,
  fakeHomeOpts,
  writeNote,
  makeVault,
  installFakeLinter,
  installThrowingLinter,
  recordingRun,
  fakeRunBatch,
  collectLogs,
  opRef,
  readJson,
  writeJson,
};
