'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const indexGen = require('./index-generate.cjs');
const frameworkConfig = require('./config.cjs');
const { REPO_ROOT } = require('../lib/config.cjs');
const { withTmpDir, writeNote, writeJson } = require('../lib/test-helpers.cjs');

const EXAMPLE_FILE = path.join(REPO_ROOT, 'config', 'framework.config.example.json');
const rawConfig = () => JSON.parse(fs.readFileSync(EXAMPLE_FILE, 'utf8'));
const cfg = () => frameworkConfig.validateFrameworkConfig(rawConfig());

function note(fields, body = '# Heading Title\n\nBody\n') {
  const lines = ['---'];
  for (const [k, v] of Object.entries(fields)) lines.push(`${k}: ${v}`);
  lines.push('---');
  return `${lines.join('\n')}\n${body}`;
}

function vaultWithConfig(dir, mutate) {
  const raw = rawConfig();
  if (mutate) mutate(raw);
  writeJson(path.join(dir, 'scripts', 'framework.config.json'), raw);
  return dir;
}

describe('index entries', () => {
  it('builds bullets from frontmatter, sorted by title, with status and outcome', async () => {
    await withTmpDir('index-gen-entries-', (dir) => {
      writeNote(dir, 'reference/zeta.md', note({ title: 'Zeta Note', status: 'unproven', description: 'The zeta description.' }));
      writeNote(dir, 'reference/alpha.md', note({ title: '"Alpha: Quoted"', status: 'proven', description: '"Alpha description with a colon: yes."' }));
      writeNote(dir, 'investigations/old.md', note({ title: 'Old Investigation', status: 'archived', outcome: 'resolved', description: 'Closed work.' }));
      writeNote(dir, 'investigations/open.md', note({ title: 'Open Investigation', status: 'investigating', description: 'Ongoing work.' }));
      const reference = cfg().folders.find((f) => f.folder === 'reference');
      const investigations = cfg().folders.find((f) => f.folder === 'investigations');
      assert.deepEqual(indexGen.renderEntries(indexGen.buildEntries(dir, cfg(), reference)), [
        '- [Alpha: Quoted](alpha.md) (proven) - Alpha description with a colon: yes.',
        '- [Zeta Note](zeta.md) (unproven) - The zeta description.',
      ]);
      assert.deepEqual(indexGen.renderEntries(indexGen.buildEntries(dir, cfg(), investigations)), [
        '- [Old Investigation](old.md) (archived, resolved) - Closed work.',
        '- [Open Investigation](open.md) (investigating) - Ongoing work.',
      ]);
    });
  });

  it('falls back to the H1, then the file name, and omits missing parts', async () => {
    await withTmpDir('index-gen-fallback-', (dir) => {
      writeNote(dir, 'reference/from-heading.md', note({ status: 'unproven' }, '# Heading Only\n'));
      writeNote(dir, 'reference/no-heading.md', '---\nstatus: unproven\n---\nNo heading here.\n');
      writeNote(dir, 'reference/broken.md', '---\ntitle: "open\n---\n# Broken Yaml\n');
      const reference = cfg().folders.find((f) => f.folder === 'reference');
      assert.deepEqual(indexGen.renderEntries(indexGen.buildEntries(dir, cfg(), reference)), [
        '- [Broken Yaml](broken.md)',
        '- [Heading Only](from-heading.md) (unproven)',
        '- [no-heading](no-heading.md) (unproven)',
      ]);
    });
  });

  it('honors ignore globs, skips index.md itself, and lists subfolders instead of flattening', async () => {
    await withTmpDir('index-gen-scope-', (dir) => {
      vaultWithConfig(dir, (raw) => { raw.ignore = ['**/index.md', 'reference/skip-*.md']; });
      const config = frameworkConfig.loadFrameworkConfig(dir);
      writeNote(dir, 'reference/keep.md', note({ title: 'Keep', status: 'unproven', description: 'Kept.' }));
      writeNote(dir, 'reference/skip-me.md', note({ title: 'Skip', status: 'unproven', description: 'Skipped.' }));
      writeNote(dir, 'reference/index.md', '# Index\n');
      writeNote(dir, 'reference/sub/deep.md', note({ title: 'Deep', status: 'unproven', description: 'Deep note.' }));
      const reference = config.folders.find((f) => f.folder === 'reference');
      assert.deepEqual(indexGen.renderEntries(indexGen.buildEntries(dir, config, reference)), [
        '- [Keep](keep.md) (unproven) - Kept.',
        '- [sub/](sub/) - 1 note',
      ]);
    });
  });

  it('generates an index for every subfolder holding notes, recursively', async () => {
    await withTmpDir('index-gen-tree-', (dir) => {
      vaultWithConfig(dir);
      writeNote(dir, 'reference/top.md', note({ title: 'Top', status: 'unproven', description: 'Top note.' }));
      writeNote(dir, 'reference/a/one.md', note({ title: 'One', status: 'unproven', description: 'One note.' }));
      writeNote(dir, 'reference/a/b/two.md', note({ title: 'Two', status: 'unproven', description: 'Two note.' }));
      writeNote(dir, 'reference/a/b/three.md', note({ title: 'Three', status: 'unproven', description: 'Three note.' }));
      fs.mkdirSync(path.join(dir, 'reference', 'attachments'), { recursive: true });

      const res = indexGen.generateVault(dir);
      const folders = res.folders.map((f) => f.folder);
      assert.deepEqual(folders.filter((f) => f.startsWith('reference')), ['reference', 'reference/a', 'reference/a/b']);

      const top = fs.readFileSync(path.join(dir, 'reference', 'index.md'), 'utf8');
      assert.match(top, /^- \[Top\]\(top\.md\) \(unproven\) - Top note\.$/m);
      assert.match(top, /^- \[a\/\]\(a\/\) - 3 notes$/m);
      assert.doesNotMatch(top, /two\.md|three\.md|one\.md/);

      const mid = fs.readFileSync(path.join(dir, 'reference', 'a', 'index.md'), 'utf8');
      assert.match(mid, /^- \[One\]\(one\.md\) \(unproven\) - One note\.$/m);
      assert.match(mid, /^- \[b\/\]\(b\/\) - 2 notes$/m);

      const leaf = fs.readFileSync(path.join(dir, 'reference', 'a', 'b', 'index.md'), 'utf8');
      assert.match(leaf, /^- \[Three\]\(three\.md\)/m);
      assert.match(leaf, /^- \[Two\]\(two\.md\)/m);

      assert.equal(fs.existsSync(path.join(dir, 'reference', 'attachments', 'index.md')), false);
      assert.equal(indexGen.generateVault(dir).folders.some((f) => f.changed), false, 'idempotent');
    });
  });

  it('skips ignored subfolders entirely (no entry, no index)', async () => {
    await withTmpDir('index-gen-tree-ignored-', (dir) => {
      vaultWithConfig(dir, (raw) => { raw.ignore = ['**/index.md', '**/*-artifacts/**']; });
      writeNote(dir, 'reference/keep.md', note({ title: 'Keep', status: 'unproven', description: 'Kept.' }));
      writeNote(dir, 'reference/dump-artifacts/hidden.md', note({ title: 'Hidden', status: 'unproven', description: 'Ignored.' }));
      const res = indexGen.generateVault(dir);
      assert.equal(res.folders.some((f) => f.folder.includes('artifacts')), false);
      assert.equal(fs.existsSync(path.join(dir, 'reference', 'dump-artifacts', 'index.md')), false);
      const top = fs.readFileSync(path.join(dir, 'reference', 'index.md'), 'utf8');
      assert.doesNotMatch(top, /artifacts|Hidden/);
    });
  });

  it('renders None yet for an empty folder', () => {
    assert.deepEqual(indexGen.renderEntries([]), ['None yet.']);
  });
});

