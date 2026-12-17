'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const agentHook = require('./agent-hook.cjs');
const { normalizePayload } = require('../lib/hook-payload.cjs');
const configLib = require('../lib/config.cjs');
const { tmpDir, cleanupDir, installFakeLinter } = require('../lib/test-helpers.cjs');

const HOOK_CJS = path.join(__dirname, 'agent-hook.cjs');

// Fast-path guard shared by the cases below: counts runner invocations and
// fails loudly if the linter is ever touched on the fast path.
function explodingRunner() {
  const runner = { calls: 0 };
  runner.runLint = () => { runner.calls++; throw new Error('linter must not load'); };
  return runner;
}

describe('agent-hook payload normalisation', () => {
  it('Claude PostToolUse: tool_input.file_path + cwd', () => {
    const out = normalizePayload({
      tool_input: { file_path: 'C:\\vault\\Note.md' },
      cwd: 'C:\\vault',
    }, 'claude', 'post-edit');
    assert.deepEqual(out, { filePaths: ['C:\\vault\\Note.md'], cwd: 'C:\\vault' });
  });

  it('Claude Stop: cwd only, no file paths', () => {
    const out = normalizePayload({
      tool_input: { file_path: 'C:\\vault\\Note.md' },
      cwd: 'C:\\vault',
    }, 'claude', 'stop');
    assert.deepEqual(out, { filePaths: [], cwd: 'C:\\vault' });
  });

  it('agy PostToolUse: toolCall.args.Path, empty cwd falls back to workspacePaths[0]', () => {
    const out = normalizePayload({
      toolCall: { name: 'write_file', args: { Path: 'C:\\vault\\Note.md' } },
      cwd: '',
      workspacePaths: ['C:\\vault'],
      error: '',
    }, 'agy', 'post-edit');
    assert.deepEqual(out, { filePaths: ['C:\\vault\\Note.md'], cwd: 'C:\\vault' });
  });

  it('agy accepts snake_case variants defensively', () => {
    const out = normalizePayload({
      tool_call: { name: 'edit_file', args: { path: 'C:\\vault\\Note.md' } },
      workspace_paths: ['C:\\vault'],
      continuation_active: false,
    }, 'agy', 'post-edit');
    assert.deepEqual(out, { filePaths: ['C:\\vault\\Note.md'], cwd: 'C:\\vault' });
  });

  it('agy ignores a failed tool call (non-empty error)', () => {
    const out = normalizePayload({
      toolCall: { name: 'write_file', args: { Path: 'C:\\vault\\Note.md' } },
      cwd: 'C:\\vault',
      error: 'disk full',
    }, 'agy', 'post-edit');
    assert.deepEqual(out.filePaths, []);
  });

  it('agy ignores non-write tools and Stop carries cwd/workspacePaths', () => {
    const post = normalizePayload({
      toolCall: { name: 'run_command', args: { Path: 'C:\\vault\\Note.md' } },
      cwd: 'C:\\vault',
    }, 'agy', 'post-edit');
    assert.deepEqual(post.filePaths, []);
    const stop = normalizePayload({
      cwd: '', workspacePaths: ['C:\\vault'], continuationActive: true,
    }, 'agy', 'stop');
    assert.deepEqual(stop, { filePaths: [], cwd: 'C:\\vault' });
  });

  it('opencode: plugin passes { filePaths, cwd } directly', () => {
    const out = normalizePayload(
      { filePaths: ['a.md', 'b.md'], cwd: 'C:\\vault' }, 'opencode', 'post-edit');
    assert.deepEqual(out, { filePaths: ['a.md', 'b.md'], cwd: 'C:\\vault' });
  });

  it('parseArgs supports --flag value and --flag=value', () => {
    assert.deepEqual(agentHook.parseArgs(['--harness', 'agy', '--event', 'stop']),
      { harness: 'agy', event: 'stop' });
    assert.deepEqual(agentHook.parseArgs(['--harness=opencode', '--event=post-edit']),
      { harness: 'opencode', event: 'post-edit' });
  });

  it('parseArgs throws on an unknown harness instead of guessing', () => {
    assert.throws(() => agentHook.parseArgs(['--harness', 'bogus']), /unknown harness: bogus/);
  });

  it('parseArgs is strict (cliLib.parseArgs) about unknown flags', () => {
    assert.throws(() => agentHook.parseArgs(['--harness', 'claude', '--bogus']), /unknown option: --bogus/);
    assert.deepEqual(agentHook.parseArgs([]), { harness: 'claude', event: 'post-edit' });
  });
});

