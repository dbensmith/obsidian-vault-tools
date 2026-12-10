#!/usr/bin/env node
'use strict';
// Seed the gitignored local config on a new machine from 1Password:
//
//   config/secrets.env.tpl            account + per-vault E2EE references
//   config/sync.config.local.json     vault folders + remote vault names
//
// Discovery is by tag — the convention the owner applies once in 1Password:
//   - Obsidian account item:      tag `obsidian-vault-tools/account`
//   - each vault's E2EE item:     tag `obsidian-vault-tools/e2ee` plus
//                                 `obsidian-vault-tools/vault/<folder>`
//                                 (folder = local vault folder name; the
//                                 remote vault name defaults to the folder
//                                 name; an extra tag
//                                 `obsidian-vault-tools/remote/<name>`
//                                 overrides it)
//
// Exactly ONE `op` process is spawned (every `op` process can trigger its
// own desktop-app approval prompt, and several prompts in a row is the bug
// this avoids):
//
//   op item list --tags obsidian-vault-tools --format json
//
// 1Password tag selection also returns sub-nested tags (`<tag>/<subtag>`),
// so the one call returns every item carrying a tag under
// `obsidian-vault-tools/`; the results are then filtered locally. Every
// reference is built from that one response with field LABELS (username,
// password, one-time password?attribute=otp) because `op item list` does
// not return field IDs. Each generated line is preceded by a
// `# vault: <vault name>, item: <item title>` comment. The generated files
// contain references and names only — never secret values.
//
// Headless machines have no 1Password desktop app: there `op` uses
// `op signin` or a service account token (OP_SERVICE_ACCOUNT_TOKEN). The
// single-call design still applies.
//
// Refuses to overwrite either file unless --force. --dry-run prints what
// would be written and writes nothing. --from-json <file> reads a saved
// `op item list` JSON response instead of calling `op` (tests, automation).
//
// New-machine flow: install mise, clone, `mise trust`,
// `mise run config:init`, `mise run config:check`, `mise run setup`,
// `mise run setup:check`.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { REPO_ROOT } = require('./lib/config.cjs');
const { e2eeSecretName } = require('./lib/secrets.cjs');

const SECRETS_TEMPLATE_FILE = path.join(REPO_ROOT, 'config', 'secrets.env.tpl');
const LOCAL_CONFIG_FILE = path.join(REPO_ROOT, 'config', 'sync.config.local.json');
const TAG_PREFIX = 'obsidian-vault-tools';
const ACCOUNT_TAG = `${TAG_PREFIX}/account`;
const E2EE_TAG = `${TAG_PREFIX}/e2ee`;
const VAULT_TAG_PREFIX = `${TAG_PREFIX}/vault/`;
const REMOTE_TAG_PREFIX = `${TAG_PREFIX}/remote/`;
const OP_ITEMS_COMMAND = ['item', 'list', '--tags', TAG_PREFIX, '--format', 'json'];
const OP_INSTALL_URL = 'https://developer.1password.com/docs/cli/get-started/';

function usage() {
  return [
    'Usage: node scripts/config-init.cjs [--force] [--dry-run] [--from-json <file>]',
    '',
    'Seed config/secrets.env.tpl and config/sync.config.local.json from',
    '1Password with exactly one `op` process:',
    '  op item list --tags obsidian-vault-tools --format json',
    '',
    'Tag convention (applied once in 1Password):',
    '  Obsidian account item   tag obsidian-vault-tools/account',
    '  Each vault E2EE item    tags obsidian-vault-tools/e2ee and',
    '                          obsidian-vault-tools/vault/<folder>',
    '                          (optional obsidian-vault-tools/remote/<name>',
    '                           overrides the remote vault name, which',
    '                           otherwise defaults to the folder name)',
    '',
    'Flags:',
    '  --force            overwrite existing local config files',
    '  --dry-run          print what would be written; write nothing',
    '  --from-json <file> read a saved `op item list` JSON response',
    '                     instead of calling `op` (tests, automation)',
    '  --help             show this text',
    '',
    'New-machine flow: install mise, clone, `mise trust`,',
    '`mise run config:init`, `mise run config:check`, `mise run setup`,',
    '`mise run setup:check`. Headless machines have no 1Password desktop',
    'app: `op` there uses `op signin` or OP_SERVICE_ACCOUNT_TOKEN.',
  ].join('\n');
}

function parseArgs(argv = []) {
  const out = { force: false, dryRun: false, fromJson: null, help: false };
  const args = [...argv];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--force') out.force = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--from-json') {
      if (!args[i + 1]) throw new Error('--from-json requires a file path');
      out.fromJson = String(args[++i]);
    } else if (a.startsWith('--from-json=')) {
      out.fromJson = a.slice('--from-json='.length);
      if (!out.fromJson) throw new Error('--from-json requires a file path');
    } else if (a === '--help' || a === '-h') out.help = true;
    else if (a.startsWith('-')) throw new Error(`unknown option: ${a}`);
    else throw new Error(`unexpected argument: ${a}`);
  }
  return out;
}
const parseCliArgs = parseArgs;