describe('index text application', () => {
  const entries = [
    { title: 'Alpha', rel: 'alpha.md', statusLabel: 'unproven', description: 'First.' },
  ];

  it('replaces only the marked region and preserves the rest', () => {
    const existing = [
      '# Reference', '', 'Prose stays.', '',
      '<!-- generated-index:start -->', '- [Stale](stale.md)', '<!-- generated-index:end -->', '',
      'Trailing prose stays too.', '',
    ].join('\n');
    assert.equal(indexGen.applyToIndexText(existing, entries, 'reference'), [
      '# Reference', '', 'Prose stays.', '',
      '<!-- generated-index:start -->', '- [Alpha](alpha.md) (unproven) - First.', '<!-- generated-index:end -->', '',
      'Trailing prose stays too.', '',
    ].join('\n'));
  });

  it('bootstraps markers under a legacy ## Files heading, replacing the list', () => {
    const existing = '# Reference\n\n## Files\n\n- [Legacy](legacy.md) (unproven) - Old.\n';
    assert.equal(indexGen.applyToIndexText(existing, entries, 'reference'), [
      '# Reference', '', '## Files', '',
      '<!-- generated-index:start -->', '- [Alpha](alpha.md) (unproven) - First.', '<!-- generated-index:end -->', '',
    ].join('\n'));
  });

  it('appends a ## Files section when the index has neither markers nor heading', () => {
    const existing = '# Reference\n\nOnly prose.\n';
    assert.equal(indexGen.applyToIndexText(existing, entries, 'reference'), [
      '# Reference', '', 'Only prose.', '', '## Files', '',
      '<!-- generated-index:start -->', '- [Alpha](alpha.md) (unproven) - First.', '<!-- generated-index:end -->', '',
    ].join('\n'));
  });

  it('creates a skeleton for a missing index', () => {
    assert.equal(indexGen.applyToIndexText(null, [], 'how-to-guides'), [
      '# How-to guides', '', '## Files', '',
      '<!-- generated-index:start -->', 'None yet.', '<!-- generated-index:end -->', '',
    ].join('\n'));
  });

  it('rejects malformed markers instead of guessing', () => {
    assert.throws(
      () => indexGen.applyToIndexText('# R\n\n<!-- generated-index:start -->\n- [x](x.md)\n', entries, 'reference'),
      /malformed generated-index markers \(1 start, 0 end\)/,
    );
    assert.throws(
      () => indexGen.applyToIndexText('<!-- generated-index:end -->\n<!-- generated-index:start -->\n', entries, 'reference'),
      /malformed generated-index markers/,
    );
  });
});

