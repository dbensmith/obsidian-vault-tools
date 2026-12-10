'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const agentHook = require('./agent-hook.cjs');

const HOOK_CJS = path.join(__dirname, 'agent-hook.cjs');
const FAKE_LINTER_DIR = path.join(__dirname, '..', 'obsidian-linter', 'fixtures', 'fake-linter');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function installFakeLinter(vaultDir) {
  const pluginDir = path.join(vaultDir, '.obsidian', 'plugins', 'obsidian-linter');
  fs.mkdirSync(pluginDir, { recursive: true });
  for (const name of ['main.js', 'manifest.json', 'styles.css']) {
    fs.copyFileSync(path.join(FAKE_LINTER_DIR, name), path.join(pluginDir, name));
  }
}

describe('agent-hook payload normalisation', () => {
  it('Claude PostToolUse: tool_input.file_path + cwd', () => {
    const out = agentHook.normalizePayload({
      tool_input: { file_path: 'C:\\vault\\Note.md' },
      cwd: 'C:\\vault',
    }, 'claude', 'post-edit');
    assert.deepEqual(out, { filePaths: ['C:\\vault\\Note.md'], cwd: 'C:\\vault' });
  });

  it('Claude Stop: cwd only, no file paths', () => {
    const out = agentHook.normalizePayload({
      tool_input: { file_path: 'C:\\vault\\Note.md' },
      cwd: 'C:\\vault',
    }, 'claude', 'stop');
    assert.deepEqual(out, { filePaths: [], cwd: 'C:\\vault' });
  });

  it('agy PostToolUse: toolCall.args.Path, empty cwd falls back to workspacePaths[0]', () => {
    const out = agentHook.normalizePayload({
      toolCall: { name: 'write_file', args: { Path: 'C:\\vault\\Note.md' } },
      cwd: '',
      workspacePaths: ['C:\\vault'],
      error: '',
    }, 'agy', 'post-edit');
    assert.deepEqual(out, { filePaths: ['C:\\vault\\Note.md'], cwd: 'C:\\vault' });
  });

  it('agy accepts snake_case variants defensively', () => {
    const out = agentHook.normalizePayload({
      tool_call: { name: 'edit_file', args: { path: 'C:\\vault\\Note.md' } },
      workspace_paths: ['C:\\vault'],
      continuation_active: false,
    }, 'agy', 'post-edit');
    assert.deepEqual(out, { filePaths: ['C:\\vault\\Note.md'], cwd: 'C:\\vault' });
  });

  it('agy ignores a failed tool call (non-empty error)', () => {
    const out = agentHook.normalizePayload({
      toolCall: { name: 'write_file', args: { Path: 'C:\\vault\\Note.md' } },
      cwd: 'C:\\vault',
      error: 'disk full',
    }, 'agy', 'post-edit');
    assert.deepEqual(out.filePaths, []);
  });

  it('agy ignores non-write tools and Stop carries cwd/workspacePaths', () => {
    const post = agentHook.normalizePayload({
      toolCall: { name: 'run_command', args: { Path: 'C:\\vault\\Note.md' } },
      cwd: 'C:\\vault',
    }, 'agy', 'post-edit');
    assert.deepEqual(post.filePaths, []);
    const stop = agentHook.normalizePayload({
      cwd: '', workspacePaths: ['C:\\vault'], continuationActive: true,
    }, 'agy', 'stop');
    assert.deepEqual(stop, { filePaths: [], cwd: 'C:\\vault' });
  });

  it('opencode: plugin passes { filePaths, cwd } directly', () => {
    const out = agentHook.normalizePayload(
      { filePaths: ['a.md', 'b.md'], cwd: 'C:\\vault' }, 'opencode', 'post-edit');
    assert.deepEqual(out, { filePaths: ['a.md', 'b.md'], cwd: 'C:\\vault' });
  });

  it('parseArgs supports --flag value and --flag=value', () => {
    assert.deepEqual(agentHook.parseArgs(['--harness', 'agy', '--event', 'stop']),
      { harness: 'agy', event: 'stop' });
    assert.deepEqual(agentHook.parseArgs(['--harness=opencode', '--event=post-edit']),
      { harness: 'opencode', event: 'post-edit' });
  });
});