function normalizeItem(item) {
  if (!item || typeof item !== 'object') return null;
  const vaultId = (item.vault && item.vault.id) || item.vaultId || null;
  const vaultName = (item.vault && item.vault.name) || item.vaultName || vaultId || '';
  return {
    id: item.id || null,
    title: item.title || item.name || '',
    vaultId,
    vaultName,
    tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
  };
}

function hasTag(item, tag) {
  return item.tags.includes(tag);
}

function tagsWithPrefix(item, prefix) {
  return item.tags.filter((t) => t.startsWith(prefix) && t.slice(prefix.length) !== '');
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Build both local config files from one `op item list` response (an array
// of item overviews). Pure: no I/O, no `op` process. Throws clear errors
// for a missing/duplicate account item, an E2EE item without exactly one
// vault folder tag, or two E2EE items for the same folder.
function buildConfigFromItems(rawItems) {
  if (!Array.isArray(rawItems)) {
    throw new Error('expected an array of 1Password items (the `op item list --format json` response)');
  }
  const items = rawItems.map(normalizeItem).filter(Boolean)
    .filter((item) => item.tags.some((t) => t === TAG_PREFIX || t.startsWith(`${TAG_PREFIX}/`)));

  const accounts = items.filter((item) => hasTag(item, ACCOUNT_TAG));
  if (accounts.length === 0) {
    throw new Error(`no item tagged ${ACCOUNT_TAG} — tag the Obsidian account item in 1Password once (see --help)`);
  }
  if (accounts.length > 1) {
    const titles = accounts.map((a) => a.title || a.id || '(untitled)').join(', ');
    throw new Error(`multiple items tagged ${ACCOUNT_TAG} (${titles}) — exactly one account item must carry the tag`);
  }
  const account = accounts[0];
  if (!account.id || !account.vaultId) {
    throw new Error(`account item "${account.title || account.id}" is missing its vault/item IDs in the 1Password response`);
  }

  const vaults = [];
  const seenFolders = new Map();
  for (const item of items.filter((i) => hasTag(i, E2EE_TAG))) {
    const folderTags = tagsWithPrefix(item, VAULT_TAG_PREFIX);
    if (folderTags.length === 0) {
      throw new Error(`E2EE item "${item.title || item.id}" has no ${VAULT_TAG_PREFIX}<folder> tag — add one tag per vault folder`);
    }
    if (folderTags.length > 1) {
      throw new Error(`E2EE item "${item.title || item.id}" has multiple vault folder tags (${folderTags.join(', ')}) — exactly one is allowed`);
    }
    const folder = folderTags[0].slice(VAULT_TAG_PREFIX.length);
    if (seenFolders.has(folder)) {
      throw new Error(`duplicate E2EE items for vault folder "${folder}" ("${seenFolders.get(folder)}" and "${item.title || item.id}") — exactly one E2EE item per vault`);
    }
    const remoteTags = tagsWithPrefix(item, REMOTE_TAG_PREFIX);
    if (remoteTags.length > 1) {
      throw new Error(`E2EE item "${item.title || item.id}" has multiple remote-name tags (${remoteTags.join(', ')}) — at most one is allowed`);
    }
    if (!item.id || !item.vaultId) {
      throw new Error(`E2EE item "${item.title || item.id}" is missing its vault/item IDs in the 1Password response`);
    }
    seenFolders.set(folder, item.title || item.id);
    vaults.push({
      folder,
      remoteVault: remoteTags.length ? remoteTags[0].slice(REMOTE_TAG_PREFIX.length) : folder,
      item,
    });
  }
  vaults.sort((a, b) => compareStrings(a.folder, b.folder));

  const ref = (item, field) => `${'op'}://${item.vaultId}/${item.id}/${field}`;
  const lines = [
    `# Obsidian account. vault: ${account.vaultName}, item: ${account.title}`,
    `OBSIDIAN_EMAIL=${ref(account, 'username')}`,
    `OBSIDIAN_PASSWORD=${ref(account, 'password')}`,
    `OBSIDIAN_MFA=${ref(account, 'one-time password?attribute=otp')}`,
    '# End-to-end encryption password for each vault folder: OBSIDIAN_E2EE_<FOLDER>,',
    '# folder name upper-cased with every non-alphanumeric character replaced by _ (my-vault -> MY_VAULT).',
  ];
  for (const v of vaults) {
    lines.push(`# vault: ${v.item.vaultName}, item: ${v.item.title}`);
    lines.push(`${e2eeSecretName(v.folder)}=${ref(v.item, 'password')}`);
  }
  const secretsText = `${lines.join('\n')}\n`;
  const syncConfigText = `${JSON.stringify({
    vaults: vaults.map((v) => ({ folder: v.folder, remoteVault: v.remoteVault })),
  }, null, 2)}\n`;
  return { secretsText, syncConfigText, vaults, account };
}

function readItemsFromJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`cannot read --from-json file ${file}: ${err && err.message ? err.message : String(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`cannot parse --from-json file ${file} as JSON: ${err && err.message ? err.message : String(err)}`);
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.items)) {
    return parsed.items;
  }
  return parsed;
}

function defaultOpListRunner(cmd, args, opts = {}) {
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

// Fetch the tagged items with exactly one `op` process. Injectable via
// opts.opRun / opts.runOp (spawnSync-shaped (cmd, args, opts) => result).
function fetchItemsWithOp(opts = {}) {
  const runner = opts.opRun || opts.runOp || opts.run || defaultOpListRunner;
  let r;
  try {
    r = runner('op', [...OP_ITEMS_COMMAND], { timeout: opts.timeout || 120000 });
  } catch (err) {
    throw new Error(`could not run \`op item list\`: ${err && err.message ? err.message : String(err)}`);
  }
  r = r || {};
  const out = r.out !== undefined ? String(r.out || '') : `${r.stdout || ''}${r.stderr || ''}`;
  if (r.error && r.error.code === 'ENOENT') {
    throw new Error(`\`op\` (1Password CLI) was not found on PATH — install it from ${OP_INSTALL_URL} and re-run`);
  }
  if (r.error || r.status !== 0) {
    const detail = out.trim().slice(0, 300);
    if (/not signed in|sign ?in|locked|session|unauthori[sz]ed|authenticat/i.test(out)) {
      throw new Error('`op` is not signed in (or 1Password is locked): run `op signin` first — on a headless machine use `op signin` or OP_SERVICE_ACCOUNT_TOKEN');
    }
    throw new Error(`\`op item list --tags ${TAG_PREFIX} --format json\` failed (exit ${r.status === undefined ? '?' : r.status})${detail ? `: ${detail}` : ''}`);
  }
  try {
    return JSON.parse(out);
  } catch (err) {
    throw new Error(`could not parse the \`op item list\` JSON response: ${err && err.message ? err.message : String(err)}`);
  }
}

