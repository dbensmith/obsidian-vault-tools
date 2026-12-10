#!/usr/bin/env node
// Headless runner for a vault's own Obsidian Linter plugin.
//
// It loads <vault>/.obsidian/plugins/obsidian-linter/main.js (the exact bundle the app runs) with
// a minimal stub of the `obsidian` module, loads settings from that plugin's data.json (falling
// back to this repo's canonical rules/obsidian-linter/data.json), and calls the plugin's own
// shouldIgnoreFile() + runLinterFile() for each note. So results match what the app writes.
//
// Usage:
//   node lint.cjs [--vault <dir>] [--check] [--diff] [--quiet] [paths...]
//   node lint.cjs --hook [--sweep] [--vault <dir>]   Agent hook (Claude Code / Gemini / agy): reads JSON on stdin
//   node lint.cjs --format-ts-json                   Format JSON array of ISO timestamps on stdin using Linter's moment + TZ
//
// --vault <dir>  target vault directory (default: OBSIDIAN_VAULT env, or the configured
//                vault containing the target path / current working directory).
// --check        report files Linter would change, change nothing, exit 1 if any.
// --diff         print a line diff of each change (combine with --check for a dry run).
// Exit codes: 0 ok, 1 --check found changes, 2 a note could not be linted (e.g. invalid YAML).
//
// Run it with the mise-pinned Node (`mise run lint`): its tzdata must know the local
// zone's current rules, or timestamps get a different UTC offset than the app writes.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');

// Timestamps must carry the same UTC offset Obsidian (Chromium) writes, or yaml-timestamp rewrites
// `created`/`updated` on every run. Node's ICU cannot map some newer Windows zone IDs (e.g.
// "Alberta Standard Time", permanent UTC-6) and silently falls back to the base offset. If that
// happens, translate the Windows zone to IANA. Linux/WSL read /etc/localtime and need nothing.
const WINDOWS_TO_IANA = {
  'Alberta Standard Time': 'America/Edmonton',
  'Mountain Standard Time': 'America/Edmonton',
  'Central Standard Time': 'America/Chicago',
  'Eastern Standard Time': 'America/Toronto',
  'Pacific Standard Time': 'America/Vancouver',
};
if (!process.env.TZ && process.platform === 'win32' && !Intl.DateTimeFormat().resolvedOptions().timeZone) {
  try {
    const winId = execFileSync('tzutil', ['/g'], { encoding: 'utf8' }).trim();
    if (WINDOWS_TO_IANA[winId]) process.env.TZ = WINDOWS_TO_IANA[winId];
    else console.error(`obsidian-linter: unknown Windows time zone "${winId}"; set TZ to an IANA name.`);
  } catch { /* leave Node's default */ }
}
// npm deps live per machine OUTSIDE the vault (Obsidian Sync would otherwise copy node_modules to
// every device). `mise run setup` installs them there from this folder's package-lock.json.
const DEPS_DIR = require('./deps-dir.cjs');
const depRequire = Module.createRequire(path.join(DEPS_DIR, 'package.json'));
let moment;
let decodeHTMLStrict;
try {
  moment = depRequire('moment');
  ({ decodeHTMLStrict } = depRequire('entities'));
} catch {
  console.error(`obsidian-linter: dependencies missing in ${DEPS_DIR} — run \`mise run setup\` first.`);
  // Never block an agent's edit because the tool is not installed yet.
  process.exit(process.argv.includes('--hook') ? 0 : 2);
}

const configLib = require('../lib/config.cjs');
const REPO_ROOT = configLib.REPO_ROOT;
const CANONICAL_RULES_DATA = configLib.CANONICAL_RULES_DATA;
const CONFIG_DIR = '.obsidian';

let VAULT = process.env.OBSIDIAN_VAULT ? path.resolve(process.env.OBSIDIAN_VAULT) : null;

// The plugin bundle always comes from the TARGET vault's own
// .obsidian/plugins/obsidian-linter/ directory.
function resolvePluginDir(vaultDir = VAULT) {
  if (!vaultDir) return null;
  return path.join(vaultDir, CONFIG_DIR, 'plugins', 'obsidian-linter');
}

