#!/usr/bin/env node
// Headless runner for a vault's own Obsidian Linter plugin.
//
// It loads <vault>/.obsidian/plugins/obsidian-linter/main.js (the exact bundle the app runs) with
// a minimal stub of the `obsidian` module, loads settings from that plugin's data.json (falling
// back to this repo's canonical rules/obsidian-linter/data.json), and calls the plugin's own
// shouldIgnoreFile() + runLinterFile() for each note. So results match what the app writes.
//
// Usage:
//   node lint.cjs [--vault <dir>] [--check] [--diff] [--quiet] [--json] [paths...]
//   node lint.cjs --hook [--sweep] [--vault <dir>]   Agent hook (Claude Code / Gemini / agy): reads JSON on stdin
//   node lint.cjs --format-ts-json                   Format JSON array of ISO timestamps on stdin using Linter's moment + TZ
//
// --vault <dir>  target vault directory (default: OBSIDIAN_VAULT env, or the configured
//                vault containing the target path / current working directory).
// --check        report files Linter would change, change nothing, exit 1 if any.
// --diff         print a line diff of each change (combine with --check for a dry run).
// --json         print {considered, changed, errors, version} as JSON on stdout instead of
//                the human summary (used by lint-then-sync's subprocess path).
// Exit codes: 0 ok, 1 --check found changes, 2 a note could not be linted (e.g. invalid YAML).
//
// Run it with the mise-pinned Node (`mise run lint`): its tzdata must know the local
// zone's current rules, or timestamps get a different UTC offset than the app writes.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const configLib = require('../lib/config.cjs');
const fsLib = require('../lib/fs.cjs');
const cliLib = require('../lib/cli.cjs');
const processLib = require('../lib/process.cjs');
const {
  lineDiff,
  isMarkdownPath,
  isHiddenRel,
  toVaultRel,
  collectTargetFiles,
  collectChangedMdInVault,
  extractHookFilePaths,
  formatLintResult,
} = require('./lint-shared.cjs');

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
  const r = processLib.runSync('tzutil', ['/g'], { timeout: 10000 });
  if (r.status === 0) {
    const winId = r.out.trim();
    if (WINDOWS_TO_IANA[winId]) process.env.TZ = WINDOWS_TO_IANA[winId];
    else if (winId) console.error(`obsidian-linter: unknown Windows time zone "${winId}"; set TZ to an IANA name.`);
  }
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

const CANONICAL_RULES_DATA = configLib.CANONICAL_RULES_DATA;
const VAULT_CONFIG_DIR = '.obsidian';

const USAGE = 'Usage: node lint.cjs [--vault <dir>] [--check] [--diff] [--quiet] [--json] [paths...]\n'
  + '       node lint.cjs --hook [--sweep] [--vault <dir>]\n'
  + '       node lint.cjs --format-ts-json';

// The vault being linted; set by main() via lib/config resolveVaultDir
// (vaultArg by configured name or adhoc path with ~ expanded, then the
// OBSIDIAN_VAULT override, then the configured vault containing the first
// target path / cwd).
let VAULT = null;

// The plugin bundle always comes from the TARGET vault's own
// .obsidian/plugins/obsidian-linter/ directory.
function resolvePluginDir(vaultDir = VAULT) {
  if (!vaultDir) return null;
  return path.join(vaultDir, VAULT_CONFIG_DIR, 'plugins', 'obsidian-linter');
}

// Settings come from the target vault's plugin data.json, falling back to this
// repo's canonical rules (rules/obsidian-linter/data.json).
function resolvePluginDataPath(vaultDir = VAULT) {
  if (vaultDir) {
    const targetData = path.join(vaultDir, VAULT_CONFIG_DIR, 'plugins', 'obsidian-linter', 'data.json');
    if (fs.existsSync(targetData)) return targetData;
  }
  return CANONICAL_RULES_DATA;
}

// Never-throw config for vault resolution: a broken local config degrades to
// adhoc --vault / OBSIDIAN_VAULT / extra-vaults operation (the hook fast
// path's contract). TODO(lib): loadConfigSafe was not built in wave 1.
function loadConfigSafe(opts = {}) {
  try {
    return configLib.loadConfig(opts);
  } catch {
    return null;
  }
}

