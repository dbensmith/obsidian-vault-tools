#!/usr/bin/env node
'use strict';
// Canonical Obsidian Linter rules sync & divergence check across vaults.
//
// `rules/obsidian-linter/data.json` in this repo is the single canonical rule set.
// This script compares it against EVERY vault in config (no vault is special).
//
// Behavior:
//   --check   Report ok / missing / diverged without modifying any file (exit 1 on drift).
//   (default) Push canonical data.json to target vaults. If an existing target data.json DIVERGED
//             from canonical (as opposed to missing), report it and push the canonical copy.
//   --relint  After pushing any rule change, run `obsidian-lint.cjs --all` once via the CLI.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const c = require('../obsidian-sync/common.cjs');
const configLib = require('../lib/config.cjs');

const CANONICAL_REL = path.join('.obsidian', 'plugins', 'obsidian-linter', 'data.json');
const CANONICAL_RULES_DATA = configLib.CANONICAL_RULES_DATA;
const CANONICAL_DATA_PATH = CANONICAL_RULES_DATA;

function readBuf(p) {
  try { return fs.readFileSync(p); } catch { return null; }
}

function resolveCanonicalPath(opts = {}) {
  if (typeof opts === 'string') return opts;
  if (opts.canonicalPath) return opts.canonicalPath;
  if (opts.canonicalDataPath) return opts.canonicalDataPath;
  if (opts.canonicalFile) return opts.canonicalFile;
  if (opts.rulesDataPath) return opts.rulesDataPath;
  if (opts.rulesPath) return opts.rulesPath;
  if (opts.rulesDir) return path.join(opts.rulesDir, 'data.json');
  if (opts.canonicalDir) return path.join(opts.canonicalDir, 'obsidian-linter', 'data.json');
  if (opts.sourceVaultDir) return path.join(opts.sourceVaultDir, CANONICAL_REL);
  if (opts.sourceDir) return path.join(opts.sourceDir, CANONICAL_REL);
  return CANONICAL_RULES_DATA;
}

function checkLinterRulesSync(cfg = c.loadConfig(), opts = {}) {
  const canonicalPath = resolveCanonicalPath(opts);
  const canonicalBuf = readBuf(canonicalPath);
  if (!canonicalBuf) {
    throw new Error(`Canonical Linter data.json missing: ${canonicalPath}`);
  }

  const results = [];
  for (const v of cfg.vaults || []) {
    const targetPath = path.join(v.path, CANONICAL_REL);
    if (!fs.existsSync(v.path)) {
      results.push({ folder: v.folder, path: v.path, targetPath, status: 'vault-missing' });
      continue;
    }
    const existing = readBuf(targetPath);
    if (!existing) {
      results.push({ folder: v.folder, path: v.path, targetPath, status: 'missing' });
    } else if (existing.equals(canonicalBuf)) {
      results.push({ folder: v.folder, path: v.path, targetPath, status: 'ok' });
    } else {
      results.push({ folder: v.folder, path: v.path, targetPath, status: 'diverged' });
    }
  }
  return { canonicalPath, canonicalBuf, results };
}

async function syncLinterRules(cfg = c.loadConfig(), opts = {}) {
  const check = Boolean(opts.check);
  const relint = Boolean(opts.relint);

  const { canonicalPath, canonicalBuf, results } = checkLinterRulesSync(cfg, opts);
  const diverged = results.filter((r) => r.status === 'diverged');
  const missing = results.filter((r) => r.status === 'missing');
  const vaultMissing = results.filter((r) => r.status === 'vault-missing');

  const pushed = [];
  if (!check) {
    for (const r of [...missing, ...diverged]) {
      fs.mkdirSync(path.dirname(r.targetPath), { recursive: true });
      fs.writeFileSync(r.targetPath, canonicalBuf);
      pushed.push(r.folder);
    }
  }

  let relintExit = null;
  if (!check && relint && pushed.length > 0) {
    const obsLint = path.join(__dirname, '..', 'obsidian-linter', 'obsidian-lint.cjs');
    const runner = opts.runRelint || (() => spawnSync(process.execPath, [obsLint, '--all'], { stdio: 'inherit', windowsHide: true }));
    const res = runner();
    relintExit = res.error ? 2 : (res.status ?? 0);
  }

  return {
    status: (diverged.length || missing.length || vaultMissing.length)
      ? (check ? 'drift' : 'changed')
      : 'ok',
    canonicalPath,
    results,
    diverged: diverged.map((d) => d.folder),
    missing: missing.map((m) => m.folder),
    vaultMissing: vaultMissing.map((m) => m.folder),
    pushed,
    relintExit,
  };
}

async function main() {
  const check = process.argv.includes('--check');
  const relint = process.argv.includes('--relint');
  const cfg = c.loadConfig();
  if (!cfg.vaults || cfg.vaults.length === 0) {
    console.error(configLib.NO_VAULTS_MESSAGE);
    process.exitCode = 2;
    return;
  }
  const res = await syncLinterRules(cfg, { check, relint });

  for (const r of res.results) {
    if (r.status === 'ok') console.log(`[ok     ] Linter rules ${r.folder} — matches canonical rules`);
    else if (r.status === 'missing') console.log(`[${check ? 'DRIFT  ' : 'changed'}] Linter rules ${r.folder} — ${check ? 'data.json missing' : 'deployed canonical data.json'}`);
    else if (r.status === 'diverged') console.log(`[${check ? 'DRIFT  ' : 'changed'}] Linter rules ${r.folder} — DIVERGED from canonical${check ? '' : ' (pushed canonical)'}`);
    else console.log(`[DRIFT  ] Linter rules ${r.folder} — vault directory missing (${r.path})`);
  }

  if (!check && res.pushed.length > 0 && !relint) {
    console.log('Tip: run `mise run lint:all` to relint all vaults with the updated rules.');
  }
  if (res.relintExit && res.relintExit !== 0) process.exitCode = res.relintExit;
  else if (check && res.status === 'drift') process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : String(err));
    process.exit(2);
  });
}

module.exports = {
  CANONICAL_REL,
  CANONICAL_RULES_DATA,
  CANONICAL_DATA_PATH,
  resolveCanonicalPath,
  checkLinterRulesSync,
  syncLinterRules,
};