// Settings come from the target vault's plugin data.json, falling back to this
// repo's canonical rules (rules/obsidian-linter/data.json).
function resolvePluginDataPath(vaultDir = VAULT) {
  if (vaultDir) {
    const targetData = path.join(vaultDir, CONFIG_DIR, 'plugins', 'obsidian-linter', 'data.json');
    if (fs.existsSync(targetData)) return targetData;
  }
  return CANONICAL_RULES_DATA;
}

function loadConfiguredVaults(opts = {}) {
  let vaults = [];
  try {
    vaults = configLib.loadConfig(opts).vaults.map((v) => v.path);
  } catch {
    vaults = [];
  }
  const env = opts.env || process.env;
  const extra = env.OBSIDIAN_LINT_EXTRA_VAULTS || '';
  if (extra) {
    for (const entry of extra.split(path.delimiter)) {
      if (entry.trim()) vaults.push(path.resolve(entry.trim()));
    }
  }
  return vaults;
}

function isPathInside(childPath, parentDir) {
  const rel = path.relative(parentDir, childPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function findVaultForPath(targetPath, vaults = loadConfiguredVaults()) {
  const abs = path.resolve(targetPath);
  // Match longest prefix first in case of nested paths.
  const sorted = [...vaults].sort((a, b) => b.length - a.length);
  for (const v of sorted) {
    if (isPathInside(abs, v)) return v;
  }
  return null;
}

// Vault resolution order: --vault, then OBSIDIAN_VAULT, then the configured
// vault containing the first target path, then the one containing `cwd`.
function resolveTargetVault(opts = {}) {
  const env = opts.env || process.env;
  if (opts.vaultArg) return path.resolve(opts.vaultArg);
  if (env.OBSIDIAN_VAULT) return path.resolve(env.OBSIDIAN_VAULT);
  const vaults = opts.vaults || loadConfiguredVaults({ env, ...opts.configOpts });
  const cwd = opts.cwd || process.cwd();
  for (const target of opts.targets || []) {
    const matched = findVaultForPath(path.resolve(cwd, target), vaults);
    if (matched) return matched;
  }
  return findVaultForPath(opts.cwd || process.cwd(), vaults);
}

function parseCliArgs(argv) {
  const flags = new Set();
  const targets = [];
  let vaultArg = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--vault' && argv[i + 1]) {
      vaultArg = argv[++i];
    } else if (a.startsWith('--vault=')) {
      vaultArg = a.slice('--vault='.length);
    } else if (a.startsWith('--')) {
      flags.add(a);
    } else {
      targets.push(a);
    }
  }
  return { flags, targets, vaultArg };
}