describe('hook vault loading (lib/config loadHookVaultPaths)', () => {
  it('resolves vaults from tracked + local config, env extras, and OBSIDIAN_VAULT union', () => {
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
      const scratch = path.join(repo, 'scratch-vault');
      const paths = configLib.loadHookVaultPaths({
        repoRoot: repo,
        homedir: home,
        env: { OBSIDIAN_LINT_EXTRA_VAULTS: extra, OBSIDIAN_VAULT: scratch },
      });
      assert.deepEqual(paths, [path.join(home, 'Obsidian', 'Notes'), extra, scratch]);
    } finally {
      cleanupDir(repo);
      cleanupDir(home);
    }
  });
});

describe('agent-hook fast path', () => {
  const outsideRoot = path.join(os.tmpdir(), 'ovt-agent-hook-outside');
  const outsideVault = path.join(os.tmpdir(), 'ovt-agent-hook-vaults', 'Notes');
  const outsideNote = path.join(outsideRoot, 'Note.md');

  it('spawns no process at all (no linter, no mise) for out-of-scope payloads', async () => {
    // Installed hooks wrap this script in `mise exec`, but the hook itself
    // must add no spawn of its own on the fast path: patch child_process
    // before the lazy require inside defaultRunLint can destructure it.
    const childProcess = require('node:child_process');
    const original = childProcess.spawn;
    const calls = [];
    childProcess.spawn = (...args) => { calls.push(args); throw new Error('spawn on fast path'); };
    try {
      for (const payload of [
        { tool_input: { file_path: outsideNote }, cwd: outsideRoot },
        { tool_input: { file_path: path.join(outsideVault, 'image.png') }, cwd: outsideVault },
        { cwd: outsideRoot },
      ]) {
        const res = await agentHook.runHook({
          harness: 'claude', event: 'post-edit', payload,
        }, { vaultPaths: [outsideVault] });
        assert.equal(res.exitCode, 0);
      }
      assert.deepEqual(calls, []);
    } finally {
      childProcess.spawn = original;
    }
  });

  it('exits 0 without loading the linter when the note is outside every vault', async () => {
    const loader = explodingRunner();
    const vault = outsideVault;
    const res = await agentHook.runHook({
      harness: 'claude', event: 'post-edit',
      payload: { tool_input: { file_path: outsideNote }, cwd: outsideRoot },
    }, {
      vaultPaths: [vault],
      runLint: loader.runLint,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, '');
    assert.equal(loader.calls, 0);
  });

  it('exits 0 without loading the linter for a non-Markdown path inside a vault', async () => {
    const loader = explodingRunner();
    const vault = tmpDir('agent-hook-vault-');
    try {
      const res = await agentHook.runHook({
        harness: 'claude', event: 'post-edit',
        payload: { tool_input: { file_path: path.join(vault, 'image.png') }, cwd: vault },
      }, {
        vaultPaths: [vault],
        runLint: loader.runLint,
      });
      assert.equal(res.exitCode, 0);
      assert.equal(loader.calls, 0);
    } finally { cleanupDir(vault); }
  });

  it('exits 0 without loading the linter on Stop outside a vault; agy still prints {}', async () => {
    const loader = explodingRunner();
    const res = await agentHook.runHook({
      harness: 'agy', event: 'stop',
      payload: { cwd: outsideRoot, workspacePaths: [outsideRoot] },
    }, {
      vaultPaths: [outsideVault],
      runLint: loader.runLint,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, '{}\n');
    assert.equal(loader.calls, 0);
  });

  it('exits 0 with no file path on post-edit', async () => {
    const loader = explodingRunner();
    const res = await agentHook.runHook({
      harness: 'claude', event: 'post-edit', payload: { cwd: outsideVault },
    }, {
      vaultPaths: [outsideVault],
      runLint: loader.runLint,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(loader.calls, 0);
  });
});

describe('agent-hook output contracts (injected runner)', () => {
  // Platform-built absolute paths: runHook resolves payload paths with the
  // host path module, so hard-coded Windows paths would collapse into a
  // single relative segment on POSIX and group incorrectly.
  const vaultRoot = path.join(os.tmpdir(), 'ovt-agent-hook-groups');
  const vault = path.join(vaultRoot, 'vault');
  const otherVault = path.join(vaultRoot, 'other');
  const note = path.join(vault, 'Note.md');

  it('Claude post-edit: lint failure prints the reason to stderr and exits 2', async () => {
    const res = await agentHook.runHook({
      harness: 'claude', event: 'post-edit',
      payload: { tool_input: { file_path: note }, cwd: vault },
    }, {
      vaultPaths: [vault],
      runLint: async () => ({ status: 2, stdout: '', stderr: 'obsidian-linter: broken YAML\n' }),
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

  it('opencode keeps stderr only on exit 2', async () => {
    const failed = await agentHook.runHook({
      harness: 'opencode', event: 'post-edit', payload: { filePaths: [note], cwd: vault },
    }, {
      vaultPaths: [vault],
      runLint: async () => ({ status: 2, stdout: 'out', stderr: 'err' }),
    });
    assert.equal(failed.exitCode, 2);
    assert.equal(failed.stdout, '');
    assert.equal(failed.stderr, 'err\n');
    const stop = await agentHook.runHook({
      harness: 'opencode', event: 'stop', payload: { filePaths: [], cwd: vault },
    }, {
      vaultPaths: [vault],
      runLint: async () => ({ status: 2, stdout: '', stderr: 'err' }),
    });
    assert.equal(stop.exitCode, 0);
    assert.equal(stop.stderr, '');
    const crashed = await agentHook.runHook({
      harness: 'opencode', event: 'post-edit', payload: { filePaths: [note], cwd: vault },
    }, {
      vaultPaths: [vault],
      runLint: () => { throw new Error('runner exploded'); },
    });
    assert.equal(crashed.exitCode, 0);
    assert.equal(crashed.stderr, '');
  });

  it('never throws: an exploding runner exits 0 with the error on stderr', async () => {
    const res = await agentHook.runHook({
      harness: 'claude', event: 'post-edit',
      payload: { tool_input: { file_path: note }, cwd: vault },
    }, {
      vaultPaths: [vault],
      runLint: () => { throw new Error('runner exploded'); },
    });
    assert.equal(res.exitCode, 0);
    assert.match(res.stderr, /runner exploded/);
    assert.equal(res.code, undefined, 'exitCode is the only result code field');
  });

  it('groups files by vault and skips files outside every vault', async () => {
    const calls = [];
    const two = path.join(otherVault, 'Two.md');
    const three = path.join(vault, 'Three.md');
    const res = await agentHook.runHook({
      harness: 'opencode', event: 'post-edit',
      payload: { filePaths: [note, two, three], cwd: vault },
    }, {
      vaultPaths: [vault, otherVault],
      runLint: async (arg) => { calls.push(arg); return { status: 0, stdout: '', stderr: '' }; },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].filePaths, [note, three]);
    assert.deepEqual(calls[1].filePaths, [two]);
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
    } finally { cleanupDir(vaultDir); }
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
    } finally { cleanupDir(vaultDir); }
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
    } finally { cleanupDir(vaultDir); }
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
    } finally { cleanupDir(vaultDir); }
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
    } finally { cleanupDir(vaultDir); }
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
    } finally { cleanupDir(outside); }
  });
});

describe('agent-hook framework pass (post-edit)', () => {
  const okLint = async () => ({ status: 0, stdout: '', stderr: '' });
  const frameworkCfg = (enforce) => ({
    version: 1,
    enforce,
    statuses: ['unproven', 'proven'],
    folders: { reference: { statuses: ['unproven', 'proven'] } },
    rules: [{ when: { status: 'proven' }, requireFields: ['last_verified'] }],
  });
  const setup = (enforce) => {
    const vault = tmpDir('agent-hook-framework-');
    if (enforce) {
      fs.mkdirSync(path.join(vault, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(vault, 'scripts', 'framework.config.json'), JSON.stringify(frameworkCfg(enforce)));
    }
    const note = path.join(vault, 'reference', 'Note.md');
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, '---\ntitle: Note\nstatus: proven\n---\n# Note\n');
    return { vault, note };
  };
  const hook = (harness, vault, note, extra = {}) => agentHook.runHook({
    harness, event: 'post-edit',
    payload: {
      opencode: { filePaths: [note], cwd: vault },
      agy: { toolCall: { name: 'write_file', args: { Path: note } }, cwd: vault },
      claude: { tool_input: { file_path: note }, cwd: vault },
    }[harness],
  }, { vaultPaths: [vault], runLint: okLint, ...extra });

  it('a vault without a framework config adds nothing', async () => {
    const { vault, note } = setup(null);
    try {
      const res = await hook('claude', vault, note);
      assert.equal(res.exitCode, 0);
      assert.equal(res.stderr, '');
    } finally { cleanupDir(vault); }
  });

  it('report mode prints findings to stderr and never blocks', async () => {
    const { vault, note } = setup('report');
    try {
      const res = await hook('claude', vault, note);
      assert.equal(res.exitCode, 0);
      assert.match(res.stderr, /reference\/Note\.md: error \[required-field\] last_verified is required/);
    } finally { cleanupDir(vault); }
  });

  it('block mode exits 2 with findings for Claude and opencode; agy never blocks', async () => {
    const { vault, note } = setup('block');
    try {
      const claude = await hook('claude', vault, note);
      assert.equal(claude.exitCode, 2);
      assert.match(claude.stderr, /\[required-field\]/);
      const agy = await hook('agy', vault, note);
      assert.equal(agy.exitCode, 0);
      assert.equal(agy.stdout, '{}\n');
      assert.match(agy.stderr, /\[required-field\]/);
      const opencode = await hook('opencode', vault, note);
      assert.equal(opencode.exitCode, 2);
      assert.match(opencode.stderr, /\[required-field\] last_verified is required/);
    } finally { cleanupDir(vault); }
  });

  it('block mode passes a note that follows the rules', async () => {
    const { vault, note } = setup('block');
    try {
      fs.writeFileSync(note, '---\ntitle: Note\nstatus: proven\nlast_verified: 2026-01-01\n---\n# Note\n');
      const res = await hook('claude', vault, note);
      assert.equal(res.exitCode, 0);
      assert.equal(res.stderr, '');
    } finally { cleanupDir(vault); }
  });

  it('an invalid framework config is reported and never blocks', async () => {
    const { vault, note } = setup('block');
    try {
      fs.writeFileSync(path.join(vault, 'scripts', 'framework.config.json'), '{"version": 1, "enforce": "block", "statusez": []}');
      const res = await hook('claude', vault, note);
      assert.equal(res.exitCode, 0);
      assert.match(res.stderr, /^framework: .*unknown key "statusez"/m);
      const opencode = await hook('opencode', vault, note);
      assert.equal(opencode.exitCode, 0);
      assert.equal(opencode.stderr, '', 'infra errors stay silent for opencode');
    } finally { cleanupDir(vault); }
  });

  it('a throwing framework runner never blocks', async () => {
    const { vault, note } = setup('block');
    try {
      const res = await hook('claude', vault, note, { runFramework: () => { throw new Error('engine broke'); } });
      assert.equal(res.exitCode, 0);
      assert.match(res.stderr, /framework: engine broke/);
    } finally { cleanupDir(vault); }
  });

  it('is not run on Stop or on the fast path', async () => {
    let calls = 0;
    const runFramework = () => { calls++; throw new Error('framework must not run'); };
    const { vault, note } = setup('block');
    try {
      await agentHook.runHook({ harness: 'claude', event: 'stop', payload: { cwd: vault } },
        { vaultPaths: [vault], runLint: okLint, runFramework });
      await agentHook.runHook({ harness: 'claude', event: 'post-edit', payload: { tool_input: { file_path: path.join(vault, 'x.png') }, cwd: vault } },
        { vaultPaths: [vault], runLint: okLint, runFramework });
      await agentHook.runHook({ harness: 'claude', event: 'post-edit', payload: { tool_input: { file_path: note }, cwd: vault } },
        { vaultPaths: [path.join(vault, 'elsewhere')], runLint: okLint, runFramework });
      assert.equal(calls, 0);
    } finally { cleanupDir(vault); }
  });

  it('post-edit regenerates folder indexes by default', async () => {
    const { vault, note } = setup('block');
    try {
      fs.writeFileSync(note, '---\ntitle: Note\nstatus: proven\nlast_verified: 2026-01-01\ndescription: Hook test note.\n---\n# Note\n');
      const res = await hook('claude', vault, note);
      assert.equal(res.exitCode, 0);
      assert.equal(res.stderr, '');
      const indexText = fs.readFileSync(path.join(vault, 'reference', 'index.md'), 'utf8');
      assert.match(indexText, /^- \[Note\]\(Note\.md\) \(proven\) - Hook test note\.$/m);
      assert.match(indexText, /<!-- generated-index:start -->/);
    } finally { cleanupDir(vault); }
  });

  it('a throwing index runner never blocks', async () => {
    const { vault, note } = setup('report');
    try {
      const res = await hook('claude', vault, note, { runIndex: () => { throw new Error('index broke'); } });
      assert.equal(res.exitCode, 0);
      assert.match(res.stderr, /index: index broke/);
    } finally { cleanupDir(vault); }
  });

  it('index runner runs on stop but not on the fast path', async () => {
    let calls = 0;
    const runIndex = () => { calls += 1; return null; };
    const { vault, note } = setup('block');
    try {
      await agentHook.runHook({ harness: 'claude', event: 'stop', payload: { cwd: vault } },
        { vaultPaths: [vault], runLint: okLint, runIndex });
      assert.equal(calls, 1);
      await agentHook.runHook({ harness: 'claude', event: 'post-edit', payload: { tool_input: { file_path: path.join(vault, 'x.png') }, cwd: vault } },
        { vaultPaths: [vault], runLint: okLint, runIndex });
      await agentHook.runHook({ harness: 'claude', event: 'post-edit', payload: { tool_input: { file_path: note }, cwd: vault } },
        { vaultPaths: [path.join(vault, 'elsewhere')], runLint: okLint, runIndex });
      assert.equal(calls, 1);
    } finally { cleanupDir(vault); }
  });
});

describe('agent-hook delegated-timestamp stamp', () => {
  const okLint = async () => ({ status: 0, stdout: '', stderr: '' });

  // A delegated-mode vault (Linter yaml-timestamp dates off) plus a
  // throwaway per-machine state dir, so the real stamper's ledger
  // lands under the injected env, never the developer's state dir.
  function setupStampVault() {
    const vault = tmpDir('agent-hook-stamp-');
    const pluginDir = path.join(vault, '.obsidian', 'plugins', 'obsidian-linter');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'data.json'), JSON.stringify({
      ruleConfigs: {
        'yaml-timestamp': {
          enabled: true,
          'date-created': false,
          'date-modified': false,
          'date-created-key': 'created',
          'date-modified-key': 'updated',
          format: '"YYYY-MM-DDTHH:mm:ssZ"',
          'convert-to-utc': false,
        },
      },
    }), 'utf8');
    const note = path.join(vault, 'Note.md');
    fs.writeFileSync(note, '---\ntitle: Note\ncreated: "2001-09-09T01:46:40-06:00"\nupdated: "2001-09-09T01:46:40-06:00"\n---\nbody\n', 'utf8');
    const stateDir = tmpDir('agent-hook-stamp-state-');
    const env = { ...process.env, LOCALAPPDATA: stateDir, XDG_STATE_HOME: stateDir };
    return { vault, note, stateDir, env };
  }

  const cleanup = (s) => { cleanupDir(s.vault); cleanupDir(s.stateDir); };
  const postEdit = (s, extra = {}) => agentHook.runHook({
    harness: 'claude', event: 'post-edit',
    payload: { tool_input: { file_path: s.note }, cwd: s.vault },
  }, { vaultPaths: [s.vault], runLint: okLint, env: s.env, ...extra });
  const updatedOf = (note) => fs.readFileSync(note, 'utf8').match(/^updated:\s*(.*)$/m)[1];

  it('stamps after a successful post-edit lint and leaves an identical rewrite alone', async () => {
    const s = setupStampVault();
    try {
      const first = await postEdit(s);
      assert.equal(first.exitCode, 0);
      assert.notEqual(updatedOf(s.note), '"2001-09-09T01:46:40-06:00"');
      assert.match(updatedOf(s.note), /^"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}"$/);
      const ledgerPath = path.join(s.stateDir, 'obsidian-vault-tools', 'frontmatter-stamp-ledger.json');
      assert.equal(fs.existsSync(ledgerPath), true);
      const stampedValue = updatedOf(s.note);
      const second = await postEdit(s);
      assert.equal(second.exitCode, 0);
      assert.equal(updatedOf(s.note), stampedValue);
    } finally { cleanup(s); }
  });

  it('stamps only on a successful post-edit lint — never on Stop/sweep, lint failure, or spawn failure', async () => {
    const s = setupStampVault();
    const calls = [];
    const stampUpdatedFiles = (vaultDir, filePaths) => { calls.push({ vaultDir, filePaths }); };
    try {
      const lintFailed = await postEdit(s, {
        runLint: async () => ({ status: 2, stdout: '', stderr: 'broken YAML\n' }),
        stampUpdatedFiles,
      });
      assert.equal(lintFailed.exitCode, 2);
      const stop = await agentHook.runHook({
        harness: 'claude', event: 'stop', payload: { cwd: s.vault },
      }, { vaultPaths: [s.vault], runLint: okLint, stampUpdatedFiles });
      assert.equal(stop.exitCode, 0);
      const spawnFailed = await postEdit(s, {
        runLint: () => { throw new Error('spawn broke'); },
        stampUpdatedFiles,
      });
      assert.equal(spawnFailed.exitCode, 0);
      assert.deepEqual(calls, []);
      const ok = await postEdit(s, { stampUpdatedFiles });
      assert.equal(ok.exitCode, 0);
      assert.deepEqual(calls, [{ vaultDir: s.vault, filePaths: [s.note] }]);
    } finally { cleanup(s); }
  });

  it('a throwing stamper is reported on stderr, never blocks, and later passes still run', async () => {
    const s = setupStampVault();
    let frameworkCalls = 0;
    let indexCalls = 0;
    try {
      const res = await postEdit(s, {
        stampUpdatedFiles: () => { throw new Error('disk full'); },
        runFramework: () => { frameworkCalls++; return null; },
        runIndex: () => { indexCalls++; return null; },
      });
      assert.equal(res.exitCode, 0);
      assert.match(res.stderr, /stamp: disk full/);
      assert.equal(frameworkCalls, 1);
      assert.equal(indexCalls, 1);
    } finally { cleanup(s); }
  });
});