describe('agent-hook vault loading (plain fs)', () => {
  it('resolves vaults from tracked + local config and env extras', () => {
    const repo = tmpDir('agent-hook-config-');
    const home = tmpDir('agent-hook-home-');
    try {
      fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'config', 'sync.config.json'), JSON.stringify({
        root: '~/Obsidian', vaults: [],
      }), 'utf8');
      fs.writeFileSync(path.join(repo, 'config', 'sync.config.local.json'), JSON.stringify({
        vaults: [{ folder: 'Notes', remoteVault: 'Notes' }],
      }), 'utf8');
      const extra = path.join(repo, 'extra-vault');
      const paths = agentHook.loadVaultPathsFast({
        repoRoot: repo,
        homedir: home,
        env: { OBSIDIAN_LINT_EXTRA_VAULTS: extra },
      });
      assert.deepEqual(paths, [path.join(home, 'Obsidian', 'Notes'), extra]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('agent-hook fast path', () => {
  it('exits 0 without loading the linter when the note is outside every vault', async () => {
    let loaderCalls = 0;
    const vault = path.resolve('C:\\Users\\user\\Obsidian\\Notes');
    const res = await agentHook.runHook({
      harness: 'claude', event: 'post-edit',
      payload: { tool_input: { file_path: 'C:\\elsewhere\\Note.md' }, cwd: 'C:\\elsewhere' },
    }, {
      vaultPaths: [vault],
      loadLinter: () => { loaderCalls++; throw new Error('linter must not load'); },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, '');
    assert.equal(loaderCalls, 0);
  });

  it('exits 0 without loading the linter for a non-Markdown path inside a vault', async () => {
    let loaderCalls = 0;
    const vault = tmpDir('agent-hook-vault-');
    try {
      const res = await agentHook.runHook({
        harness: 'claude', event: 'post-edit',
        payload: { tool_input: { file_path: path.join(vault, 'image.png') }, cwd: vault },
      }, {
        vaultPaths: [vault],
        loadLinter: () => { loaderCalls++; throw new Error('linter must not load'); },
      });
      assert.equal(res.exitCode, 0);
      assert.equal(loaderCalls, 0);
    } finally { fs.rmSync(vault, { recursive: true, force: true }); }
  });

  it('exits 0 without loading the linter on Stop outside a vault; agy still prints {}', async () => {
    let loaderCalls = 0;
    const res = await agentHook.runHook({
      harness: 'agy', event: 'stop',
      payload: { cwd: 'C:\\elsewhere', workspacePaths: ['C:\\elsewhere'] },
    }, {
      vaultPaths: [path.resolve('C:\\Users\\user\\Obsidian\\Notes')],
      loadLinter: () => { loaderCalls++; throw new Error('linter must not load'); },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, '{}\n');
    assert.equal(loaderCalls, 0);
  });

  it('exits 0 with no file path on post-edit', async () => {
    let loaderCalls = 0;
    const res = await agentHook.runHook({
      harness: 'claude', event: 'post-edit', payload: { cwd: 'C:\\vault' },
    }, {
      vaultPaths: ['C:\\vault'],
      loadLinter: () => { loaderCalls++; throw new Error('linter must not load'); },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(loaderCalls, 0);
  });
});

describe('agent-hook output contracts (injected runner)', () => {
  const vault = 'C:\\vault';
  const note = 'C:\\vault\\Note.md';

  it('Claude post-edit: lint failure prints the reason to stderr and exits 2', async () => {
    const res = await agentHook.runHook({
      harness: 'claude', event: 'post-edit',
      payload: { tool_input: { file_path: note }, cwd: vault },
    }, {
      vaultPaths: [vault],
      loadLinter: async () => async () => ({ status: 2, stdout: '', stderr: 'obsidian-linter: broken YAML\n' }),
    });
    assert.equal(res.exitCode, 2);
    assert.match(res.stderr, /broken YAML/);
  });

  it('Claude post-edit success exits 0 and swallows stdout', async () => {
    const res = await agentHook.runHook({
      harness: 'claude', event: 'post-edit',
      payload: { tool_input: { file_path: note }, cwd: vault },
    }, {
      vaultPaths: [vault],
      runLint: async () => ({ status: 0, stdout: 'changed: Note.md\n', stderr: '' }),
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
  });

  it('Claude Stop never blocks, even when the sweep fails', async () => {
    const res = await agentHook.runHook({
      harness: 'claude', event: 'stop', payload: { cwd: vault },
    }, {
      vaultPaths: [vault],
      runLint: async () => ({ status: 2, stdout: '', stderr: 'sweep failed\n' }),
    });
    assert.equal(res.exitCode, 0);
    assert.match(res.stderr, /sweep failed/);
  });

  it('agy always prints {} and exits 0, failures only on stderr', async () => {
    const opts = {
      vaultPaths: [vault],
      runLint: async () => ({ status: 2, stdout: 'noise', stderr: 'could not lint\n' }),
    };
    const failed = await agentHook.runHook({
      harness: 'agy', event: 'post-edit',
      payload: { toolCall: { name: 'edit_file', args: { Path: note } }, cwd: vault, error: '' },
    }, opts);
    assert.equal(failed.exitCode, 0);
    assert.equal(failed.stdout, '{}\n');
    assert.match(failed.stderr, /could not lint/);

    const ok = await agentHook.runHook({
      harness: 'agy', event: 'stop', payload: { cwd: vault },
    }, { vaultPaths: [vault], runLint: async () => ({ status: 0, stdout: '', stderr: '' }) });
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.stdout, '{}\n');
  });

  it('opencode is exit-code only', async () => {
    const failed = await agentHook.runHook({
      harness: 'opencode', event: 'post-edit', payload: { filePaths: [note], cwd: vault },
    }, {
      vaultPaths: [vault],
      runLint: async () => ({ status: 2, stdout: 'out', stderr: 'err' }),
    });
    assert.equal(failed.exitCode, 2);
    assert.equal(failed.stdout, '');
    assert.equal(failed.stderr, '');
    const stop = await agentHook.runHook({
      harness: 'opencode', event: 'stop', payload: { filePaths: [], cwd: vault },
    }, {
      vaultPaths: [vault],
      runLint: async () => ({ status: 2, stdout: '', stderr: 'err' }),
    });
    assert.equal(stop.exitCode, 0);
  });

  it('never throws: an exploding loader exits 0 with the error on stderr', async () => {
    const res = await agentHook.runHook({
      harness: 'claude', event: 'post-edit',
      payload: { tool_input: { file_path: note }, cwd: vault },
    }, {
      vaultPaths: [vault],
      loadLinter: () => { throw new Error('loader exploded'); },
    });
    assert.equal(res.exitCode, 0);
    assert.match(res.stderr, /loader exploded/);
  });

  it('groups files by vault and skips files outside every vault', async () => {
    const calls = [];
    const res = await agentHook.runHook({
      harness: 'opencode', event: 'post-edit',
      payload: { filePaths: [note, 'C:\\other\\Two.md', 'C:\\vault\\Three.md'], cwd: vault },
    }, {
      vaultPaths: [vault, 'C:\\other'],
      runLint: async (arg) => { calls.push(arg); return { status: 0, stdout: '', stderr: '' }; },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].filePaths, [path.resolve('C:\\vault\\Note.md'), path.resolve('C:\\vault\\Three.md')]);
    assert.deepEqual(calls[1].filePaths, [path.resolve('C:\\other\\Two.md')]);
  });
});

describe('agent-hook CLI end-to-end (fake linter plugin)', () => {
  function spawnHook(args, payload, vaultDir) {
    return spawnSync(process.execPath, [HOOK_CJS, ...args], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: {
        ...process.env,
        OBSIDIAN_VAULT: '',
        OBSIDIAN_LINT_EXTRA_VAULTS: vaultDir,
        OBSIDIAN_LINT_BACKEND: 'headless',
      },
    });
  }

  it('Claude post-edit lints the scratch note', () => {
    const vaultDir = tmpDir('agent-hook-e2e-claude-');
    try {
      installFakeLinter(vaultDir);
      const notePath = path.join(vaultDir, 'Scratch.md');
      fs.writeFileSync(notePath, '# Scratch\n\nTrailing   \n', 'utf8');
      const r = spawnHook(['--harness', 'claude', '--event', 'post-edit'],
        { tool_input: { file_path: notePath }, cwd: vaultDir }, vaultDir);
      assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
      assert.match(fs.readFileSync(notePath, 'utf8'), /^---\ntitle: Scratch\n/);
    } finally { fs.rmSync(vaultDir, { recursive: true, force: true }); }
  });

  it('agy post-edit lints the note and prints exactly {}', () => {
    const vaultDir = tmpDir('agent-hook-e2e-agy-');
    try {
      installFakeLinter(vaultDir);
      const notePath = path.join(vaultDir, 'Scratch.md');
      fs.writeFileSync(notePath, '# Scratch\n\nTrailing   \n', 'utf8');
      const r = spawnHook(['--harness', 'agy', '--event', 'post-edit'], {
        toolCall: { name: 'write_file', args: { Path: notePath } },
        cwd: vaultDir, workspacePaths: [vaultDir], error: '',
      }, vaultDir);
      assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
      assert.equal(r.stdout.trim(), '{}');
      assert.match(fs.readFileSync(notePath, 'utf8'), /^---\ntitle: Scratch\n/);
    } finally { fs.rmSync(vaultDir, { recursive: true, force: true }); }
  });

  it('opencode post-edit lints the note via { filePaths, cwd }', () => {
    const vaultDir = tmpDir('agent-hook-e2e-opencode-');
    try {
      installFakeLinter(vaultDir);
      const notePath = path.join(vaultDir, 'Scratch.md');
      fs.writeFileSync(notePath, '# Scratch\n\nTrailing   \n', 'utf8');
      const r = spawnHook(['--harness', 'opencode', '--event', 'post-edit'],
        { filePaths: [notePath], cwd: vaultDir }, vaultDir);
      assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
      assert.match(fs.readFileSync(notePath, 'utf8'), /^---\ntitle: Scratch\n/);
    } finally { fs.rmSync(vaultDir, { recursive: true, force: true }); }
  });

  it('Claude Stop with cwd inside the vault lints changed notes (sweep)', () => {
    const vaultDir = tmpDir('agent-hook-e2e-stop-');
    try {
      installFakeLinter(vaultDir);
      const notePath = path.join(vaultDir, 'Swept.md');
      fs.writeFileSync(notePath, '# Swept\n\nTrailing   \n', 'utf8');
      const r = spawnHook(['--harness', 'claude', '--event', 'stop'],
        { cwd: vaultDir }, vaultDir);
      assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
      assert.match(fs.readFileSync(notePath, 'utf8'), /^---\ntitle: Swept\n/);
    } finally { fs.rmSync(vaultDir, { recursive: true, force: true }); }
  });

  it('a note that cannot be linted exits 2 for Claude but {} + 0 for agy', () => {
    const vaultDir = tmpDir('agent-hook-e2e-broken-');
    try {
      // No Linter plugin in this vault: lint.cjs cannot load it, exit 2.
      const notePath = path.join(vaultDir, 'Broken.md');
      fs.writeFileSync(notePath, '# Broken\n', 'utf8');
      const claudeRun = spawnHook(['--harness', 'claude', '--event', 'post-edit'],
        { tool_input: { file_path: notePath }, cwd: vaultDir }, vaultDir);
      assert.equal(claudeRun.status, 2, `${claudeRun.stdout}${claudeRun.stderr}`);
      assert.match(claudeRun.stderr, /obsidian-linter/);

      const agyRun = spawnHook(['--harness', 'agy', '--event', 'post-edit'], {
        toolCall: { name: 'write_file', args: { Path: notePath } },
        cwd: vaultDir, workspacePaths: [vaultDir], error: '',
      }, vaultDir);
      assert.equal(agyRun.status, 0, `${agyRun.stdout}${agyRun.stderr}`);
      assert.equal(agyRun.stdout.trim(), '{}');
      assert.match(agyRun.stderr, /obsidian-linter/);
    } finally { fs.rmSync(vaultDir, { recursive: true, force: true }); }
  });

  it('outside every vault it is a fast no-op (exit 0, note untouched)', () => {
    const outside = tmpDir('agent-hook-e2e-outside-');
    try {
      const notePath = path.join(outside, 'Note.md');
      const raw = '# Note\n\nTrailing   \n';
      fs.writeFileSync(notePath, raw, 'utf8');
      const r = spawnSync(process.execPath, [HOOK_CJS, '--harness', 'claude', '--event', 'post-edit'], {
        input: JSON.stringify({ tool_input: { file_path: notePath }, cwd: outside }),
        encoding: 'utf8',
        env: { ...process.env, OBSIDIAN_VAULT: '', OBSIDIAN_LINT_EXTRA_VAULTS: '' },
      });
      assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
      assert.equal(fs.readFileSync(notePath, 'utf8'), raw);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });
});