// ---------------------------------------------------------------------------------------------
// Minimal `obsidian` module. Only what the Linter touches on its load + lint-file code path is
// real; everything else is an inert class/function so module-level `class X extends Y` works.
// ---------------------------------------------------------------------------------------------
function inert() {
  const fn = function () {};
  return new Proxy(fn, {
    get: (t, p) => (p === 'prototype' ? t.prototype : p === Symbol.toPrimitive ? () => '' : inert()),
    apply: () => inert(),
    construct: () => inert(),
  });
}
class Component {
  load() {}
  unload() {}
  addChild(c) { return c; }
  register() {}
  registerEvent() {}
  registerDomEvent() {}
  registerInterval(i) { return i; }
}
class Plugin extends Component {
  constructor(app, manifest) { super(); this.app = app; this.manifest = manifest; }
  async loadData() { return JSON.parse(fs.readFileSync(resolvePluginDataPath(VAULT), 'utf8')); }
  async saveData() { /* never write plugin settings from the CLI */ }
  addCommand() {}
  addSettingTab() {}
  addRibbonIcon() { return inert(); }
  addStatusBarItem() { return inert(); }
  registerView() {}
  registerEditorSuggest() {}
  registerMarkdownPostProcessor() {}
}
class TAbstractFile {}
class TFile extends TAbstractFile {}
class TFolder extends TAbstractFile {}
class TExternalFile extends TFile {}
const real = {
  moment,
  Plugin,
  Component,
  TAbstractFile,
  TFile,
  TFolder,
  TExternalFile,
  normalizePath: (p) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, ''),
  getLanguage: () => 'en',
  debounce: (fn) => { const d = (...a) => fn(...a); d.cancel = () => d; d.run = () => undefined; return d; },
  Platform: { isDesktop: true, isMobile: false, isDesktopApp: true, isWin: process.platform === 'win32', isMacOS: process.platform === 'darwin', isLinux: process.platform === 'linux' },
  Notice: class { constructor() {} setMessage() { return this; } hide() {} },
  addIcon() {},
  setIcon() {},
  requestUrl: async () => { throw new Error('network disabled in headless linter'); },
};
const obsidianStub = new Proxy(real, { get: (t, p) => (p in t ? t[p] : inert()) });

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'obsidian') return obsidianStub;
  return origLoad.call(this, request, parent, isMain);
};
// Browser globals the bundle touches at load/lint time. The only DOM use on the lint path is
// micromark decoding a named character reference via `el.innerHTML = '&name;'; el.textContent`.
const fakeDocument = {
  createElement: () => {
    let html = '';
    return {
      set innerHTML(v) { html = String(v); },
      get innerHTML() { return html; },
      get textContent() { return decodeHTMLStrict(html); },
    };
  },
  cookie: '',
};
globalThis.document = fakeDocument;
const fakeNavigator = { userAgent: 'node', language: 'en' };
try {
  Object.defineProperty(globalThis, 'navigator', { value: fakeNavigator, configurable: true, writable: true });
} catch { /* Node 21+ may expose a non-writable getter */ }
globalThis.window = {
  document: fakeDocument,
  moment,
  navigator: fakeNavigator,
  setTimeout,
  clearTimeout,
  open() {},
};

// ---------------------------------------------------------------------------------------------
// Vault adapter backed by the real file system.
// ---------------------------------------------------------------------------------------------
function toVaultPath(abs) { return path.relative(VAULT, abs).split(path.sep).join('/'); }
function makeTFile(abs) {
  const st = fs.statSync(abs);
  const f = new TFile();
  f.path = toVaultPath(abs);
  f.name = path.basename(abs);
  f.extension = path.extname(abs).slice(1);
  f.basename = path.basename(abs, path.extname(abs));
  // Obsidian reports birth time as ctime; it is 0 on file systems without birth time (Linux),
  // in which case Linter falls back to "now" — same as the app.
  f.stat = { ctime: Math.round(st.birthtimeMs || 0), mtime: Math.round(st.mtimeMs), size: st.size };
  f.__abs = abs;
  return f;
}
const changed = [];
let CHECK = false;
let DIFF = false;

// Small LCS line diff for --diff (notes are small; no dependency needed).
function lineDiff(a, b) {
  const x = a.split('\n');
  const y = b.split('\n');
  const n = x.length;
  const m = y.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = x[i] === y[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push(`  ${i + 1}- ${x[i++]}`); else out.push(`  ${i + 1}+ ${y[j++]}`);
  }
  while (i < n) out.push(`  ${i + 1}- ${x[i++]}`);
  while (j < m) out.push(`  ${n}+ ${y[j++]}`);
  return out.join('\n');
}
const app = {
  vault: {
    read: async (f) => fs.readFileSync(f.__abs, 'utf8'),
    cachedRead: async (f) => fs.readFileSync(f.__abs, 'utf8'),
    modify: async (f, data) => {
      changed.push(f.path);
      if (DIFF) console.log(`--- ${f.path}\n${lineDiff(fs.readFileSync(f.__abs, 'utf8').replace(/\r\n/g, '\n'), data)}`);
      if (!CHECK) fs.writeFileSync(f.__abs, data, 'utf8');
    },
    process: async (f, fn) => { const d = fn(fs.readFileSync(f.__abs, 'utf8')); await app.vault.modify(f, d); return d; },
    getConfig: () => undefined,
    configDir: CONFIG_DIR,
    adapter: { get basePath() { return VAULT; } },
  },
  workspace: { on: () => ({}), offref() {}, getActiveFile: () => null, detachLeavesOfType() {} },
  metadataCache: { on: () => ({}), getFileCache: () => null },
  commands: { commands: {} },
};

