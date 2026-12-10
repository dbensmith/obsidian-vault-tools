'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const writers = require('./writers.cjs');

const SCRIPT = path.join(__dirname, 'agent-hook.cjs');
const FAKE_NODE = process.platform === 'win32'
  ? 'C:\\Users\\user\\AppData\\Local\\mise\\installs\\node\\26\\node.exe'
  : '/home/user/.local/share/mise/installs/node/26/bin/node';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'writers-home-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function tmpDirForResolve() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'writers-mise-'));
}

function baseOpts(home, extra = {}) {
  return {
    homedir: home,
    nodePath: FAKE_NODE,
    scriptPath: SCRIPT,
    existsSync: () => true,
    ...extra,
  };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

const cmdFor = (harness, event) => writers.buildHookCommand(FAKE_NODE, SCRIPT, harness, event, {});

describe('buildHookCommand', () => {
  it('double-quotes absolute node and script paths', () => {
    const cmd = writers.buildHookCommand(FAKE_NODE, SCRIPT, 'claude', 'post-edit', {});
    const fix = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
    assert.equal(cmd, `"${fix(FAKE_NODE)}" "${fix(SCRIPT)}" --harness claude --event post-edit`);
  });
});

describe('Claude writer', () => {
  it('fresh file: creates PostToolUse (matcher, timeout 60) and Stop (no matcher)', () => {
    const home = tmpHome();
    try {
      const opts = baseOpts(home);
      const r1 = writers.writeClaudeHooks(opts);
      assert.equal(r1.status, 'changed', JSON.stringify(r1.reasons));
      const file = writers.claudeSettingsPath(opts);
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(text.endsWith('\n'));
      const settings = JSON.parse(text);
      const post = settings.hooks.PostToolUse;
      assert.equal(post.length, 1);
      assert.equal(post[0].matcher, 'Write|Edit|MultiEdit');
      assert.deepEqual(post[0].hooks, [{ type: 'command', command: cmdFor('claude', 'post-edit'), timeout: 60 }]);
      const stop = settings.hooks.Stop;
      assert.equal(stop.length, 1);
      assert.equal('matcher' in stop[0], false);
      assert.deepEqual(stop[0].hooks, [{ type: 'command', command: cmdFor('claude', 'stop'), timeout: 60 }]);

      const before = fs.readFileSync(file, 'utf8');
      const r2 = writers.writeClaudeHooks(opts);
      assert.equal(r2.status, 'ok');
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    } finally { cleanup(home); }
  });

  it('preserves unrelated hooks/settings and removes old obsidian-lint.cjs hooks', () => {
    const home = tmpHome();
    try {
      const opts = baseOpts(home);
      const file = writers.claudeSettingsPath(opts);
      const unrelated = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep-me', timeout: 10 }] };
      writeJson(file, {
        model: 'keep-this-too',
        hooks: {
          PostToolUse: [
            unrelated,
            { matcher: 'Write', hooks: [{ type: 'command', command: '"node" "C:\\old\\scripts\\obsidian-linter\\obsidian-lint.cjs" --hook', timeout: 30 }] },
          ],
          Stop: [{ hooks: [{ type: 'command', command: 'echo stop-keep' }] }],
          SessionStart: [{ hooks: [{ type: 'command', command: 'echo start' }] }],
        },
      });
      const r = writers.writeClaudeHooks(opts);
      assert.equal(r.status, 'changed', JSON.stringify(r.reasons));
      const settings = readJson(file);
      assert.equal(settings.model, 'keep-this-too');
      assert.deepEqual(settings.hooks.PostToolUse[0], unrelated);
      assert.deepEqual(settings.hooks.SessionStart, [{ hooks: [{ type: 'command', command: 'echo start' }] }]);
      assert.deepEqual(settings.hooks.Stop[0], { hooks: [{ type: 'command', command: 'echo stop-keep' }] });
      const all = JSON.stringify(settings).includes('obsidian-lint.cjs');
      assert.equal(all, false);
      assert.equal(settings.hooks.PostToolUse.some((g) => g.matcher === 'Write|Edit|MultiEdit'), true);
      assert.equal(writers.writeClaudeHooks(opts).status, 'ok');
    } finally { cleanup(home); }
  });

  it('check mode reports drift (missing, stale node, old hooks) without writing', () => {
    const home = tmpHome();
    try {
      const opts = baseOpts(home);
      const file = writers.claudeSettingsPath(opts);
      // Missing entirely.
      let r = writers.checkClaudeHooks(opts);
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /missing/);
      assert.equal(fs.existsSync(file), false);

      writers.writeClaudeHooks(opts);
      const good = fs.readFileSync(file, 'utf8');
      assert.equal(writers.checkClaudeHooks(opts).status, 'ok');

      // Stale node path.
      const stale = JSON.parse(good);
      stale.hooks.PostToolUse[0].hooks[0].command = `"C:\\stale\\node.exe" "${SCRIPT}" --harness claude --event post-edit`;
      writeJson(file, stale);
      const tampered = fs.readFileSync(file, 'utf8');
      r = writers.checkClaudeHooks(opts);
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /stale node path/);
      assert.equal(fs.readFileSync(file, 'utf8'), tampered);

      // Extra old hook.
      const withOld = JSON.parse(good);
      withOld.hooks.Stop.push({ hooks: [{ type: 'command', command: '"node" "C:\\old\\obsidian-lint.cjs" --hook', timeout: 60 }] });
      writeJson(file, withOld);
      r = writers.checkClaudeHooks(opts);
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /extra old obsidian-lint\.cjs/);
    } finally { cleanup(home); }
  });

  it('check mode reports a hook path that does not exist', () => {
    const home = tmpHome();
    try {
      const opts = baseOpts(home);
      writers.writeClaudeHooks(opts);
      const r = writers.writeClaudeHooks({ ...opts, checkOnly: true, existsSync: (p) => p !== SCRIPT && !(process.platform === 'win32' && p === SCRIPT.replace(/\\/g, '/')) });
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /does not exist/);
    } finally { cleanup(home); }
  });
});

