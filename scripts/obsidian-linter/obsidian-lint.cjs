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
const { spawnSync } = require('node:child_process');
const obsidianApp = require('../obsidian-app.cjs');

const configLib = require('../lib/config.cjs');
const REPO_ROOT = configLib.REPO_ROOT;
const LINT_FALLBACK = path.join(__dirname, 'lint.cjs');
const EVAL_BATCH_SIZE = 40;

const {
  sleepSync,
  getObsidianJsonPath,
  readObsidianJson,
  findObsidianCli,
  findObsidianExe,
  runObsidianCli,
  ensureObsidianRunning,
} = obsidianApp;

function loadSyncConfig(opts = {}) {
  try {
    return configLib.loadConfig(opts);
  } catch {
    return {
      repoRoot: REPO_ROOT,
      rootPath: configLib.resolveRootPath('~/Obsidian'),
      role: 'auto',
      deviceName: '{hostname} (headless)',
      defaults: {},
      vaults: [],
    };
  }
}

function detectRole(cfg = loadSyncConfig()) {
  if (process.env.OBSIDIAN_MACHINE_ROLE === 'desktop' || process.env.OBSIDIAN_MACHINE_ROLE === 'headless') {
    return process.env.OBSIDIAN_MACHINE_ROLE;
  }
  try {
    const common = require('../obsidian-sync/common.cjs');
    if (typeof common.resolveMachineRole === 'function') return common.resolveMachineRole(cfg);
  } catch { /* standalone */ }
  if (cfg && (cfg.role === 'desktop' || cfg.role === 'headless')) return cfg.role;
  if (process.platform === 'win32' || process.platform === 'darwin') return 'desktop';
  return (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) ? 'desktop' : 'headless';
}

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function findRegisteredVault(vaultDir, obsJson = readObsidianJson()) {
  if (!obsJson || !obsJson.vaults || typeof obsJson.vaults !== 'object') return null;
  const targetNorm = normalizeForCompare(vaultDir);
  for (const [id, entry] of Object.entries(obsJson.vaults)) {
    if (!entry || !entry.path) continue;
    if (normalizeForCompare(entry.path) === targetNorm) {
      return { id, path: path.resolve(entry.path), name: path.basename(entry.path), open: Boolean(entry.open) };
    }
  }
  return null;
}

function parseArgs(argv) {
  const flags = new Set();
  const targets = [];
  let vaultArg = null;
  let backend = process.env.OBSIDIAN_LINT_BACKEND || 'auto';

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--vault' && argv[i + 1]) {
      vaultArg = argv[++i];
    } else if (a.startsWith('--vault=')) {
      vaultArg = a.slice('--vault='.length);
    } else if (a === '--backend' && argv[i + 1]) {
      backend = argv[++i];
    } else if (a.startsWith('--backend=')) {
      backend = a.slice('--backend='.length);
    } else if (a.startsWith('--')) {
      flags.add(a);
    } else {
      targets.push(a);
    }
  }
  return { flags, targets, vaultArg, backend };
}

function vaultPathOf(v, cfg = {}) {
  if (!v) return null;
  if (v.path) return path.resolve(v.path);
  if (cfg.rootPath && v.folder) return path.resolve(cfg.rootPath, v.folder);
  return null;
}

function vaultForPath(candidate, cfg) {
  if (!candidate) return null;
  const abs = path.resolve(candidate);
  const entries = (cfg.vaults || []).map((v) => vaultPathOf(v, cfg)).filter(Boolean);
  const sorted = entries.sort((a, b) => b.length - a.length);
  for (const root of sorted) {
    const rel = path.relative(root, abs);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return root;
  }
  return null;
}

// Resolution order: --vault (path or configured folder/remote name), then
// OBSIDIAN_VAULT, then the configured vault containing opts.targetPath,
// then the one containing opts.cwd. Returns null when none matches.
function resolveVaultDir(vaultArg, cfg = loadSyncConfig(), opts = {}) {
  if (vaultArg) {
    const wanted = String(vaultArg).toLowerCase();
    const byName = (cfg.vaults || []).find((v) =>
      String(v.folder || '').toLowerCase() === wanted ||
      String(v.remoteVault || '').toLowerCase() === wanted ||
      path.basename(String(v.path || '')).toLowerCase() === wanted
    );
    if (byName) return vaultPathOf(byName, cfg);
    return path.resolve(configLib.expandHome(vaultArg));
  }
  const env = opts.env || process.env;
  if (env.OBSIDIAN_VAULT) return path.resolve(env.OBSIDIAN_VAULT);
  return vaultForPath(opts.targetPath, cfg) || vaultForPath(opts.cwd || process.cwd(), cfg);
}

