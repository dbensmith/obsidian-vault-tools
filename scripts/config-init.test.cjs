'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  buildConfigFromItems,
  runConfigInit,
  OP_ITEMS_COMMAND,
} = require('./config-init.cjs');
const { tmpDir, cleanupDir, opRef, makeVault } = require('./lib/test-helpers.cjs');

// Fake 1Password IDs (short, obviously fake) and reference builder.
const ref = (vaultId, itemId, field) => opRef(vaultId, itemId, field);
const accountItem = {
  id: 'acctitemfake001',
  title: 'Obsidian account',
  vault: { id: 'vaultfake001', name: 'Example vault' },
  tags: ['obsidian-vault-tools/account'],
};
const e2eeNotes = {
  id: 'e2eeitemfake001',
  title: 'Obsidian E2EE — Notes',
  vault: { id: 'vaultfake001', name: 'Example vault' },
  tags: ['obsidian-vault-tools/e2ee', 'obsidian-vault-tools/vault/Notes'],
};
const e2eeWork = {
  id: 'e2eeitemfake002',
  title: 'Obsidian E2EE — Work',
  vault: { id: 'vaultfake002', name: 'Work vault' },
  tags: ['obsidian-vault-tools/e2ee', 'obsidian-vault-tools/vault/Work', 'obsidian-vault-tools/remote/Work Remote'],
};
const unrelated = {
  id: 'otheritemfake01',
  title: 'Something else',
  vault: { id: 'vaultfake009', name: 'Other' },
  tags: ['unrelated'],
};
const fixtureItems = [e2eeWork, unrelated, accountItem, e2eeNotes];

function tmpConfigDir() {
  const dir = tmpDir('vault-tools-config-init-');
  return {
    dir,
    secretsPath: path.join(dir, 'config', 'secrets.env.tpl'),
    syncConfigPath: path.join(dir, 'config', 'sync.config.local.json'),
    cleanup: () => cleanupDir(dir),
  };
}

describe('buildConfigFromItems', () => {
  it('builds references by field label and vault entries from tags, sorted by folder', () => {
    const { secretsText, syncConfigText } = buildConfigFromItems(fixtureItems);
    assert.ok(secretsText.includes(`OBSIDIAN_EMAIL=${ref('vaultfake001', 'acctitemfake001', 'username')}`));
    assert.ok(secretsText.includes(`OBSIDIAN_PASSWORD=${ref('vaultfake001', 'acctitemfake001', 'password')}`));
    assert.ok(secretsText.includes(`OBSIDIAN_MFA=${ref('vaultfake001', 'acctitemfake001', 'one-time password?attribute=otp')}`));
    assert.ok(secretsText.includes(`# Obsidian account. vault: Example vault, item: Obsidian account`));
    assert.ok(secretsText.includes(`# vault: Example vault, item: Obsidian E2EE — Notes`));
    assert.ok(secretsText.includes(`OBSIDIAN_E2EE_NOTES=${ref('vaultfake001', 'e2eeitemfake001', 'password')}`));
    assert.ok(secretsText.includes(`# vault: Work vault, item: Obsidian E2EE — Work`));
    assert.ok(secretsText.includes(`OBSIDIAN_E2EE_WORK=${ref('vaultfake002', 'e2eeitemfake002', 'password')}`));
    assert.ok(secretsText.indexOf('OBSIDIAN_E2EE_NOTES') < secretsText.indexOf('OBSIDIAN_E2EE_WORK'), 'sorted by folder');
    assert.deepEqual(JSON.parse(syncConfigText), {
      vaults: [
        { folder: 'Notes', remoteVault: 'Notes' },
        { folder: 'Work', remoteVault: 'Work Remote' },
      ],
    });
  });

  it('errors clearly when no account item is tagged', () => {
    assert.throws(() => buildConfigFromItems([e2eeNotes]), /no item tagged obsidian-vault-tools\/account/);
  });

  it('errors clearly on duplicate account items', () => {
    assert.throws(
      () => buildConfigFromItems([accountItem, { ...accountItem, id: 'acctitemfake002', title: 'Second account' }, e2eeNotes]),
      /multiple items tagged obsidian-vault-tools\/account.*Second account/,
    );
  });

  it('errors clearly when an E2EE item has no vault folder tag or username', () => {
    const bad = { ...e2eeNotes, tags: ['obsidian-vault-tools/e2ee'] };
    assert.throws(() => buildConfigFromItems([accountItem, bad]), /E2EE item .* has no obsidian-vault-tools\/vault\/<folder> tag or username field/);
  });

  it('uses username (additional_information or fields) for folder and remoteVault when no vault tag is present', () => {
    const fromOverview = {
      id: 'e2eeitemfake003',
      title: 'Obsidian E2EE — Personal',
      vault: { id: 'vaultfake001', name: 'Example vault' },
      tags: ['obsidian-vault-tools/e2ee'],
      additional_information: 'Personal',
    };
    const fromFields = {
      id: 'e2eeitemfake004',
      title: 'Obsidian E2EE — Journal',
      vault: { id: 'vaultfake001', name: 'Example vault' },
      tags: ['obsidian-vault-tools/e2ee'],
      fields: [{ id: 'username', label: 'username', value: 'Journal' }],
    };
    const { secretsText, syncConfigText } = buildConfigFromItems([accountItem, fromOverview, fromFields]);
    assert.ok(secretsText.includes(`OBSIDIAN_E2EE_PERSONAL=${ref('vaultfake001', 'e2eeitemfake003', 'password')}`));
    assert.ok(secretsText.includes(`OBSIDIAN_E2EE_JOURNAL=${ref('vaultfake001', 'e2eeitemfake004', 'password')}`));
    assert.deepEqual(JSON.parse(syncConfigText), {
      vaults: [
        { folder: 'Journal', remoteVault: 'Journal' },
        { folder: 'Personal', remoteVault: 'Personal' },
      ],
    });
  });

  it('prefers the obsidian-vault-tools/vault/<folder> tag over username when both are present', () => {
    const tagged = { ...e2eeNotes, additional_information: 'DifferentName' };
    const { syncConfigText } = buildConfigFromItems([accountItem, tagged]);
    assert.deepEqual(JSON.parse(syncConfigText), {
      vaults: [{ folder: 'Notes', remoteVault: 'Notes' }],
    });
  });

  it('errors clearly on duplicate E2EE items for one folder', () => {
    const dup = { ...e2eeNotes, id: 'e2eeitemfake099', title: 'Duplicate Notes E2EE' };
    assert.throws(() => buildConfigFromItems([accountItem, e2eeNotes, dup]), /duplicate E2EE items for vault folder "Notes"/);
  });
});

