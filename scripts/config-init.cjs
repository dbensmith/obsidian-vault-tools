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
//                                 (or the item's `username` field, exposed
//                                 by `op item list` as `additional_information`;
//                                 the remote vault name defaults to the folder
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
// Refuses to overwrite (and doesn't call `op`) when both files exist unless
// --force; when exactly one exists, only the missing one is seeded. --dry-run
// prints what would be written and writes nothing. --from-json <file> reads a
// saved `op item list` JSON response instead of calling `op` (tests,
// automation).
//
// New-machine flow: install mise, clone, `mise trust`,
// `mise run config:init`, `mise run config:check`, `mise run setup`,
// `mise run setup:check`.
const fs = require('node:fs');
const { SECRETS_TEMPLATE_FILE, LOCAL_CONFIG_FILE } = require('./lib/config.cjs');
const fsLib = require('./lib/fs.cjs');
const cliLib = require('./lib/cli.cjs');
const secretsLib = require('./lib/secrets.cjs');
const { e2eeSecretName, ACCOUNT_SECRET_NAMES } = secretsLib;

const TAG_PREFIX = 'obsidian-vault-tools';
const ACCOUNT_TAG = `${TAG_PREFIX}/account`;
const E2EE_TAG = `${TAG_PREFIX}/e2ee`;
const VAULT_TAG_PREFIX = `${TAG_PREFIX}/vault/`;
const REMOTE_TAG_PREFIX = `${TAG_PREFIX}/remote/`;
const OP_ITEMS_COMMAND = ['item', 'list', '--tags', TAG_PREFIX, '--format', 'json'];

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
    '  Each vault E2EE item    tag obsidian-vault-tools/e2ee; vault name comes',
    '                          from obsidian-vault-tools/vault/<folder> or the',
    '                          item username (additional_information in op item',
    '                          list). Optional obsidian-vault-tools/remote/<name>',
    '                          overrides the remote vault name, which otherwise',
    '                          defaults to the folder name',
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
  const parsed = cliLib.parseArgs(argv, {
    booleans: ['force', 'dry-run'],
    values: ['from-json'],
  });
  return {
    force: parsed.flags.force,
    dryRun: parsed.flags.dryRun,
    fromJson: parsed.values.fromJson,
    help: parsed.flags.help,
  };
}

function extractUsername(item) {
  if (typeof item.additional_information === 'string' && item.additional_information.trim() !== '') {
    return item.additional_information.trim();
  }
  if (Array.isArray(item.fields)) {
    const field = item.fields.find((f) => f && typeof f === 'object' && (
      f.purpose === 'USERNAME'
      || f.id === 'username'
      || (typeof f.label === 'string' && f.label.toLowerCase() === 'username')
    ));
    if (field && typeof field.value === 'string' && field.value.trim() !== '') {
      return field.value.trim();
    }
  }
  return '';
}

function normalizeItem(item) {
  if (!item || typeof item !== 'object') return null;
  const vault = item.vault && typeof item.vault === 'object' ? item.vault : {};
  const vaultId = vault.id || null;
  return {
    id: item.id || null,
    title: item.title || '',
    vaultId,
    vaultName: vault.name || vaultId || '',
    tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
    username: extractUsername(item),
  };
}

function hasTag(item, tag) {
  return item.tags.includes(tag);
}

function tagsWithPrefix(item, prefix) {
  return item.tags.filter((t) => t.startsWith(prefix) && t.slice(prefix.length) !== '');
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
    if (folderTags.length > 1) {
      throw new Error(`E2EE item "${item.title || item.id}" has multiple vault folder tags (${folderTags.join(', ')}) — exactly one is allowed`);
    }
    const folder = folderTags.length === 1
      ? folderTags[0].slice(VAULT_TAG_PREFIX.length)
      : item.username;
    if (!folder) {
      throw new Error(`E2EE item "${item.title || item.id}" has no ${VAULT_TAG_PREFIX}<folder> tag or username field — add one tag or set the item username`);
    }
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
  vaults.sort((a, b) => fsLib.compareStrings(a.folder, b.folder));

  const ref = (item, field) => `${'op'}://${item.vaultId}/${item.id}/${field}`;
  // 1Password field LABELS per account secret (op item list has no field IDs).
  const accountFieldLabels = {
    OBSIDIAN_EMAIL: 'username',
    OBSIDIAN_PASSWORD: 'password',
    OBSIDIAN_MFA: 'one-time password?attribute=otp',
  };
  const lines = [
    `# Obsidian account. vault: ${account.vaultName}, item: ${account.title}`,
    ...ACCOUNT_SECRET_NAMES.map((name) => `${name}=${ref(account, accountFieldLabels[name])}`),
    '# End-to-end encryption password for each vault folder: OBSIDIAN_E2EE_<FOLDER>,',
    '# folder name upper-cased with every non-alphanumeric character replaced by _ (my-vault -> MY_VAULT).',
  ];
  for (const v of vaults) {
    lines.push(`# vault: ${v.item.vaultName}, item: ${v.item.title}`);
    lines.push(`${e2eeSecretName(v.folder)}=${ref(v.item, 'password')}`);
  }
  const secretsText = `${lines.join('\n')}\n`;
  const syncConfigText = fsLib.serializeJson({
    vaults: vaults.map((v) => ({ folder: v.folder, remoteVault: v.remoteVault })),
  });
  return { secretsText, syncConfigText, vaults, account };
}