function isHiddenRel(rel) {
  return rel.split('/').some((seg) => seg.startsWith('.') || seg === 'node_modules');
}

function walkVaultMd(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walkVaultMd(abs, out);
    else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) out.push(abs);
  }
  return out;
}

function collectTargetRelPaths(vaultDir, targets) {
  const absList = [];
  if (!targets || targets.length === 0) {
    walkVaultMd(vaultDir, absList);
  } else {
    for (const t of targets) {
      const abs = path.isAbsolute(t) ? path.resolve(t) : path.resolve(vaultDir, t);
      if (!fs.existsSync(abs)) {
        const fromCwd = path.resolve(t);
        if (!fs.existsSync(fromCwd)) continue;
        if (fs.statSync(fromCwd).isDirectory()) walkVaultMd(fromCwd, absList);
        else absList.push(fromCwd);
        continue;
      }
      if (fs.statSync(abs).isDirectory()) walkVaultMd(abs, absList);
      else absList.push(abs);
    }
  }
  const rels = [];
  const seen = new Set();
  for (const abs of absList) {
    const rel = path.relative(vaultDir, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || isHiddenRel(rel)) continue;
    if (!rel.toLowerCase().endsWith('.md')) continue;
    if (!seen.has(rel)) {
      seen.add(rel);
      rels.push(rel);
    }
  }
  return rels;
}

function parseEvalOutput(stdout) {
  const idx = String(stdout || '').lastIndexOf('=> ');
  if (idx === -1) return null;
  return String(stdout).slice(idx + 3).trim();
}

function openVaultUri(vaultDir, opts = {}) {
  return obsidianApp.openVaultMinimized(vaultDir, opts);
}