describe('runConfigInit file behaviour', () => {
  it('--from-json writes both files and never calls op', () => {
    const t = tmpConfigDir();
    try {
      const jsonPath = path.join(t.dir, 'op-list.json');
      fs.writeFileSync(jsonPath, JSON.stringify(fixtureItems), 'utf8');
      const opRun = () => { throw new Error('op must not be called with --from-json'); };
      const res = runConfigInit({
        fromJson: jsonPath,
        secretsPath: t.secretsPath,
        syncConfigPath: t.syncConfigPath,
        opRun,
        log: () => {},
      });
      assert.deepEqual(res.written, [t.secretsPath, t.syncConfigPath]);
      assert.ok(fs.readFileSync(t.secretsPath, 'utf8').includes('OBSIDIAN_E2EE_WORK='));
      assert.deepEqual(JSON.parse(fs.readFileSync(t.syncConfigPath, 'utf8')).vaults.length, 2);
    } finally { t.cleanup(); }
  });

  it('refuses to overwrite when both files exist, before calling op; --force re-seeds both', () => {
    const t = tmpConfigDir();
    try {
      const jsonPath = path.join(t.dir, 'op-list.json');
      fs.writeFileSync(jsonPath, JSON.stringify(fixtureItems), 'utf8');
      fs.mkdirSync(path.dirname(t.secretsPath), { recursive: true });
      fs.writeFileSync(t.secretsPath, '# existing secrets\n', 'utf8');
      fs.writeFileSync(t.syncConfigPath, '# existing sync\n', 'utf8');
      const base = { fromJson: jsonPath, secretsPath: t.secretsPath, syncConfigPath: t.syncConfigPath, log: () => {} };
      let opCalls = 0;
      const opRun = () => { opCalls++; return { status: 0, stdout: JSON.stringify(fixtureItems) }; };
      assert.throws(() => runConfigInit({ ...base, opRun }), /refusing to overwrite existing local config.*secrets\.env\.tpl/);
      assert.equal(opCalls, 0, 'a refused run must not spend its op prompt');
      assert.equal(fs.readFileSync(t.secretsPath, 'utf8'), '# existing secrets\n');
      assert.equal(fs.readFileSync(t.syncConfigPath, 'utf8'), '# existing sync\n');
      runConfigInit({ ...base, force: true, opRun });
      assert.ok(fs.readFileSync(t.secretsPath, 'utf8').includes('OBSIDIAN_EMAIL='));
      assert.ok(fs.readFileSync(t.syncConfigPath, 'utf8').includes('"Notes"'));
    } finally { t.cleanup(); }
  });

  it('seeds only the missing file when one of the pair already exists (no --force)', () => {
    const t = tmpConfigDir();
    try {
      const jsonPath = path.join(t.dir, 'op-list.json');
      fs.writeFileSync(jsonPath, JSON.stringify(fixtureItems), 'utf8');
      fs.mkdirSync(path.dirname(t.secretsPath), { recursive: true });
      fs.writeFileSync(t.secretsPath, '# existing secrets\n', 'utf8');
      const res = runConfigInit({
        fromJson: jsonPath,
        secretsPath: t.secretsPath,
        syncConfigPath: t.syncConfigPath,
        log: () => {},
      });
      assert.deepEqual(res.written, [t.syncConfigPath]);
      assert.equal(fs.readFileSync(t.secretsPath, 'utf8'), '# existing secrets\n', 'the existing file is never overwritten');
      assert.ok(fs.readFileSync(t.syncConfigPath, 'utf8').includes('"Notes"'));
    } finally { t.cleanup(); }
  });

  it('--dry-run prints references and writes nothing', () => {
    const t = tmpConfigDir();
    try {
      const lines = [];
      const jsonPath = path.join(t.dir, 'op-list.json');
      fs.writeFileSync(jsonPath, JSON.stringify(fixtureItems), 'utf8');
      const res = runConfigInit({
        fromJson: jsonPath,
        secretsPath: t.secretsPath,
        syncConfigPath: t.syncConfigPath,
        dryRun: true,
        log: (m) => lines.push(String(m)),
      });
      assert.deepEqual(res.written, []);
      assert.equal(fs.existsSync(t.secretsPath), false);
      assert.equal(fs.existsSync(t.syncConfigPath), false);
      const printed = lines.join('\n');
      assert.ok(printed.includes(ref('vaultfake001', 'acctitemfake001', 'username')), 'references are not secrets and may be printed');
      assert.ok(printed.includes('"folder": "Work"'));
    } finally { t.cleanup(); }
  });
});

