#!/usr/bin/env node
'use strict';
// CLI-first Obsidian Linter runner.
//
// On desktop machines, lints notes by calling each target vault's own Obsidian Linter plugin
// directly inside the Obsidian desktop app via the official Obsidian CLI (`Obsidian.com` on
// Windows, `obsidian` on macOS/Linux), launching the app if needed and targeting the vault by
// name. Falls back to `lint.cjs` (headless Node runner reading the target vault's own data.json)
// on headless machines or when the CLI/app/vault registration is unavailable.
//
// Usage:
//   node obsidian-lint.cjs [--vault <dir|name>] [--all] [--check] [--diff] [--quiet]
//                          [--backend auto|cli|headless] [--no-launch] [paths...]
//   node obsidian-lint.cjs --hook [--sweep] [--vault <dir>]
//   node obsidian-lint.cjs --format-ts-json
//
// Exit codes: 0 ok, 1 --check found changes, 2 error (e.g. invalid YAML or CLI failure).

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const obsidianApp = require('../obsidian-app.cjs');

const configLib = require('../lib/config.cjs');
const cliLib = require('../lib/cli.cjs');
const processLib = require('../lib/process.cjs');
const { parseEvalOutput } = require('../lib/obsidian-eval.cjs');
const {
  isMarkdownPath,
  isHiddenRel,
  toVaultRel,
  collectTargetFiles,
  collectChangedMdInVault,
  extractHookFilePaths,
  formatLintResult,
} = require('./lint-shared.cjs');

const LINT_FALLBACK = path.join(__dirname, 'lint.cjs');
const EVAL_BATCH_SIZE = 40;

const USAGE = 'Usage: node obsidian-lint.cjs [--vault <dir|name>] [--all] [--check] [--diff] [--quiet]\n'
  + '                          [--backend auto|cli|headless] [--no-launch] [paths...]\n'
  + '       node obsidian-lint.cjs --hook [--sweep] [--vault <dir>]';

const {
  readObsidianJson,
  findObsidianCli,
  runObsidianCli,
  ensureObsidianRunning,
} = obsidianApp;

// Never-throw config (LINT-10): a broken synced config must not stop the
// linter from running against an adhoc --vault / OBSIDIAN_VAULT. The stub
// is built through the same defaults loadConfig uses, with {hostname}
// substituted (the old stub kept the literal placeholder).
// TODO(lib): loadConfigSafe was not built in wave 1; keep this local until it is.
function loadConfigSafe(opts = {}) {
  try {
    return configLib.loadConfig(opts);
  } catch {
    return {
      repoRoot: configLib.REPO_ROOT,
      rootPath: configLib.resolveRootPath('~/Obsidian'),
      role: 'auto',
      deviceName: `${os.hostname()} (headless)`,
      defaults: {},
      vaults: [],
    };
  }
}

function findRegisteredVault(vaultDir, obsJson = readObsidianJson()) {
  if (!obsJson || !obsJson.vaults || typeof obsJson.vaults !== 'object') return null;
  const targetKey = configLib.pathKey(vaultDir);
  for (const [id, entry] of Object.entries(obsJson.vaults)) {
    if (!entry || !entry.path) continue;
    if (configLib.pathKey(entry.path) === targetKey) {
      return { id, path: path.resolve(entry.path), name: path.basename(entry.path), open: Boolean(entry.open) };
    }
  }
  return null;
}

// Vault-relative .md paths for the CLI backend. Targets resolve cwd-first
// (vault-relative fallback), matching lint.cjs and the mise task docs;
// hidden paths and non-.md files are dropped, duplicates collapse.
function collectTargetRelPaths(vaultDir, targets) {
  const absList = collectTargetFiles(vaultDir, targets, { cwd: process.cwd() });
  const rels = [];
  const seen = new Set();
  for (const abs of absList) {
    const rel = toVaultRel(vaultDir, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || isHiddenRel(rel)) continue;
    if (!isMarkdownPath(rel)) continue;
    if (!seen.has(rel)) {
      seen.add(rel);
      rels.push(rel);
    }
  }
  return rels;
}