function ensureVaultLinterReady(cliPath, vaultName, vaultDir, opts = {}) {
  const runner = opts.runCli || runObsidianCli;
  const wait = opts.sleep || sleepSync;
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

  let p = probe();
  if (p.ok && p.state.meta && p.state.linter) return { ok: true, version: p.state.ver };

  if (!opts.noLaunch) {
    openVaultUri(vaultDir, { ...opts, cliPath, vaultName });
  }

  const timeoutMs = opts.readyTimeoutMs ?? 30000;
  const pollMs = opts.pollMs ?? 500;
  const start = Date.now();
  let lastErr = p.err || 'vault or obsidian-linter plugin not ready';
  while (Date.now() - start < timeoutMs) {
    wait(pollMs);
    p = probe();
    if (p.ok && p.state.meta && p.state.linter) return { ok: true, version: p.state.ver };
    lastErr = p.ok ? JSON.stringify(p.state) : (p.err || lastErr);
  }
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
  const r = spawnSync(process.execPath, [LINT_FALLBACK, ...argv], {
    encoding: 'utf8',
    input: stdinText === null ? undefined : stdinText,
    stdio: stdinText === null ? 'inherit' : ['pipe', 'inherit', 'inherit'],
    windowsHide: true,
  });
  return r.error ? 2 : (r.status ?? 2);
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

function printCliResult(res, { check, diff, quiet, hook, vaultLabel }) {
  const { lineDiff } = require('./lint.cjs');
  const verb = check ? 'would change' : 'changed';
  const prefix = vaultLabel ? `[${vaultLabel}] ` : '';
  if (diff) {
    for (const rel of res.changed) {
      const d = res.diffs && res.diffs[rel];
      if (d && d.before !== undefined && d.after !== undefined) {
        console.log(`--- ${prefix}${rel}\n${lineDiff(d.before.replace(/\r\n/g, '\n'), d.after)}`);
      }
    }
  }
  if (!quiet || res.changed.length) {
    for (const c of res.changed) console.log(`${verb}: ${prefix}${c}`);
    if (!quiet) {
      console.log(`Obsidian Linter ${res.version || 'CLI'} (CLI): ${prefix}${res.considered} file(s) checked, ${res.changed.length} ${verb}, ${res.errors.length} error(s).`);
    }
  }
  if (res.errors.length) {
    console.error(`${hook ? 'Obsidian Linter could not lint this note; fix it:\n' : ''}${res.errors.map((e) => `obsidian-linter: ${e}`).join('\n')}`);
  }
}

async function main(rawArgv = process.argv.slice(2)) {
  const { flags, targets: initialTargets, vaultArg, backend } = parseArgs(rawArgv);

  if (flags.has('--format-ts-json')) {
    const stdinText = await readStdin();
    const args = ['--format-ts-json'];
    if (vaultArg) args.push('--vault', vaultArg);
    return runHeadlessFallback(args, stdinText);
  }

  const cfg = loadSyncConfig();
  const role = detectRole(cfg);
  const check = flags.has('--check');
  const diff = flags.has('--diff');
  const hook = flags.has('--hook');
  const sweep = flags.has('--sweep');
  const quiet = flags.has('--quiet') || hook;
  const noLaunch = flags.has('--no-launch');
  const allVaults = flags.has('--all');

  if (allVaults) {
    if (!cfg.vaults || cfg.vaults.length === 0) {
      console.error(`obsidian-lint: ${configLib.NO_VAULTS_MESSAGE}`);
      return 2;
    }
    let worstCode = 0;
    for (const v of cfg.vaults) {
      if (!fs.existsSync(v.path)) continue;
      const subArgs = rawArgv.filter((a) => a !== '--all' && a !== '--vault' && !a.startsWith('--vault='));
      const code = await runSingleVault(v.path, v.folder, {
        flags, targets: [], backend, role, check, diff, hook: false, quiet, noLaunch, rawFallbackArgs: [...subArgs, '--vault', v.path],
      });
      if (code > worstCode) worstCode = code;
    }
    return worstCode;
  }

  let vaultDir = resolveVaultDir(vaultArg, cfg, { targetPath: initialTargets[0] });
  let targets = initialTargets;
  let stdinText = null;

  if (hook) {
    stdinText = await readStdin();
    let payload = null;
    try { if (stdinText.trim()) payload = JSON.parse(stdinText); } catch { payload = null; }
    const { extractHookFilePath, findVaultForPath, collectChangedMdInVault, loadConfiguredVaults } = require('./lint.cjs');
    const filePath = extractHookFilePath(payload);
    if (filePath && !sweep) {
      if (!String(filePath).toLowerCase().endsWith('.md')) return 0;
      const abs = path.resolve(filePath);
      const matched = vaultArg || process.env.OBSIDIAN_VAULT ? vaultDir : findVaultForPath(abs, loadConfiguredVaults());
      if (!matched) return 0;
      vaultDir = matched;
      targets = [abs];
    } else {
      const cwdCandidate = (payload && payload.cwd) || process.cwd();
      const matched = vaultArg || process.env.OBSIDIAN_VAULT ? vaultDir : findVaultForPath(cwdCandidate, loadConfiguredVaults());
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

  const fallbackArgs = ['--vault', vaultDir];
  if (check) fallbackArgs.push('--check');
  if (diff) fallbackArgs.push('--diff');
  if (quiet) fallbackArgs.push('--quiet');
  for (const t of targets) fallbackArgs.push(t);

  return runSingleVault(vaultDir, '', {
    flags, targets, backend, role, check, diff, hook, quiet, noLaunch, rawFallbackArgs: fallbackArgs,
  });
}

async function runSingleVault(vaultDir, vaultLabel, opts) {
  const { targets, backend, role, check, diff, hook, quiet, noLaunch, rawFallbackArgs } = opts;
  const forceHeadless = backend === 'headless' || (backend === 'auto' && role === 'headless');
  if (forceHeadless) {
    return runHeadlessFallback(rawFallbackArgs);
  }

  const relPaths = collectTargetRelPaths(vaultDir, targets);
  if (relPaths.length === 0) {
    if (!quiet) console.log(`Obsidian Linter (CLI): ${vaultLabel ? `[${vaultLabel}] ` : ''}0 file(s) checked, 0 ${check ? 'would change' : 'changed'}, 0 error(s).`);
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

  printCliResult(res, { check, diff, quiet, hook, vaultLabel });
  return res.exitCode;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exit(2);
  });
}

module.exports = {
  REPO_ROOT,
  getObsidianJsonPath,
  readObsidianJson,
  findObsidianCli,
  findObsidianExe,
  loadSyncConfig,
  detectRole,
  findRegisteredVault,
  parseArgs,
  resolveVaultDir,
  vaultPathOf,
  collectTargetRelPaths,
  parseEvalOutput,
  ensureObsidianRunning,
  ensureVaultLinterReady,
  buildBatchLintEvalCode,
  lintVaultViaCli,
  main,
};
