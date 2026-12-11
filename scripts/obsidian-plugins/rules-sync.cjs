#!/usr/bin/env node
'use strict';
// Canonical Obsidian Linter rules sync & divergence check across vaults.
//
// `rules/obsidian-linter/data.json` in this repo is the single canonical rule set.
// This script compares it against EVERY vault in config (no vault is special).
// The per-vault compare/push itself lives in deploy.cjs (`deployLinterRules`),
// the one owner shared with setup's plugin deployment.
//
// Behavior:
//   --check   Report ok / missing / diverged without modifying any file (exit 1 on drift).
//   (default) Push canonical data.json to target vaults. If an existing target data.json DIVERGED
//             from canonical (as opposed to missing), report it and push the canonical copy.
//   --relint  After pushing any rule change, run `obsidian-lint.cjs --all` once via the CLI.

const fs = require('node:fs');
const path = require('node:path');
const c = require('../obsidian-sync/common.cjs');
const configLib = require('../lib/config.cjs');
const cliLib = require('../lib/cli.cjs');
const processLib = require('../lib/process.cjs');
const { deployLinterRules, LINTER_DATA_REL } = require('./deploy.cjs');

const CANONICAL_REL = LINTER_DATA_REL;
const CANONICAL_RULES_DATA = configLib.CANONICAL_RULES_DATA;

// The one canonical-path option is `canonicalPath` (an absolute file), or a
// bare string passed instead of an options object.
function resolveCanonicalPath(opts = {}) {
  if (typeof opts === 'string') return opts;
  return opts.canonicalPath || CANONICAL_RULES_DATA;
}

function readCanonical(canonicalPath) {
  try {
    return fs.readFileSync(canonicalPath);
  } catch {
    throw new Error(`Canonical Linter data.json missing: ${canonicalPath}`);
  }
}

function checkLinterRulesSync(cfg = c.loadConfig(), opts = {}) {
  const canonicalPath = resolveCanonicalPath(opts);
  const canonicalBuf = readCanonical(canonicalPath);

  const results = [];
  for (const v of cfg.vaults || []) {
    const { status, targetPath } = deployLinterRules(v.path, { check: true, canonicalPath });
    results.push({ folder: v.folder, path: v.path, targetPath, status });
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
    // Push missing copies first, then diverged ones (the historical
    // `pushed` order); the writes themselves go through deployLinterRules.
    for (const r of [...missing, ...diverged]) {
      deployLinterRules(r.path, { check: false, canonicalPath });
      pushed.push(r.folder);
    }
  }

  let relintExit = null;
  if (!check && relint && pushed.length > 0) {
    const obsLint = path.join(__dirname, '..', 'obsidian-linter', 'obsidian-lint.cjs');
    const runner = opts.runRelint || (() => processLib.runSync(process.execPath, [obsLint, '--all'], { stdio: 'inherit', windowsHide: true }));
    const normalized = processLib.normalizeRunResult(runner());
    relintExit = normalized.error ? 2 : normalized.status;
  }

  return {
    status: (diverged.length || missing.length || vaultMissing.length)
      ? (check ? 'drift' : 'changed')
      : 'ok',
    canonicalPath,
    canonicalBuf,
    results,
    diverged: diverged.map((d) => d.folder),
    missing: missing.map((m) => m.folder),
    vaultMissing: vaultMissing.map((m) => m.folder),
    pushed,
    relintExit,
  };
}

function usage() {
  return [
    'Usage: node scripts/obsidian-plugins/rules-sync.cjs [--check] [--relint]',
    '',
    'Push the canonical Linter data.json to every configured vault, or',
    'with --check only report ok / missing / diverged (exit 1 on drift).',
    '--relint runs `mise run lint:all` after pushing any change.',
  ].join('\n');
}

async function main(argv) {
  const parsed = cliLib.parseArgs(argv, { booleans: ['--check', '--relint'] });
  if (parsed.flags.help) {
    console.log(usage());
    return 0;
  }
  const check = parsed.flags.check;
  const relint = parsed.flags.relint;
  const cfg = c.loadConfig();
  if (!cfg.vaults || cfg.vaults.length === 0) {
    console.error(configLib.NO_VAULTS_MESSAGE);
    return 2;
  }
  const res = await syncLinterRules(cfg, { check, relint });

  for (const r of res.results) {
    if (r.status === 'ok') {
      console.log(cliLib.formatStep(`Linter rules ${r.folder}`, 'ok', 'matches canonical rules'));
    } else if (r.status === 'missing') {
      console.log(cliLib.formatStep(`Linter rules ${r.folder}`, check ? 'drift' : 'changed', check ? 'data.json missing' : 'deployed canonical data.json'));
    } else if (r.status === 'diverged') {
      console.log(cliLib.formatStep(`Linter rules ${r.folder}`, check ? 'drift' : 'changed', `DIVERGED from canonical${check ? '' : ' (pushed canonical)'}`));
    } else {
      // Preserved quirk: a missing vault prints DRIFT even in push mode,
      // but the exit code below is unaffected by it outside --check.
      console.log(cliLib.formatStep(`Linter rules ${r.folder}`, 'drift', `vault directory missing (${r.path})`));
    }
  }

  if (!check && res.pushed.length > 0 && !relint) {
    console.log('Tip: run `mise run lint:all` to relint all vaults with the updated rules.');
  }
  if (res.relintExit && res.relintExit !== 0) return res.relintExit;
  if (check && res.status === 'drift') return 1;
  return 0;
}

if (require.main === module) {
  (async () => {
    process.exitCode = await cliLib.runMain(main, { usage: () => usage(), errorExit: 2 });
  })();
}

module.exports = {
  CANONICAL_REL,
  resolveCanonicalPath,
  checkLinterRulesSync,
  syncLinterRules,
};