function openVaultUri(vaultDir, opts = {}) {
  return obsidianApp.openVaultMinimized(vaultDir, opts);
}

function ensureVaultLinterReady(cliPath, vaultName, vaultDir, opts = {}) {
  const runner = opts.runCli || runObsidianCli;
  const wait = opts.sleep || processLib.sleep;
  const readyCode = 'JSON.stringify({meta:!!app.metadataCache.initialized,linter:!!app.plugins?.plugins?.["obsidian-linter"],ver:app.plugins?.plugins?.["obsidian-linter"]?.manifest?.version||""})';

  const probe = () => {
    const r = runner(cliPath, [`vault=${vaultName}`, 'eval', `code=${readyCode}`], { timeout: 15000 });
    if (r.status !== 0) return { ok: false, err: r.out };
    const val = parseEvalOutput(r.stdout);
    if (!val) return { ok: false, err: r.out };
    try {
      return { ok: true, state: JSON.parse(val) };
    } catch {
      return { ok: false, err: r.out };
    }
  };
  const isReady = (p) => Boolean(p.ok && p.state.meta && p.state.linter);

  let p = probe();
  if (isReady(p)) return { ok: true, version: p.state.ver };

  if (!opts.noLaunch) {
    openVaultUri(vaultDir, { ...opts, cliPath, vaultName });
  }

  let lastErr = p.err || 'vault or obsidian-linter plugin not ready';
  const found = processLib.pollUntil(() => {
    p = probe();
    if (isReady(p)) return p;
    lastErr = p.ok ? JSON.stringify(p.state) : (p.err || lastErr);
    return null;
  }, {
    timeoutMs: opts.readyTimeoutMs ?? 30000,
    intervalMs: opts.pollMs ?? 500,
    sleep: wait,
  });
  if (found) return { ok: true, version: found.state.ver };
  return { ok: false, reason: `vault "${vaultName}" or obsidian-linter plugin not ready (${lastErr})` };
}

function buildBatchLintEvalCode(relPaths, { check = false, diff = false } = {}) {
  const pathsJson = JSON.stringify(relPaths);
  const checkLit = check ? 'true' : 'false';
  const diffLit = diff ? 'true' : 'false';
  return `(async()=>{const p=app.plugins.plugins["obsidian-linter"];if(!p)throw new Error("obsidian-linter plugin not loaded");const paths=${pathsJson};const check=${checkLit};const wantDiff=${diffLit};const targets=new Set(paths);const changed=[];const diffs={};const errors=[];let considered=0;const origModify=app.vault.modify.bind(app.vault);if(check){app.vault.modify=async(file,data,opts)=>{if(file&&targets.has(file.path)){changed.push(file.path);if(wantDiff)diffs[file.path]={after:data};return;}return origModify(file,data,opts);};}try{for(const rel of paths){const f=app.vault.getAbstractFileByPath(rel);if(!f||!p.isMarkdownFile(f)||p.shouldIgnoreFile(f))continue;considered++;const before=(check&&wantDiff)||!check?await app.vault.read(f):null;try{await p.runLinterFile(f);if(!check){const after=await app.vault.read(f);if(after!==before){changed.push(rel);if(wantDiff)diffs[rel]={before,after};}}else if(wantDiff&&diffs[rel]){diffs[rel].before=before;}}catch(e){errors.push(rel+": "+(e&&e.message?e.message:String(e)));}}}finally{if(check)app.vault.modify=origModify;}return JSON.stringify({considered,changed,diffs,errors,version:p.manifest?.version||""});})()`;
}

