#!/usr/bin/env node
'use strict';
// Verify the local config seeded by scripts/config-init.cjs:
//
//   - config/secrets.env.tpl exists and parses;
//   - config/sync.config.local.json exists and parses;
//   - every reference in the template resolves — with exactly ONE process:
//
//       op run --env-file config/secrets.env.tpl -- node <this file> --checker <names...>
//
// The checker half of this file only asserts each named variable is
// non-empty and prints names, never values. Note the OTP value it sees is
// only checked for presence (a stored TOTP secret resolves to the current
// code at check time; whether that code is still inside its 30-second
// window when a later login uses it is checked again there — see
// scripts/obsidian-sync/common.cjs obLogin, which re-resolves in one batch
// immediately before `ob login` and retries once on an MFA error).
//
// Checker mode is internal: the outer process spawns it under `op run`.
// Running this file with --checker manually just checks the current
// environment and prints names only.
const fs = require('node:fs');
const { SECRETS_TEMPLATE_FILE, LOCAL_CONFIG_FILE } = require('./lib/config.cjs');
const fsLib = require('./lib/fs.cjs');
const cliLib = require('./lib/cli.cjs');
const secretsLib = require('./lib/secrets.cjs');
const { collect } = require('./lib/secrets-batch-helper.cjs');

// TODO(lib): single-source the 1Password CLI install URL (also a literal in
// config-init.cjs and both bootstrap scripts) once lib/config.cjs is unfrozen.
const OP_INSTALL_URL = 'https://developer.1password.com/docs/cli/get-started/';

function usage() {
  return [
    'Usage: node scripts/config-check.cjs',
    '',
    'Verify config/secrets.env.tpl and config/sync.config.local.json exist,',
    'parse, and that every secret reference resolves (one `op run` process;',
    'only variable names and presence are reported, never values).',
    'Seeds missing files? Run the config:init command first:',
    '  mise run config:init',
    '',
    'Checker mode (--checker <names...>) is internal: it runs under `op run`,',
    'asserts each named variable is non-empty, and prints names only. The',
    'OTP value is checked for presence only.',
  ].join('\n');
}

// Pure checker logic: returns one "NAME: ok|MISSING" line per name. The
// presence rule (unset/empty -> missing) is the batch helper's collect.
function checkNames(names, env = process.env) {
  const values = collect(names, env);
  return (names || []).map((name) => {
    const ok = values[name] !== null;
    return { name, ok, line: `${name}: ${ok ? 'ok' : 'MISSING'}` };
  });
}

function runChecker(names, env = process.env, opts = {}) {
  const log = opts.log || ((m) => console.log(m));
  const results = checkNames(names, env);
  for (const r of results) log(r.line);
  return results.every((r) => r.ok) ? 0 : 1;
}

function readAndParseSecrets(secretsPath) {
  const text = fsLib.readText(secretsPath);
  if (text === null) {
    throw new Error(`missing ${secretsPath} — seed it with \`mise run config:init\``);
  }
  const parsed = secretsLib.parseSecretsTemplate(text);
  const names = Object.keys(parsed);
  if (names.length === 0) {
    throw new Error(`${secretsPath} defines no variables — seed it with \`mise run config:init\``);
  }
  return { parsed, names };
}

function readAndParseSyncConfig(syncConfigPath) {
  if (!fs.existsSync(syncConfigPath)) {
    throw new Error(`missing ${syncConfigPath} — seed it with \`mise run config:init\``);
  }
  const parsed = fsLib.readJson(syncConfigPath);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${syncConfigPath} must contain a JSON object`);
  }
  if (parsed.vaults !== undefined && !Array.isArray(parsed.vaults)) {
    throw new Error(`${syncConfigPath}: "vaults" must be an array`);
  }
  return parsed;
}

// opts: { secretsPath, syncConfigPath, opRun, log, errorLog }
function runConfigCheck(opts = {}) {
  const secretsPath = opts.secretsPath || SECRETS_TEMPLATE_FILE;
  const syncConfigPath = opts.syncConfigPath || LOCAL_CONFIG_FILE;
  const log = opts.log || ((m) => console.log(m));
  const errorLog = opts.errorLog || ((m) => console.error(m));

  const { names } = readAndParseSecrets(secretsPath);
  const syncConfig = readAndParseSyncConfig(syncConfigPath);
  log(`ok ${secretsPath} (${names.length} variable(s))`);
  log(`ok ${syncConfigPath} (${Array.isArray(syncConfig.vaults) ? syncConfig.vaults.length : 0} vault(s))`);

  const checkerPath = opts.checkerPath || __filename;
  const args = ['run', '--env-file', secretsPath, '--', process.execPath, checkerPath, '--checker', ...names];
  let r;
  try {
    r = secretsLib.runOpCommand(args, { opRun: opts.opRun, timeout: opts.timeout });
  } catch (err) {
    errorLog(`failed to resolve references via \`op run\`: ${secretsLib.sanitizeErrorText(cliLib.errorText(err))}`);
    return 1;
  }
  const out = String(r.out || '');
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    const m = line.match(/^(.*?): (ok|MISSING)$/);
    if (m && secretsLib.NAME_RE.test(m[1])) log(line);
  }
  if (r.error || r.status !== 0) {
    const missing = out.split(/\r?\n/).filter((l) => /: MISSING$/.test(l.trim()));
    if (missing.length === 0) {
      if (r.error && r.error.code === 'ENOENT') {
        errorLog(`\`op\` (1Password CLI) was not found on PATH — install it from ${OP_INSTALL_URL} and re-run`);
        return 1;
      }
      const hint = secretsLib.isOpAuthError(out)
        ? ' (`op` is not signed in, or 1Password is locked — run `op signin`, or set OP_SERVICE_ACCOUNT_TOKEN on a headless machine)'
        : '';
      const detail = secretsLib.sanitizeErrorText(out);
      errorLog(`failed to resolve every reference via \`op run\` (exit ${r.status})${hint}${detail ? `: ${detail}` : ''}`);
    }
    return 1;
  }
  return 0;
}

function main(argv = process.argv.slice(2), opts = {}) {
  return cliLib.runMain((args, ctx) => {
    const checkerIdx = args.indexOf('--checker');
    if (checkerIdx !== -1) {
      return runChecker(args.slice(checkerIdx + 1), opts.env || process.env, { ...opts, log: ctx.log });
    }
    const parsed = cliLib.parseArgs(args);
    if (parsed.flags.help) {
      ctx.log(usage());
      return 0;
    }
    if (parsed.rest.length) {
      throw new cliLib.UsageError(`unexpected argument: ${parsed.rest[0]}`);
    }
    return runConfigCheck({ ...opts, log: ctx.log, errorLog: ctx.errorLog });
  }, { argv, usage, log: opts.log, errorLog: opts.errorLog, errorExit: 1 });
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  usage,
  checkNames,
  runChecker,
  runConfigCheck,
  main,
};