function resolveVault(vaultArg, cfg, opts = {}) {
  return configLib.resolveVaultDir(vaultArg, cfg, { env: process.env, ...opts });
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
  async loadData() { return fsLib.readJson(resolvePluginDataPath(VAULT)); }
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
function makeTFile(abs) {
  const st = fs.statSync(abs);
  const f = new TFile();
  f.path = toVaultRel(VAULT, abs);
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
let JSON_MODE = false;

const app = {
  vault: {
    read: async (f) => fs.readFileSync(f.__abs, 'utf8'),
    cachedRead: async (f) => fs.readFileSync(f.__abs, 'utf8'),
    modify: async (f, data) => {
      changed.push(f.path);
      if (DIFF && !JSON_MODE) console.log(`--- ${f.path}\n${lineDiff(fs.readFileSync(f.__abs, 'utf8').replace(/\r\n/g, '\n'), data)}`);
      if (!CHECK) fs.writeFileSync(f.__abs, data, 'utf8');
    },
    process: async (f, fn) => { const d = fn(fs.readFileSync(f.__abs, 'utf8')); await app.vault.modify(f, d); return d; },
    getConfig: () => undefined,
    configDir: VAULT_CONFIG_DIR,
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
  const manifest = fsLib.readJson(manifestPath);
  const mod = require(mainJs);
  const LinterPlugin = mod.default || mod;
  const plugin = new LinterPlugin(app, manifest);
  await plugin.loadSettings();
  return { plugin, manifest };
}

// Targets are resolved cwd-first (vault-relative fallback), deduplicated and
// sorted by collectTargetFiles in lint-shared.cjs; unreadable subdirectories
// are skipped instead of aborting the run.
function collect(args) {
  return collectTargetFiles(VAULT, args, { cwd: process.cwd() });
}

function formatTimestampsWithLinter(isoList, vaultDir = VAULT) {
  const data = fsLib.readJson(resolvePluginDataPath(vaultDir));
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
  let parsed;
  try {
    parsed = cliLib.parseArgs(process.argv.slice(2), {
      booleans: ['check', 'diff', 'quiet', 'hook', 'sweep', 'json', 'format-ts-json'],
      values: ['vault'],
    });
  } catch (err) {
    console.error(`${cliLib.errorText(err)}\n${USAGE}`);
    return 2;
  }
  const { flags, values, rest: initialTargets } = parsed;
  const vaultArg = values.vault;
  const cfg = loadConfigSafe();

  if (flags.help) {
    console.log(USAGE);
    return 0;
  }

  if (flags.formatTsJson) {
    VAULT = resolveVault(vaultArg, cfg, { cwd: process.cwd() });
    const raw = await cliLib.readStdin();
    const list = JSON.parse(raw || '[]');
    const out = formatTimestampsWithLinter(Array.isArray(list) ? list : []);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  }

  let targets = initialTargets;
  CHECK = flags.check;
  DIFF = flags.diff;
  JSON_MODE = flags.json;
  const hook = flags.hook;
  const sweep = flags.sweep;
  const quiet = flags.quiet || hook || JSON_MODE;

  if (hook) {
    let payload = null;
    try {
      const stdinText = await cliLib.readStdin();
      if (stdinText.trim()) payload = JSON.parse(stdinText);
    } catch { payload = null; }

    // All .md paths in the payload (not just the first); files outside the
    // one resolved vault are filtered by the vault-relative check below.
    const filePaths = extractHookFilePaths(payload).filter(isMarkdownPath);
    if (filePaths.length && !sweep) {
      const absList = filePaths.map((fp) => path.resolve(fp));
      const matchedVault = resolveVault(vaultArg, cfg, { targetPath: absList[0], cwd: process.cwd() });
      if (!matchedVault) return 0;
      VAULT = matchedVault;
      targets = absList;
    } else {
      // Stop sweep or Bash/run_command tool without direct file paths:
      // lint changed .md files if cwd (or --vault) is inside a configured vault.
      const cwdCandidate = (payload && payload.cwd) || process.cwd();
      const matchedVault = resolveVault(vaultArg, cfg, { cwd: cwdCandidate });
      if (!matchedVault) return 0;
      VAULT = matchedVault;
      targets = collectChangedMdInVault(VAULT);
      if (targets.length === 0) return 0;
    }
  } else {
    VAULT = resolveVault(vaultArg, cfg, { targetPath: targets[0], cwd: process.cwd() });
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
    const rel = toVaultRel(VAULT, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel) || isHiddenRel(rel)) continue;
    const f = makeTFile(abs);
    if (!plugin.isMarkdownFile(f) || plugin.shouldIgnoreFile(f)) continue;
    considered++;
    try {
      await plugin.runLinterFile(f);
    } catch (e) {
      errors.push(`${rel}: ${cliLib.errorText(e)}`);
    }
  }
  if (JSON_MODE) {
    process.stdout.write(`${JSON.stringify({ considered, changed, errors, version: manifest.version })}\n`);
  } else {
    formatLintResult({ considered, changed, errors, version: manifest.version, check: CHECK, quiet, hook });
  }
  if (errors.length) {
    // In --hook mode, exit 2 makes Claude Code show this to the agent so it fixes the note
    // (typically invalid YAML frontmatter, which Linter cannot parse and therefore skips).
    return 2;
  }
  if (CHECK && changed.length) return 1;
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(2); });
}

module.exports = {
  formatTimestampsWithLinter,
};