function lintVaultViaCli(vaultDir, relPaths, opts = {}) {
  const cliPath = opts.cliPath || findObsidianCli();
  if (!cliPath) return { fallback: true, reason: 'Obsidian CLI binary not found' };

  const obsJson = opts.obsJson !== undefined ? opts.obsJson : readObsidianJson();
  if (!obsJson || obsJson.cli !== true) {
    return { fallback: true, reason: 'Obsidian CLI not enabled in obsidian.json (Settings → General → Command line interface)' };
  }
  const reg = findRegisteredVault(vaultDir, obsJson);
  if (!reg) {
    return { fallback: true, reason: `vault "${vaultDir}" is not registered in obsidian.json` };
  }

  const running = ensureObsidianRunning(cliPath, opts);
  if (!running.ok) return { fallback: true, reason: running.reason };

  const ready = ensureVaultLinterReady(cliPath, reg.name, vaultDir, opts);
  if (!ready.ok) return { fallback: true, reason: ready.reason };

  const runner = opts.runCli || runObsidianCli;
  const batchSize = opts.batchSize || EVAL_BATCH_SIZE;
  const changed = [];
  const errors = [];
  const diffs = {};
  let considered = 0;
  let version = ready.version || '';

  for (let i = 0; i < relPaths.length; i += batchSize) {
    const slice = relPaths.slice(i, i + batchSize);
    const code = buildBatchLintEvalCode(slice, { check: opts.check, diff: opts.diff });
    const r = runner(cliPath, [`vault=${reg.name}`, 'eval', `code=${code}`], { timeout: 120000 });
    if (r.status !== 0) {
      return { fallback: false, exitCode: 2, considered, changed, errors: [`Obsidian CLI eval failed: ${r.out}`], diffs, version };
    }
    const raw = parseEvalOutput(r.stdout);
    if (!raw) {
      return { fallback: false, exitCode: 2, considered, changed, errors: [`Unexpected Obsidian CLI eval output: ${r.out}`], diffs, version };
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { fallback: false, exitCode: 2, considered, changed, errors: [`Invalid JSON from Obsidian CLI eval: ${raw.slice(0, 200)}`], diffs, version };
    }
    considered += parsed.considered || 0;
    if (parsed.version) version = parsed.version;
    for (const c of parsed.changed || []) changed.push(c);
    for (const e of parsed.errors || []) errors.push(e);
    if (parsed.diffs) Object.assign(diffs, parsed.diffs);
  }

  const exitCode = errors.length ? 2 : (opts.check && changed.length ? 1 : 0);
  return { fallback: false, exitCode, considered, changed, errors, diffs, version };
}

function runHeadlessFallback(argv, stdinText = null) {
  const r = processLib.runSync(process.execPath, [LINT_FALLBACK, ...argv], {
    input: stdinText === null ? undefined : stdinText,
    stdio: stdinText === null ? 'inherit' : ['pipe', 'inherit', 'inherit'],
  });
  return r.error || r.status < 0 ? 2 : r.status;
}

// Fallback subprocess args contain only flags lint.cjs accepts.
function fallbackArgsFor(vaultDir, { check, diff, quiet, targets }) {
  const args = ['--vault', vaultDir];
  if (check) args.push('--check');
  if (diff) args.push('--diff');
  if (quiet) args.push('--quiet');
  for (const t of targets) args.push(t);
  return args;
}