describe('shipped local config example', () => {
  it('config/sync.config.local.example.json lists the test-helpers default vaults', () => {
    const examplePath = path.join(__dirname, '..', 'config', 'sync.config.local.example.json');
    const example = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
    const tmp = tmpDir('vault-tools-example-');
    try {
      assert.deepEqual(
        example.vaults.map((v) => v.folder),
        [makeVault(tmp).folder, makeVault(tmp, 'Work').folder],
      );
      for (const v of example.vaults) assert.equal(v.remoteVault, v.folder);
    } finally { cleanupDir(tmp); }
  });
});

describe('runConfigInit op integration (fake runner only)', () => {
  it('makes exactly one op call with the documented command', () => {
    const t = tmpConfigDir();
    try {
      const calls = [];
      const res = runConfigInit({
        secretsPath: t.secretsPath,
        syncConfigPath: t.syncConfigPath,
        log: () => {},
        opRun: (cmd, args) => {
          calls.push([cmd, ...args]);
          return { status: 0, stdout: JSON.stringify(fixtureItems) };
        },
      });
      assert.deepEqual(calls, [['op', ...OP_ITEMS_COMMAND]]);
      assert.equal(res.written.length, 2);
    } finally { t.cleanup(); }
  });

  it('reports op not signed in clearly', () => {
    const t = tmpConfigDir();
    try {
      assert.throws(() => runConfigInit({
        secretsPath: t.secretsPath,
        syncConfigPath: t.syncConfigPath,
        log: () => {},
        opRun: () => ({ status: 1, stdout: '[ERROR] not signed in to account' }),
      }), /not signed in.*OP_SERVICE_ACCOUNT_TOKEN/);
      assert.equal(fs.existsSync(t.secretsPath), false);
    } finally { t.cleanup(); }
  });

  it('reports a missing op binary with the official install link', () => {
    const t = tmpConfigDir();
    try {
      const err = new Error('spawn op ENOENT');
      err.code = 'ENOENT';
      assert.throws(() => runConfigInit({
        secretsPath: t.secretsPath,
        syncConfigPath: t.syncConfigPath,
        log: () => {},
        opRun: () => ({ status: -1, error: err }),
      }), /was not found on PATH.*developer\.1password\.com\/docs\/cli\/get-started/);
    } finally { t.cleanup(); }
  });
});