describe('Antigravity (agy) writer', () => {
  it('fresh file: owns obsidian-vault-tools group with flat Stop handlers', () => {
    const home = tmpHome();
    try {
      const opts = baseOpts(home);
      const r1 = writers.writeAgyHooks(opts);
      assert.equal(r1.status, 'changed', JSON.stringify(r1.reasons));
      const file = writers.agyHooksPath(opts);
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(text.endsWith('\n'));
      const hooks = JSON.parse(text);
      const group = hooks['obsidian-vault-tools'];
      assert.equal(group.enabled, true);
      assert.equal(group.PostToolUse[0].matcher, 'write_file|edit_file');
      assert.deepEqual(group.PostToolUse[0].hooks, [{ type: 'command', command: cmdFor('agy', 'post-edit'), timeout: 60 }]);
      // Stop is FLAT: the entry itself is the hook (no matcher/hooks wrapper).
      assert.deepEqual(group.Stop, [{ type: 'command', command: cmdFor('agy', 'stop'), timeout: 60 }]);
      assert.equal(writers.writeAgyHooks(opts).status, 'ok');
    } finally { cleanup(home); }
  });

  it('preserves other groups, removes old obsidian-lint hooks from them', () => {
    const home = tmpHome();
    try {
      const opts = baseOpts(home);
      const file = writers.agyHooksPath(opts);
      writeJson(file, {
        'my-group': {
          enabled: true,
          PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'echo keep' }] }],
        },
        'legacy-group': {
          enabled: true,
          PostToolUse: [{ matcher: 'write_file', hooks: [{ type: 'command', command: '"node" "C:\\old\\obsidian-lint.cjs" --hook' }] }],
        },
      });
      const r = writers.writeAgyHooks(opts);
      assert.equal(r.status, 'changed', JSON.stringify(r.reasons));
      const hooks = readJson(file);
      assert.deepEqual(hooks['my-group'], {
        enabled: true,
        PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'echo keep' }] }],
      });
      assert.equal(JSON.stringify(hooks).includes('obsidian-lint.cjs'), false);
      assert.equal(hooks['legacy-group'], undefined);
      assert.equal(hooks['obsidian-vault-tools'].enabled, true);
      assert.equal(writers.writeAgyHooks(opts).status, 'ok');
    } finally { cleanup(home); }
  });

  it('check mode reports drift (missing group, extra old hooks) without writing', () => {
    const home = tmpHome();
    try {
      const opts = baseOpts(home);
      const file = writers.agyHooksPath(opts);
      let r = writers.checkAgyHooks(opts);
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /missing/);
      assert.equal(fs.existsSync(file), false);

      writers.writeAgyHooks(opts);
      const good = fs.readFileSync(file, 'utf8');
      assert.equal(writers.checkAgyHooks(opts).status, 'ok');

      const withOld = JSON.parse(good);
      withOld.other = { PostToolUse: [{ matcher: 'x', hooks: [{ type: 'command', command: '"node" "obsidian-lint.cjs" --hook' }] }] };
      writeJson(file, withOld);
      const tampered = fs.readFileSync(file, 'utf8');
      r = writers.checkAgyHooks(opts);
      assert.equal(r.status, 'drift', JSON.stringify(r.reasons));
      assert.match(r.reasons.join(';'), /extra old obsidian-lint\.cjs/);
      assert.equal(fs.readFileSync(file, 'utf8'), tampered);
    } finally { cleanup(home); }
  });
});