function readItemsFromJsonFile(file) {
  const parsed = fsLib.readJson(file, { label: `--from-json file ${file}` });
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.items)) {
    return parsed.items;
  }
  return parsed;
}

// Fetch the tagged items with exactly one `op` process. Injectable via
// opts.opRun (spawnSync-shaped (cmd, args, opts) => result).
function fetchItemsWithOp(opts = {}) {
  let r;
  try {
    r = secretsLib.runOpCommand([...OP_ITEMS_COMMAND], { opRun: opts.opRun, timeout: opts.timeout });
  } catch (err) {
    throw new Error(`could not run \`op item list\`: ${cliLib.errorText(err)}`);
  }
  const out = String(r.out || '');
  if (r.error || r.status !== 0) {
    const hint = secretsLib.opFailureHint(r);
    if (hint) throw new Error(hint);
    const detail = secretsLib.sanitizeErrorText(out);
    throw new Error(`\`op item list --tags ${TAG_PREFIX} --format json\` failed (exit ${r.status})${detail ? `: ${detail}` : ''}`);
  }
  try {
    return JSON.parse(out);
  } catch (err) {
    throw new Error(`could not parse the \`op item list\` JSON response: ${cliLib.errorText(err)}`);
  }
}

// Seed both local config files. opts: { force, dryRun, fromJson, opRun,
// secretsPath, syncConfigPath, log }. Synchronous by design (one spawned
// process + file writes); callers in setup-machine.cjs use it directly.
function runConfigInit(opts = {}) {
  const secretsPath = opts.secretsPath || SECRETS_TEMPLATE_FILE;
  const syncConfigPath = opts.syncConfigPath || LOCAL_CONFIG_FILE;
  const log = opts.log || ((m) => console.log(m));
  const exists = opts.existsSync || fs.existsSync;
  const force = Boolean(opts.force);
  const dryRun = Boolean(opts.dryRun);

  // Decide what is missing BEFORE calling `op`: a refused run must not
  // spend its one 1Password prompt. One existing file of the pair is not a
  // refusal: only the missing one is seeded (no --force needed).
  const existing = [];
  if (!force) {
    if (exists(secretsPath)) existing.push(secretsPath);
    if (exists(syncConfigPath)) existing.push(syncConfigPath);
  }
  if (existing.length === 2) {
    throw new Error(`refusing to overwrite existing local config: ${existing.join(', ')} — re-run with --force to re-seed`);
  }
  const writeSecrets = force || !existing.includes(secretsPath);
  const writeSyncConfig = force || !existing.includes(syncConfigPath);

  const items = opts.fromJson
    ? readItemsFromJsonFile(opts.fromJson)
    : fetchItemsWithOp(opts);
  const { secretsText, syncConfigText } = buildConfigFromItems(items);

  if (dryRun) {
    if (writeSecrets) log(`# would write ${secretsPath}:\n${secretsText}`);
    if (writeSyncConfig) log(`# would write ${syncConfigPath}:\n${syncConfigText}`);
    return { written: [], dryRun: true, secretsText, syncConfigText, secretsPath, syncConfigPath };
  }

  const written = [];
  if (writeSecrets) {
    fsLib.writeAtomic(secretsPath, secretsText);
    written.push(secretsPath);
  }
  if (writeSyncConfig) {
    fsLib.writeAtomic(syncConfigPath, syncConfigText);
    written.push(syncConfigPath);
  }
  for (const file of written) log(`wrote ${file}`);
  return { written, dryRun: false, secretsText, syncConfigText, secretsPath, syncConfigPath };
}

function main(argv = process.argv.slice(2), opts = {}) {
  return cliLib.runMain((args, ctx) => {
    const parsed = parseArgs(args);
    if (parsed.help) {
      ctx.log(usage());
      return 0;
    }
    runConfigInit({ ...parsed, ...opts, log: opts.log || ctx.log });
    return 0;
  }, { argv, usage, log: opts.log, errorLog: opts.errorLog, errorExit: 1 });
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  OP_ITEMS_COMMAND,
  buildConfigFromItems,
  runConfigInit,
};