async function main(rawArgv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = cliLib.parseArgs(rawArgv, {
      booleans: ['check', 'diff', 'quiet', 'all', 'hook', 'sweep', 'no-launch', 'format-ts-json'],
      values: ['vault', 'backend'],
    });
  } catch (err) {
    console.error(`${cliLib.errorText(err)}\n${USAGE}`);
    return 2;
  }
  const { flags, values, rest: initialTargets } = parsed;
  const vaultArg = values.vault;
  const backend = values.backend || process.env.OBSIDIAN_LINT_BACKEND || 'auto';

  if (flags.help) {
    console.log(USAGE);
    return 0;
  }

  if (flags.formatTsJson) {
    const stdinText = await cliLib.readStdin();
    const args = ['--format-ts-json'];
    if (vaultArg) args.push('--vault', vaultArg);
    return runHeadlessFallback(args, stdinText);
  }

  const cfg = loadConfigSafe();
  const role = configLib.resolveMachineRole(cfg, { env: process.env });
  const check = flags.check;
  const diff = flags.diff;
  const hook = flags.hook;
  const sweep = flags.sweep;
  const quiet = flags.quiet || hook;
  const noLaunch = flags.noLaunch;
  const allVaults = flags.all;

  if (allVaults) {
    if (!cfg.vaults || cfg.vaults.length === 0) {
      console.error(`obsidian-lint: ${configLib.NO_VAULTS_MESSAGE}`);
      return 2;
    }
    let worstCode = 0;
    for (const v of cfg.vaults) {
      if (!fs.existsSync(v.path)) continue;
      const code = await runSingleVault(v.path, v.folder, {
        targets: [], backend, role, check, diff, hook: false, quiet, noLaunch,
        rawFallbackArgs: fallbackArgsFor(v.path, { check, diff, quiet, targets: [] }),
      });
      if (code > worstCode) worstCode = code;
    }
    return worstCode;
  }

  let vaultDir = configLib.resolveVaultDir(vaultArg, cfg, { targetPath: initialTargets[0], cwd: process.cwd() });
  let targets = initialTargets;

  if (hook) {
    const stdinText = await cliLib.readStdin();
    let payload = null;
    try { if (stdinText.trim()) payload = JSON.parse(stdinText); } catch { payload = null; }
    const filePaths = extractHookFilePaths(payload).filter(isMarkdownPath);
    if (filePaths.length && !sweep) {
      const absList = filePaths.map((fp) => path.resolve(fp));
      // Resolve the vault of the hook file itself (not the cwd-resolved
      // vault computed above, which was the LINT-1 preservation bug).
      const matched = configLib.resolveVaultDir(vaultArg, cfg, { targetPath: absList[0], cwd: process.cwd() });
      if (!matched) return 0;
      vaultDir = matched;
      targets = absList;
    } else {
      const cwdCandidate = (payload && payload.cwd) || process.cwd();
      const matched = configLib.resolveVaultDir(vaultArg, cfg, { cwd: cwdCandidate });
      if (!matched) return 0;
      vaultDir = matched;
      targets = collectChangedMdInVault(vaultDir);
      if (targets.length === 0) return 0;
    }
  } else if (!vaultDir) {
    console.error(
      'obsidian-lint: could not determine the vault to lint — pass --vault <dir|name>, set OBSIDIAN_VAULT, ' +
      `or configure the vault in config/sync.config.local.json (see config/sync.config.local.example.json). ${configLib.NO_VAULTS_MESSAGE}`
    );
    return 2;
  }

  return runSingleVault(vaultDir, '', {
    targets, backend, role, check, diff, hook, quiet, noLaunch,
    rawFallbackArgs: fallbackArgsFor(vaultDir, { check, diff, quiet, targets }),
  });
}

async function runSingleVault(vaultDir, vaultLabel, opts) {
  const { targets, backend, role, check, diff, hook, quiet, noLaunch, rawFallbackArgs } = opts;
  const forceHeadless = backend === 'headless' || (backend === 'auto' && role === 'headless');
  if (forceHeadless) {
    return runHeadlessFallback(rawFallbackArgs);
  }

  const relPaths = collectTargetRelPaths(vaultDir, targets);
  const prefix = vaultLabel ? `[${vaultLabel}] ` : '';
  if (relPaths.length === 0) {
    formatLintResult({
      considered: 0, changed: [], errors: [], version: '(CLI)',
      check, quiet, hook, prefix,
    });
    return 0;
  }

  const res = lintVaultViaCli(vaultDir, relPaths, { check, diff, noLaunch });
  if (res.fallback) {
    if (backend === 'cli') {
      console.error(`obsidian-lint: CLI backend required but unavailable: ${res.reason}`);
      return 2;
    }
    if (!quiet && !hook) {
      console.error(`obsidian-lint: CLI unavailable (${res.reason}); falling back to headless lint.cjs`);
    }
    return runHeadlessFallback(rawFallbackArgs);
  }

  formatLintResult({
    considered: res.considered,
    changed: res.changed,
    errors: res.errors,
    version: `${res.version || 'CLI'} (CLI)`,
    check, diff, quiet, hook, prefix,
    diffs: res.diffs,
  });
  return res.exitCode;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(2);
  });
}

module.exports = {
  lintVaultViaCli,
  main,
};