describe('OpenCode writer', () => {
  it('fresh file: generated plugin with header and baked paths; second run ok', () => {
    const home = tmpHome();
    try {
      const opts = baseOpts(home);
      const r1 = writers.writeOpenCodePlugin(opts);
      assert.equal(r1.status, 'changed', JSON.stringify(r1.reasons));
      const file = writers.opencodePluginPath(opts);
      const content = fs.readFileSync(file, 'utf8');
      assert.match(content, /Generated by obsidian-vault-tools/);
      assert.match(content, /export default \{/);
      assert.match(content, /id: "obsidian-vault-tools"/);
      assert.match(content, /tool\.execute\.after/);
      assert.match(content, /ctx\.tool\.hook\("execute\.after"/);
      assert.match(content, /session\.idle/);
      assert.match(content, /session\.execution\.succeeded/);
      assert.match(content, /Bun\.spawn/);
      assert.match(content, /node:child_process/);
      assert.deepEqual(writers.parseBakedPaths(content), { nodePath: FAKE_NODE, scriptPath: SCRIPT });
      assert.equal(writers.writeOpenCodePlugin(opts).status, 'ok');
      assert.equal(fs.readFileSync(file, 'utf8'), content);
    } finally { cleanup(home); }
  });

  it('check mode reports drift on a stale baked node path, without writing', () => {
    const home = tmpHome();
    try {
      const opts = baseOpts(home);
      const file = writers.opencodePluginPath(opts);
      let r = writers.checkOpenCodePlugin(opts);
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /missing/);
      writers.writeOpenCodePlugin(opts);
      assert.equal(writers.checkOpenCodePlugin(opts).status, 'ok');
      const tampered = fs.readFileSync(file, 'utf8').replace(FAKE_NODE.replace(/\\/g, '\\\\'), 'C:\\\\stale\\\\node.exe');
      fs.writeFileSync(file, tampered, 'utf8');
      r = writers.checkOpenCodePlugin(opts);
      assert.equal(r.status, 'drift', JSON.stringify(r.reasons));
      assert.match(r.reasons.join(';'), /stale node path/);
      assert.equal(fs.readFileSync(file, 'utf8'), tampered);
    } finally { cleanup(home); }
  });

  it('generated plugin passes node --check as an ES module', () => {
    const home = tmpHome();
    try {
      const opts = baseOpts(home);
      writers.writeOpenCodePlugin(opts);
      const content = fs.readFileSync(writers.opencodePluginPath(opts), 'utf8');
      const mjs = path.join(home, 'plugin-copy.mjs');
      fs.writeFileSync(mjs, content, 'utf8');
      const r = spawnSync(process.execPath, ['--check', mjs], { encoding: 'utf8' });
      assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    } finally { cleanup(home); }
  });
});

describe('resolveNodePath', () => {
  function fakeMiseTree(major) {
    const dataDir = tmpDirForResolve();
    const stableDir = path.join(dataDir, 'installs', 'node', String(major));
    const bin = process.platform === 'win32'
      ? path.join(stableDir, 'node.exe')
      : path.join(stableDir, 'bin', 'node');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '', 'utf8');
    return { dataDir, bin };
  }

  it('prefers the stable major-version install path under MISE_DATA_DIR', () => {
    const { dataDir, bin } = fakeMiseTree(26);
    try {
      const got = writers.resolveNodePath({
        env: { MISE_DATA_DIR: dataDir },
        miseWhereNode: path.join(dataDir, 'i', 'node-fakehash'),
        miseWhichNode: '/somewhere/else/node',
        nodeVersion: '26.15.0',
      });
      assert.equal(got, bin);
    } finally { cleanup(dataDir); }
  });

  it('infers the data dir from mise where (installs/node/<version>)', () => {
    const { dataDir, bin } = fakeMiseTree(26);
    try {
      const got = writers.resolveStableNodePath({
        env: {},
        homedir: path.join(dataDir, 'fake-home'),
        platform: process.platform,
        miseWhereNode: path.join(dataDir, 'installs', 'node', '26.15.0'),
        nodeVersion: '26.15.0',
      });
      assert.equal(got, bin);
    } finally { cleanup(dataDir); }
  });

  it('falls back to mise which node, then to the running node', () => {
    const dataDir = tmpDirForResolve();
    try {
      const empty = { env: { MISE_DATA_DIR: dataDir }, miseWhereNode: '', nodeVersion: '26.0.0' };
      assert.equal(
        writers.resolveNodePath({ ...empty, miseWhichNode: '/mise/current/node' }),
        '/mise/current/node');
      assert.equal(
        writers.resolveNodePath({ ...empty, miseWhichNode: '', execPath: '/running/node' }),
        '/running/node');
    } finally { cleanup(dataDir); }
  });
});

