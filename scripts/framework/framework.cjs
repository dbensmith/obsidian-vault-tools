#!/usr/bin/env node
'use strict';
// Check notes against a vault's framework config (scripts/framework.config.json
// in the vault). See check.cjs for the checks and config.cjs for the schema.
//
// Usage:
//   node framework.cjs [--vault <dir|name>] [--report] [--json] [paths...]
//   node framework.cjs --all [--report] [--json]
//
// With paths, only those notes (or folders) are checked; relative paths
// resolve against the current directory, then the vault. Without paths,
// the whole vault is checked.
//
// Exit codes: 0 no errors (or --report), 1 errors found, 2 usage error,
// unknown vault, or an invalid framework config. A vault without a config
// prints a note and exits 0.
const configLib = require('../lib/config.cjs');
const cliLib = require('../lib/cli.cjs');
const vaultFiles = require('../lib/vault-files.cjs');
const frameworkConfig = require('./config.cjs');
const check = require('./check.cjs');

const USAGE = [
  'Usage: node framework.cjs [--vault <dir|name>] [--report] [--json] [paths...]',
  '       node framework.cjs --all [--report] [--json]',
  'Check notes against the vault\'s scripts/framework.config.json.',
  '  --report  full audit: print findings, exit 0 even when there are errors',
  '  --json    print one JSON object per vault instead of text',
].join('\n');

function parseArgs(argv) {
  const parsed = cliLib.parseArgs(argv, { booleans: ['--all', '--report', '--json'], values: ['--vault'] });
  if (parsed.flags.all && (parsed.values.vault || parsed.rest.length)) {
    throw new cliLib.UsageError('--all takes no --vault and no paths');
  }
  return {
    help: parsed.flags.help,
    all: parsed.flags.all,
    report: parsed.flags.report,
    json: parsed.flags.json,
    vault: parsed.values.vault,
    paths: parsed.rest,
  };
}

// Check one vault. Returns { vaultDir, configured, result } or throws
// FrameworkConfigError for an invalid config.
function runVault(vaultDir, paths, opts = {}) {
  const config = frameworkConfig.loadFrameworkConfig(vaultDir);
  if (!config) return { vaultDir, configured: false, result: null };
  const result = paths && paths.length
    ? check.checkFiles(vaultDir, vaultFiles.collectTargetFiles(vaultDir, paths, { cwd: opts.cwd }), config, opts)
    : check.checkVault(vaultDir, config, opts);
  return { vaultDir, configured: true, enforce: config.enforce, result };
}

async function main(argv = process.argv.slice(2), ctx = {}, opts = {}) {
  const log = ctx.log || ((m) => console.log(m));
  const errorLog = ctx.errorLog || ((m) => console.error(m));
  const args = parseArgs(argv);
  if (args.help) { log(USAGE); return 0; }
  const cwd = opts.cwd || process.cwd();
  const cfg = opts.cfg || configLib.loadConfigSafe();

  let targets;
  if (args.all) {
    try {
      configLib.requireVaults(cfg);
    } catch (err) {
      errorLog(`framework: ${cliLib.errorText(err)}`);
      return 2;
    }
    targets = cfg.vaults.map((v) => ({ dir: v.path, label: `[${v.folder}]` }));
  } else {
    const dir = configLib.resolveVaultDir(args.vault, cfg, { targetPath: args.paths[0], cwd, env: opts.env });
    if (!dir) {
      errorLog('framework: could not determine the vault — pass --vault <dir|name> or run inside a configured vault');
      return 2;
    }
    targets = [{ dir, label: '' }];
  }

  let worst = 0;
  for (const target of targets) {
    let res;
    try {
      res = runVault(target.dir, args.all ? [] : args.paths, { cwd, now: opts.now });
    } catch (err) {
      errorLog(`${target.label ? `${target.label} ` : ''}framework: ${cliLib.errorText(err)}`);
      worst = 2;
      continue;
    }
    if (!res.configured) {
      if (args.json) log(JSON.stringify({ vault: target.dir, configured: false }));
      else if (!args.all) log(`framework: no ${frameworkConfig.FRAMEWORK_CONFIG_REL} in ${target.dir}; nothing to check`);
      continue;
    }
    const summary = check.summarize(res.result);
    if (args.json) {
      log(JSON.stringify({ vault: target.dir, configured: true, enforce: res.enforce, ...summary, findings: res.result.findings }));
    } else {
      log(check.formatResult(res.result, { label: target.label }));
    }
    if (summary.errors > 0 && !args.report) worst = Math.max(worst, 1);
  }
  return worst;
}

if (require.main === module) {
  Promise.resolve(cliLib.runMain((argv, ctx) => main(argv, ctx), { usage: USAGE, errorExit: 2 }))
    .then((code) => { process.exitCode = code; });
}

module.exports = {
  main,
  parseArgs,
  runVault,
};