// Seed both local config files. opts: { force, dryRun, fromJson, opRun,
// secretsPath, syncConfigPath, log }. Synchronous by design (one spawned
// process + file writes); callers in setup-machine.cjs use it directly.
function runConfigInit(opts = {}) {
  const secretsPath = opts.secretsPath || opts.secretsFile || SECRETS_TEMPLATE_FILE;
  const syncConfigPath = opts.syncConfigPath || opts.syncConfigFile || opts.localConfigPath || LOCAL_CONFIG_FILE;
  const log = opts.log || ((m) => console.log(m));
  const exists = opts.existsSync || fs.existsSync;
  const force = Boolean(opts.force);
  const dryRun = Boolean(opts.dryRun);

  const items = opts.fromJson
    ? readItemsFromJsonFile(opts.fromJson)
    : fetchItemsWithOp(opts);
  const { secretsText, syncConfigText } = buildConfigFromItems(items);

  if (dryRun) {
    log(`# would write ${secretsPath}:\n${secretsText}`);
    log(`# would write ${syncConfigPath}:\n${syncConfigText}`);
    return { written: [], dryRun: true, secretsText, syncConfigText, secretsPath, syncConfigPath };
  }

  const existing = [];
  if (!force) {
    if (exists(secretsPath)) existing.push(secretsPath);
    if (exists(syncConfigPath)) existing.push(syncConfigPath);
  }
  if (existing.length) {
    throw new Error(`refusing to overwrite existing local config: ${existing.join(', ')} — re-run with --force to re-seed`);
  }
  fs.mkdirSync(path.dirname(secretsPath), { recursive: true });
  fs.writeFileSync(secretsPath, secretsText, 'utf8');
  fs.mkdirSync(path.dirname(syncConfigPath), { recursive: true });
  fs.writeFileSync(syncConfigPath, syncConfigText, 'utf8');
  log(`wrote ${secretsPath}`);
  log(`wrote ${syncConfigPath}`);
  return { written: [secretsPath, syncConfigPath], dryRun: false, secretsText, syncConfigText, secretsPath, syncConfigPath };
}

function main(argv = process.argv.slice(2), opts = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    console.error(`${err && err.message ? err.message : String(err)}\n${usage()}`);
    return 2;
  }
  if (parsed.help) {
    console.log(usage());
    return 0;
  }
  try {
    runConfigInit({ ...parsed, ...opts });
    return 0;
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
  DEFAULT_SECRETS_FILE: SECRETS_TEMPLATE_FILE,
  LOCAL_CONFIG_FILE,
  TAG_PREFIX,
  ACCOUNT_TAG,
  E2EE_TAG,
  VAULT_TAG_PREFIX,
  REMOTE_TAG_PREFIX,
  OP_ITEMS_COMMAND,
  OP_INSTALL_URL,
  usage,
  parseArgs,
  parseCliArgs,
  buildConfigFromItems,
  readItemsFromJsonFile,
  fetchItemsWithOp,
  runConfigInit,
  main,
};