describe('root index folders', () => {
  it('builds alphabetical folder bullets from config descriptions', () => {
    assert.deepEqual(indexGen.renderEntries(indexGen.buildFolderEntries(cfg())), [
      '- [Explanations](explanations/) - Discussions, assessments, and design context.',
      '- [How-to guides](how-to-guides/) - Practical step-by-step guides to solve specific real-world tasks.',
      '- [Investigations](investigations/) - Open problems and closed investigations kept as evidence.',
      '- [Reference](reference/) - Objective descriptions of systems, configurations, schemas, and conventions.',
      '- [Tutorials](tutorials/) - Learning-oriented step-by-step lessons for onboarding.',
    ]);
  });

  it('omits the description when a folder has none', async () => {
    await withTmpDir('index-gen-root-nodesc-', (dir) => {
      vaultWithConfig(dir, (raw) => { delete raw.folders.reference.description; });
      const config = frameworkConfig.loadFrameworkConfig(dir);
      const lines = indexGen.renderEntries(indexGen.buildFolderEntries(config));
      assert.ok(lines.includes('- [Reference](reference/)'));
    });
  });

  it('bootstraps markers under ## Subdirectories, preserving later sections', () => {
    const entries = indexGen.buildFolderEntries(cfg());
    const existing = [
      '# Home Operations Knowledge Base', '',
      '## Subdirectories', '',
      '- [Tutorials](tutorials/) - Learning-oriented step-by-step lessons for onboarding.',
      '- [Reference](reference/) - Objective descriptions of systems, configurations, schemas, and conventions.', '',
      '## Open work', '', 'Bases stay.', '',
    ].join('\n');
    const next = indexGen.applyRootIndexText(existing, entries, 'home-ops');
    assert.match(next, /<!-- generated-index:start -->\n- \[Explanations\]\(explanations\/\)/);
    assert.match(next, /## Open work\n\nBases stay\.\n$/);
    assert.equal(next.split('- [Reference](reference/)').length - 1, 1, 'legacy bullet replaced, not kept');
  });

  it('creates an OKF skeleton root index when none exists', () => {
    const next = indexGen.applyRootIndexText(null, indexGen.buildFolderEntries(cfg()), 'my-vault');
    assert.match(next, /^---\nokf_version: "0\.1"\n---\n\n# My vault\n\n## Subdirectories\n/);
    assert.match(next, /<!-- generated-index:start -->/);
  });

  it('generateVault creates and then idempotently maintains the root index', async () => {
    await withTmpDir('index-gen-root-vault-', (dir) => {
      vaultWithConfig(dir);
      writeNote(dir, 'reference/alpha.md', note({ title: 'Alpha', status: 'unproven', description: 'First.' }));
      const checked = indexGen.generateVault(dir, { checkOnly: true });
      assert.equal(checked.root.changed, true);
      assert.equal(fs.existsSync(path.join(dir, 'index.md')), false, 'checkOnly writes nothing');

      const first = indexGen.generateVault(dir);
      assert.equal(first.root.created, true);
      const rootText = fs.readFileSync(path.join(dir, 'index.md'), 'utf8');
      assert.match(rootText, /^- \[Reference\]\(reference\/\) - Objective descriptions/m);

      const second = indexGen.generateVault(dir);
      assert.equal(second.root.changed, false);
      assert.equal(fs.readFileSync(path.join(dir, 'index.md'), 'utf8'), rootText);
    });
  });
});

describe('generateVault', () => {
  it('creates missing indexes, is idempotent, and honors checkOnly', async () => {
    await withTmpDir('index-gen-vault-', (dir) => {
      vaultWithConfig(dir);
      writeNote(dir, 'reference/alpha.md', note({ title: 'Alpha', status: 'unproven', description: 'First.' }));

      const checked = indexGen.generateVault(dir, { checkOnly: true });
      assert.equal(checked.configured, true);
      assert.equal(fs.existsSync(path.join(dir, 'reference', 'index.md')), false, 'checkOnly writes nothing');

      const first = indexGen.generateVault(dir);
      assert.equal(first.folders.find((f) => f.folder === 'reference').changed, true);
      assert.equal(first.folders.find((f) => f.folder === 'reference').created, true);
      const indexText = fs.readFileSync(path.join(dir, 'reference', 'index.md'), 'utf8');
      assert.match(indexText, /^- \[Alpha\]\(alpha\.md\) \(unproven\) - First\.$/m);
      assert.match(fs.readFileSync(path.join(dir, 'tutorials', 'index.md'), 'utf8'), /None yet\./);

      const second = indexGen.generateVault(dir);
      assert.deepEqual(second.folders.filter((f) => f.changed), []);
      assert.equal(fs.readFileSync(path.join(dir, 'reference', 'index.md'), 'utf8'), indexText);
    });
  });

  it('is a no-op for a vault without a framework config', async () => {
    await withTmpDir('index-gen-none-', (dir) => {
      writeNote(dir, 'reference/alpha.md', note({ title: 'Alpha', status: 'unproven' }));
      assert.deepEqual(indexGen.generateVault(dir), { configured: false, folders: [], root: null });
      assert.equal(fs.existsSync(path.join(dir, 'reference', 'index.md')), false);
    });
  });
});

describe('index CLI', () => {
  const run = async (argv, opts = {}) => {
    const out = [];
    const err = [];
    const code = await indexGen.main(argv, { log: (m) => out.push(m), errorLog: (m) => err.push(m) }, opts);
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  it('generates, then --check passes; a stale index fails --check with exit 1', async () => {
    await withTmpDir('index-gen-cli-', async (dir) => {
      vaultWithConfig(dir);
      writeNote(dir, 'reference/alpha.md', note({ title: 'Alpha', status: 'unproven', description: 'First.' }));

      const stale = await run(['--vault', dir, '--check']);
      assert.equal(stale.code, 1);
      assert.match(stale.out, /reference\/index\.md: stale/);

      const made = await run(['--vault', dir]);
      assert.equal(made.code, 0);
      assert.match(made.out, /index: 6 index\(es\), 6 changed/);

      const clean = await run(['--vault', dir, '--check']);
      assert.equal(clean.code, 0);
      assert.match(clean.out, /index: 6 index\(es\), 0 changed/);

      writeNote(dir, 'reference/beta.md', note({ title: 'Beta', status: 'proven', description: 'Second.' }));
      const staleAgain = await run(['--vault', dir, '--check']);
      assert.equal(staleAgain.code, 1);
      assert.match(staleAgain.out, /reference\/index\.md: stale/);
    });
  });

  it('is a no-op without a config, exits 2 on a bad config, and --all works', async () => {
    await withTmpDir('index-gen-cli-none-', async (dir) => {
      const res = await run(['--vault', dir]);
      assert.equal(res.code, 0);
      assert.match(res.out, /no scripts\/framework\.config\.json/);
    });
    await withTmpDir('index-gen-cli-bad-', async (dir) => {
      writeJson(path.join(dir, 'scripts', 'framework.config.json'), { version: 1, statuses: [], folders: {} });
      const res = await run(['--vault', dir]);
      assert.equal(res.code, 2);
      assert.match(res.err, /statuses: must not be empty/);
    });
    await withTmpDir('index-gen-cli-all-', async (root) => {
      const a = path.join(root, 'A');
      vaultWithConfig(a);
      writeNote(a, 'reference/x.md', note({ title: 'X', status: 'unproven', description: 'X note.' }));
      const res = await run(['--all'], { cfg: { vaults: [{ folder: 'A', path: a }] } });
      assert.equal(res.code, 0);
      assert.match(res.out, /^\[A\] reference\/index\.md: created/m);
      assert.match(fs.readFileSync(path.join(a, 'reference', 'index.md'), 'utf8'), /\[X\]\(x\.md\)/);
    });
  });

  it('rejects unknown flags, --all with --vault, and paths', async () => {
    assert.throws(() => indexGen.parseArgs(['--nope']), /--nope/);
    assert.throws(() => indexGen.parseArgs(['--all', '--vault', 'x']), /--all takes no --vault/);
    assert.throws(() => indexGen.parseArgs(['reference']), /unexpected argument: reference/);
  });
});
