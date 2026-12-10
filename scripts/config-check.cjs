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
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { REPO_ROOT } = require('./lib/config.cjs');
const secretsLib = require('./lib/secrets.cjs');

const SECRETS_TEMPLATE_FILE = path.join(REPO_ROOT, 'config', 'secrets.env.tpl');
const LOCAL_CONFIG_FILE = path.join(REPO_ROOT, 'config', 'sync.config.local.json');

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

// Pure checker logic: returns one "NAME: ok|MISSING" line per name.
function checkNames(names, env = process.env) {
  return (names || []).map((name) => {
    const value = env[name];
    const ok = value !== undefined && value !== null && String(value) !== '';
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
  let text;
  try {
    text = fs.readFileSync(secretsPath, 'utf8');
  } catch {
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
  let text;
  try {
    text = fs.readFileSync(syncConfigPath, 'utf8');
  } catch {
    throw new Error(`missing ${syncConfigPath} — seed it with \`mise run config:init\``);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`cannot parse ${syncConfigPath}: ${err && err.message ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${syncConfigPath} must contain a JSON object`);
  }
  if (parsed.vaults !== undefined && !Array.isArray(parsed.vaults)) {
    throw new Error(`${syncConfigPath}: "vaults" must be an array`);
  }
  return parsed;
}

function defaultOpRun(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: opts.timeout || 120000,
    windowsHide: true,
  });
  return {
    status: r.error ? -1 : r.status,
    out: r.out !== undefined ? r.out : `${r.stdout || ''}${r.stderr || ''}`,
    error: r.error || null,
  };
}

function sanitizeOpText(text) {
  return String(text == null ? '' : text)
    .replace(/op:\/\/[^\s"']+/g, 'op://***')
    .trim()
    .slice(0, 300);
}

// opts: { secretsPath, syncConfigPath, opRun, log, errorLog }
function runConfigCheck(opts = {}) {
  const secretsPath = opts.secretsPath || opts.secretsFile || SECRETS_TEMPLATE_FILE;
  const syncConfigPath = opts.syncConfigPath || opts.syncConfigFile || opts.localConfigPath || LOCAL_CONFIG_FILE;
  const log = opts.log || ((m) => console.log(m));
  const errorLog = opts.errorLog || ((m) => console.error(m));

  const { names } = readAndParseSecrets(secretsPath);
  const syncConfig = readAndParseSyncConfig(syncConfigPath);
  log(`ok ${secretsPath} (${names.length} variable(s))`);
  log(`ok ${syncConfigPath} (${Array.isArray(syncConfig.vaults) ? syncConfig.vaults.length : 0} vault(s))`);

  const runner = opts.opRun || opts.runOp || opts.run || defaultOpRun;
  const checkerPath = opts.checkerPath || __filename;
  const args = ['run', '--env-file', secretsPath, '--', process.execPath, checkerPath, '--checker', ...names];
  let r;
  try {
    r = runner('op', args, { timeout: opts.timeout || 120000 }) || {};
  } catch (err) {
    errorLog(`failed to resolve references via \`op run\`: ${sanitizeOpText(err && err.message ? err.message : String(err))}`);
    return 1;
  }
  const out = r.out !== undefined ? String(r.out || '') : `${r.stdout || ''}${r.stderr || ''}`;
  for (const line of out.split(/\r?\n/)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*: (ok|MISSING)$/.test(line.trim())) log(line.trim());
  }
  if (r.error || r.status !== 0) {
    const missing = out.split(/\r?\n/).filter((l) => /: MISSING$/.test(l.trim()));
    if (missing.length === 0) {
      const hint = /sign ?in|locked|session|unauthori[sz]ed|authenticat/i.test(out)
        ? ' (`op` is not signed in, or 1Password is locked — run `op signin`, or set OP_SERVICE_ACCOUNT_TOKEN on a headless machine)'
        : '';
      const detail = sanitizeOpText(out);
      errorLog(`failed to resolve every reference via \`op run\` (exit ${r.status === undefined ? '?' : r.status})${hint}${detail ? `: ${detail}` : ''}`);
    }
    return 1;
  }
  return 0;
}

function main(argv = process.argv.slice(2), opts = {}) {
  const args = [...argv];
  const checkerIdx = args.indexOf('--checker');
  if (checkerIdx !== -1) {
    return runChecker(args.slice(checkerIdx + 1), opts.env || process.env, opts);
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage());
    return 0;
  }
  if (args.length) {
    console.error(`unexpected argument: ${args[0]}\n${usage()}`);
    return 2;
  }
  try {
    return runConfigCheck(opts);
  } catch (err) {
    console.error(err && err.message ? err.message : String(err));
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  SECRETS_TEMPLATE_FILE,
  LOCAL_CONFIG_FILE,
  usage,
  checkNames,
  runChecker,
  readAndParseSecrets,
  readAndParseSyncConfig,
  runConfigCheck,
  main,
};