async function loadLinter() {
  const pluginDir = resolvePluginDir(VAULT);
  const mainJs = pluginDir ? path.join(pluginDir, 'main.js') : null;
  if (!pluginDir || !fs.existsSync(mainJs)) {
    throw new Error(
      `Obsidian Linter plugin main.js not found${pluginDir ? ` in ${pluginDir}` : ''} — ` +
      `install/enable the Obsidian Linter plugin in vault "${VAULT || '(none)'}" first`
    );
  }
  const manifestPath = path.join(pluginDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Obsidian Linter plugin manifest.json not found in ${pluginDir} — install/enable the Obsidian Linter plugin in vault "${VAULT}"`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const mod = require(mainJs);
  const LinterPlugin = mod.default || mod;
  const plugin = new LinterPlugin(app, manifest);
  await plugin.loadSettings();
  return { plugin, manifest };
}

// ---------------------------------------------------------------------------------------------
// File selection: Markdown files in the vault, skipping dot-folders/files (Obsidian does not index
// them, so the in-app Linter never sees them) and node_modules.
// ---------------------------------------------------------------------------------------------
function isHidden(rel) { return rel.split('/').some((seg) => seg.startsWith('.') || seg === 'node_modules'); }
function walk(dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(abs, out);
    else if (ent.isFile()) out.push(abs);
  }
  return out;
}
function collect(args) {
  if (args.length === 0) return walk(VAULT, []);
  const out = [];
  for (const a of args) {
    const abs = path.resolve(a);
    if (!fs.existsSync(abs)) continue;
    if (fs.statSync(abs).isDirectory()) walk(abs, out);
    else out.push(abs);
  }
  return out;
}

function collectChangedMdInVault(vaultDir, recentWindowMs = 120000) {
  if (fs.existsSync(path.join(vaultDir, '.git'))) {
    try {
      const out = execFileSync('git', ['-C', vaultDir, 'status', '--porcelain', '-uall'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
      });
      const files = [];
      for (const rawLine of out.split(/\r?\n/)) {
        if (!rawLine || rawLine.length < 4) continue;
        const status = rawLine.slice(0, 2);
        if (status.includes('D')) continue;
        let rel = rawLine.slice(3).trim();
        if (rel.includes(' -> ')) rel = rel.split(' -> ').pop().trim();
        if (rel.startsWith('"') && rel.endsWith('"')) {
          try { rel = JSON.parse(rel); } catch { rel = rel.slice(1, -1); }
        }
        if (!rel.toLowerCase().endsWith('.md')) continue;
        const abs = path.resolve(vaultDir, rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) files.push(abs);
      }
      return files;
    } catch { /* fall back to mtime scan */ }
  }
  const cutoff = Date.now() - recentWindowMs;
  const all = walk(vaultDir, []);
  return all.filter((abs) => {
    if (!abs.toLowerCase().endsWith('.md')) return false;
    try { return fs.statSync(abs).mtimeMs >= cutoff; } catch { return false; }
  });
}

function extractHookFilePath(payload) {
  if (!payload || typeof payload !== 'object') return undefined;
  const ti = payload.tool_input || payload.toolInput || {};
  return ti.file_path || ti.Path || ti.path || ti.TargetFile || payload.file_path;
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

function formatTimestampsWithLinter(isoList, vaultDir = VAULT) {
  const data = JSON.parse(fs.readFileSync(resolvePluginDataPath(vaultDir), 'utf8'));
  const rawFmt = (data.ruleConfigs && data.ruleConfigs['yaml-timestamp'] && data.ruleConfigs['yaml-timestamp'].format) || '"YYYY-MM-DDTHH:mm:ssZ"';
  const fmt = rawFmt.replace(/^"|"$/g, '');
  return isoList.map((v) => {
    if (!v) return null;
    const m = moment(v);
    if (!m.isValid()) return null;
    return { formatted: m.format(fmt), epochMs: m.valueOf() };
  });
}

async function main() {
  const { flags, targets: initialTargets, vaultArg } = parseCliArgs(process.argv.slice(2));
  if (vaultArg) VAULT = path.resolve(vaultArg);

  if (flags.has('--format-ts-json')) {
    const raw = await readStdin();
    const list = JSON.parse(raw || '[]');
    const out = formatTimestampsWithLinter(Array.isArray(list) ? list : []);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  }

  let targets = initialTargets;
  CHECK = flags.has('--check');
  DIFF = flags.has('--diff');
  const hook = flags.has('--hook');
  const sweep = flags.has('--sweep');
  const quiet = flags.has('--quiet') || hook;

  if (hook) {
    let payload = null;
    try {
      const stdinText = await readStdin();
      if (stdinText.trim()) payload = JSON.parse(stdinText);
    } catch { payload = null; }

    const filePath = extractHookFilePath(payload);
    if (filePath && !sweep) {
      if (!String(filePath).toLowerCase().endsWith('.md')) return 0;
      const abs = path.resolve(filePath);
      const matchedVault = resolveTargetVault({ vaultArg, targets: [abs] });
      if (!matchedVault) return 0;
      VAULT = matchedVault;
      targets = [abs];
    } else {
      // Stop sweep or Bash/run_command tool without a direct file_path:
      // lint changed .md files if cwd (or --vault) is inside a configured vault.
      const cwdCandidate = (payload && payload.cwd) || process.cwd();
      const matchedVault = resolveTargetVault({ vaultArg, cwd: cwdCandidate });
      if (!matchedVault) return 0;
      VAULT = matchedVault;
      targets = collectChangedMdInVault(VAULT);
      if (targets.length === 0) return 0;
    }
  } else if (!VAULT) {
    VAULT = resolveTargetVault({ vaultArg, targets });
    if (!VAULT) {
      console.error(
        'obsidian-linter: could not determine the vault to lint — pass --vault <dir>, set OBSIDIAN_VAULT, ' +
        'or configure the vault in config/sync.config.local.json (see config/sync.config.local.example.json) ' +
        'and run from inside it or pass a path inside it.'
      );
      return 2;
    }
  }

  const { plugin, manifest } = await loadLinter();
  let considered = 0;
  const errors = [];
  for (const abs of collect(targets)) {
    const rel = toVaultPath(abs);
    if (rel.startsWith('..') || path.isAbsolute(rel) || isHidden(rel)) continue;
    const f = makeTFile(abs);
    if (!plugin.isMarkdownFile(f) || plugin.shouldIgnoreFile(f)) continue;
    considered++;
    try {
      await plugin.runLinterFile(f);
    } catch (e) {
      errors.push(`${rel}: ${e && e.message ? e.message : e}`);
    }
  }
  if (!quiet || changed.length) {
    const verb = CHECK ? 'would change' : 'changed';
    for (const c of changed) console.log(`${verb}: ${c}`);
    if (!quiet) console.log(`Obsidian Linter ${manifest.version}: ${considered} file(s) checked, ${changed.length} ${verb}, ${errors.length} error(s).`);
  }
  if (errors.length) {
    // In --hook mode, exit 2 makes Claude Code show this to the agent so it fixes the note
    // (typically invalid YAML frontmatter, which Linter cannot parse and therefore skips).
    console.error(`${hook ? 'Obsidian Linter could not lint this note; fix it:\n' : ''}${errors.map((e) => `obsidian-linter: ${e}`).join('\n')}`);
    return 2;
  }
  if (CHECK && changed.length) return 1;
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(2); });
}

module.exports = {
  REPO_ROOT,
  CANONICAL_RULES_DATA,
  resolvePluginDir,
  resolvePluginDataPath,
  loadConfiguredVaults,
  parseCliArgs,
  findVaultForPath,
  resolveTargetVault,
  extractHookFilePath,
  collectChangedMdInVault,
  formatTimestampsWithLinter,
  lineDiff,
  get VAULT() { return VAULT; },
};