describe('installAgentHooks orchestration', () => {
  it('skips harnesses that are not present (no config dir, not on PATH)', () => {
    const home = tmpHome();
    try {
      const results = writers.installAgentHooks(baseOpts(home, {
        env: { PATH: '' },
        whichBinary: () => null,
        existsSync: (p) => fs.existsSync(p),
      }));
      assert.deepEqual(results.map((r) => [r.harness, r.status]), [
        ['claude', 'skipped'], ['agy', 'skipped'], ['opencode', 'skipped'],
      ]);
      assert.equal(fs.existsSync(writers.claudeSettingsPath({ homedir: home })), false);
    } finally { cleanup(home); }
  });

  it('--harness overrides presence and selects only the named harnesses', () => {
    const home = tmpHome();
    try {
      const results = writers.installAgentHooks(baseOpts(home, {
        env: { PATH: '' }, harnesses: 'claude',
      }));
      const byHarness = Object.fromEntries(results.map((r) => [r.harness, r.status]));
      assert.equal(byHarness.claude, 'changed');
      assert.equal(byHarness.agy, 'skipped');
      assert.equal(byHarness.opencode, 'skipped');
      assert.equal(fs.existsSync(writers.claudeSettingsPath({ homedir: home })), true);
    } finally { cleanup(home); }
  });

  it('installs for a harness whose config dir exists', () => {
    const home = tmpHome();
    try {
      fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
      const results = writers.installAgentHooks(baseOpts(home, {
        env: { PATH: '' }, whichBinary: () => null, existsSync: (p) => fs.existsSync(p),
      }));
      const byHarness = Object.fromEntries(results.map((r) => [r.harness, r.status]));
      assert.equal(byHarness.agy, 'changed');
      assert.equal(byHarness.claude, 'skipped');
      assert.equal(byHarness.opencode, 'skipped');
    } finally { cleanup(home); }
  });

  it('check mode runs the real installed commands against scratch notes', () => {
    const home = tmpHome();
    const fixture = path.join(__dirname, '..', 'obsidian-linter', 'fixtures', 'fake-linter');
    try {
      const opts = {
        homedir: home,
        harnesses: ['claude', 'agy', 'opencode'],
        nodePath: process.execPath,
        scriptPath: SCRIPT,
        pluginSourceDir: fixture,
      };
      writers.installAgentHooks({ ...opts });
      const results = writers.installAgentHooks({ ...opts, checkOnly: true });
      assert.deepEqual(results.map((r) => r.status), ['ok', 'ok', 'ok'], JSON.stringify(results, null, 2));
      for (const r of results) assert.equal(r.scratch && r.scratch.ran, true, JSON.stringify(r));
    } finally { cleanup(home); }
  });

  it('check mode with a scratch runner verifies every installed hook once per event', () => {
    const home = tmpHome();
    const fixture = path.join(__dirname, '..', 'obsidian-linter', 'fixtures', 'fake-linter');
    try {
      const opts = baseOpts(home, { harnesses: ['claude', 'agy', 'opencode'] });
      writers.installAgentHooks(opts);
      const calls = [];
      const lintNote = (notePath) => {
        const raw = fs.readFileSync(notePath, 'utf8');
        const title = raw.match(/^#\s+(.+)$/m)[1].trim();
        fs.writeFileSync(notePath, `---\ntitle: ${title}\n---\n${raw}`, 'utf8');
      };
      const results = writers.installAgentHooks(baseOpts(home, {
        harnesses: ['claude', 'agy', 'opencode'],
        checkOnly: true,
        pluginSourceDir: fixture,
        runHookCommand: (arg) => {
          calls.push([arg.harness, arg.event]);
          lintNote(arg.notePath);
          return { status: 0, stdout: '', stderr: '' };
        },
      }));
      assert.deepEqual(results.map((r) => r.status), ['ok', 'ok', 'ok'], JSON.stringify(results.map((r) => r.reasons)));
      assert.deepEqual(calls.sort(), [
        ['agy', 'post-edit'], ['agy', 'stop'],
        ['claude', 'post-edit'], ['claude', 'stop'],
        ['opencode', 'post-edit'], ['opencode', 'stop'],
      ]);
    } finally { cleanup(home); }
  });
});

describe('generated OpenCode plugin behaviour', () => {
  function stubScript(dir) {
    const log = path.join(dir, 'spawn-log.jsonl');
    const script = path.join(dir, 'stub-hook.cjs');
    fs.writeFileSync(script, [
      "'use strict';",
      "const fs = require('node:fs');",
      "let data = '';",
      "process.stdin.on('data', (c) => { data += c; });",
      "process.stdin.on('end', () => {",
      `  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), stdin: data }) + '\\n');`,
      "});",
      '',
    ].join('\n'), 'utf8');
    return { script, log };
  }

  function readLog(log) {
    if (!fs.existsSync(log)) return [];
    return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }

  async function waitForLog(log, count, timeoutMs = 3000) {
    const start = Date.now();
    for (;;) {
      const rows = readLog(log);
      if (rows.length >= count) return rows;
      if (Date.now() - start > timeoutMs) return rows;
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  async function loadPlugin(dir, nodePath, scriptPath) {
    const content = writers.buildOpenCodePlugin({ nodePath, scriptPath });
    const file = path.join(dir, `plugin-${Math.random().toString(36).slice(2)}.mjs`);
    fs.writeFileSync(file, content, 'utf8');
    const mod = await import(pathToFileURL(file).href);
    return mod.default;
  }

  it('V1 server(): tool.execute.after lints write/edit/patch paths, event dedupes turn-end per session', async () => {
    const dir = tmpDirForResolve();
    const { script, log } = stubScript(dir);
    try {
      const plugin = await loadPlugin(dir, process.execPath, script);
      assert.equal(plugin.id, 'obsidian-vault-tools');
      const hooks = await plugin.server({ directory: dir });
      assert.equal(typeof hooks['tool.execute.after'], 'function');
      assert.equal(typeof hooks.event, 'function');

      await hooks['tool.execute.after']({ tool: 'write', args: { path: 'a.md' }, cwd: dir, sessionID: 's1' }, {});
      let rows = await waitForLog(log, 1);
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].argv, ['--harness', 'opencode', '--event', 'post-edit']);
      assert.deepEqual(JSON.parse(rows[0].stdin), { filePaths: ['a.md'], cwd: dir });

      await hooks['tool.execute.after']({
        tool: 'apply_patch', args: { patchText: '*** Update File: b.md\n*** Move to: c.md\n' }, cwd: dir, sessionID: 's1',
      }, {});
      rows = await waitForLog(log, 2);
      assert.deepEqual(JSON.parse(rows[1].stdin).filePaths, ['b.md', 'c.md']);

      // A non-file tool is ignored.
      await hooks['tool.execute.after']({ tool: 'bash', args: { command: 'ls' }, cwd: dir }, {});
      // Turn end: idle + succeeded for the same session dedupe to one sweep.
      await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 's1' } } });
      await hooks.event({ event: { type: 'session.execution.succeeded', properties: { sessionID: 's1' } } });
      rows = await waitForLog(log, 3);
      assert.equal(rows.length, 3, JSON.stringify(rows));
      assert.deepEqual(rows[2].argv, ['--harness', 'opencode', '--event', 'stop']);
      assert.deepEqual(JSON.parse(rows[2].stdin), { filePaths: [], cwd: dir });

      // A fresh edit in that session re-arms the sweep for the next turn end.
      await hooks['tool.execute.after']({ tool: 'edit', args: { filePath: 'd.md' }, cwd: dir, sessionID: 's1' }, {});
      await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 's1' } } });
      rows = await waitForLog(log, 5);
      assert.equal(rows.length, 5, JSON.stringify(rows));
      assert.deepEqual(rows[4].argv, ['--harness', 'opencode', '--event', 'stop']);
    } finally { cleanup(dir); }
  });

  it('V2 setup(): ctx.tool.hook("execute.after") honours status/args.input; subscribe sweeps and dedupes; cleanup aborts', async () => {
    const dir = tmpDirForResolve();
    const { script, log } = stubScript(dir);
    try {
      const plugin = await loadPlugin(dir, process.execPath, script);
      let toolHandler = null;
      let seenSignal = null;
      const ctx = {
        directory: dir,
        tool: {
          hook: async (name, handler) => {
            assert.equal(name, 'execute.after');
            toolHandler = handler;
          },
        },
        event: {
          subscribe: async function* (opts) {
            seenSignal = opts && opts.signal;
            yield { type: 'session.idle', properties: { sessionID: 'v2s' } };
            yield { type: 'session.execution.succeeded', properties: { sessionID: 'v2s' } };
          },
        },
      };
      const cleanupFn = await plugin.setup(ctx);
      assert.equal(typeof cleanupFn, 'function');
      assert.equal(typeof toolHandler, 'function');

      await toolHandler({ status: 'error', tool: 'write', input: { path: 'bad.md' } });
      await toolHandler({ status: 'completed', tool: 'edit', input: { file_path: 'ok.md' }, sessionID: 'v2s' });
      const rows = await waitForLog(log, 2);
      assert.equal(rows.length, 2, JSON.stringify(rows));
      const post = rows.find((r) => r.argv.includes('post-edit'));
      assert.deepEqual(JSON.parse(post.stdin), { filePaths: ['ok.md'], cwd: dir });
      const stop = rows.find((r) => r.argv.includes('stop'));
      assert.deepEqual(JSON.parse(stop.stdin), { filePaths: [], cwd: dir });

      cleanupFn();
      assert.equal(seenSignal.aborted, true);
    } finally { cleanup(dir); }
  });

  it('prefers Bun.spawn when Bun is present (argv array, JSON on stdin)', async () => {
    const dir = tmpDirForResolve();
    const { script } = stubScript(dir);
    const calls = [];
    const previousBun = globalThis.Bun;
    try {
      const plugin = await loadPlugin(dir, process.execPath, script);
      const hooks = await plugin.server({ directory: dir });
      globalThis.Bun = {
        spawn: (argv, opts) => {
          const rec = { argv, opts, data: '' };
          calls.push(rec);
          return {
            stdin: {
              write: (s) => { rec.data += s; },
              end: () => {},
            },
            exited: Promise.resolve(0),
          };
        },
      };
      await hooks['tool.execute.after']({ tool: 'write', args: { path: 'x.md' }, cwd: dir }, {});
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].argv, [process.execPath, script, '--harness', 'opencode', '--event', 'post-edit']);
      assert.equal(calls[0].opts.stdin, 'pipe');
      assert.equal(calls[0].opts.windowsHide, true);
      assert.deepEqual(JSON.parse(calls[0].data), { filePaths: ['x.md'], cwd: dir });
    } finally {
      if (previousBun === undefined) delete globalThis.Bun;
      else globalThis.Bun = previousBun;
      cleanup(dir);
    }
  });
});
