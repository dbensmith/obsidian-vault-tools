'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const writers = require('./writers.cjs');
const harnessLib = require('../lib/harnesses.cjs');
const processLib = require('../lib/process.cjs');
const {
  FAKE_LINTER_DIR,
  FAKE_NODE,
  tmpDir,
  cleanupDir,
  fakeHomeOpts,
  readJson,
  writeJson,
} = require('../lib/test-helpers.cjs');

const SCRIPT = path.join(__dirname, 'agent-hook.cjs');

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
    const home = tmpDir('writers-home-');
    try {
      const opts = fakeHomeOpts(home);
      const r1 = writers.writeClaudeHooks(opts);
      assert.equal(r1.status, 'changed', JSON.stringify(r1.reasons));
      const file = harnessLib.harnessConfigFile('claude', opts);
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
    } finally { cleanupDir(home); }
  });

  it('preserves unrelated hooks/settings and removes old obsidian-lint.cjs hooks', () => {
    const home = tmpDir('writers-home-');
    try {
      const opts = fakeHomeOpts(home);
      const file = harnessLib.harnessConfigFile('claude', opts);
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
    } finally { cleanupDir(home); }
  });

  it('check mode reports drift (missing, stale node, old hooks) without writing', () => {
    const home = tmpDir('writers-home-');
    try {
      const opts = fakeHomeOpts(home);
      const file = harnessLib.harnessConfigFile('claude', opts);
      // Missing entirely.
      let r = writers.writeClaudeHooks({ ...opts, check: true });
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /missing/);
      assert.equal(fs.existsSync(file), false);

      writers.writeClaudeHooks(opts);
      const good = fs.readFileSync(file, 'utf8');
      assert.equal(writers.writeClaudeHooks({ ...opts, check: true }).status, 'ok');

      // Stale node path.
      const stale = JSON.parse(good);
      stale.hooks.PostToolUse[0].hooks[0].command = `"C:\\stale\\node.exe" "${SCRIPT}" --harness claude --event post-edit`;
      writeJson(file, stale);
      const tampered = fs.readFileSync(file, 'utf8');
      r = writers.writeClaudeHooks({ ...opts, check: true });
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /stale node path/);
      assert.equal(fs.readFileSync(file, 'utf8'), tampered);

      // Extra old hook.
      const withOld = JSON.parse(good);
      withOld.hooks.Stop.push({ hooks: [{ type: 'command', command: '"node" "C:\\old\\obsidian-lint.cjs" --hook', timeout: 60 }] });
      writeJson(file, withOld);
      r = writers.writeClaudeHooks({ ...opts, check: true });
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /extra old obsidian-lint\.cjs/);
    } finally { cleanupDir(home); }
  });

  it('check mode reports a hook path that does not exist', () => {
    const home = tmpDir('writers-home-');
    try {
      const opts = fakeHomeOpts(home);
      writers.writeClaudeHooks(opts);
      const r = writers.writeClaudeHooks({ ...opts, check: true, existsSync: (p) => p !== SCRIPT && !(process.platform === 'win32' && p === SCRIPT.replace(/\\/g, '/')) });
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /does not exist/);
    } finally { cleanupDir(home); }
  });
});

describe('Antigravity (agy) writer', () => {
  it('fresh file: owns obsidian-vault-tools group with flat Stop handlers', () => {
    const home = tmpDir('writers-home-');
    try {
      const opts = fakeHomeOpts(home);
      const r1 = writers.writeAgyHooks(opts);
      assert.equal(r1.status, 'changed', JSON.stringify(r1.reasons));
      const file = harnessLib.harnessConfigFile('agy', opts);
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
    } finally { cleanupDir(home); }
  });

  it('preserves other groups, removes old obsidian-lint hooks from them', () => {
    const home = tmpDir('writers-home-');
    try {
      const opts = fakeHomeOpts(home);
      const file = harnessLib.harnessConfigFile('agy', opts);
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
    } finally { cleanupDir(home); }
  });

  it('check mode reports drift (missing group, extra old hooks) without writing', () => {
    const home = tmpDir('writers-home-');
    try {
      const opts = fakeHomeOpts(home);
      const file = harnessLib.harnessConfigFile('agy', opts);
      let r = writers.writeAgyHooks({ ...opts, check: true });
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /missing/);
      assert.equal(fs.existsSync(file), false);

      writers.writeAgyHooks(opts);
      const good = fs.readFileSync(file, 'utf8');
      assert.equal(writers.writeAgyHooks({ ...opts, check: true }).status, 'ok');

      const withOld = JSON.parse(good);
      withOld.other = { PostToolUse: [{ matcher: 'x', hooks: [{ type: 'command', command: '"node" "obsidian-lint.cjs" --hook' }] }] };
      writeJson(file, withOld);
      const tampered = fs.readFileSync(file, 'utf8');
      r = writers.writeAgyHooks({ ...opts, check: true });
      assert.equal(r.status, 'drift', JSON.stringify(r.reasons));
      assert.match(r.reasons.join(';'), /extra old obsidian-lint\.cjs/);
      assert.equal(fs.readFileSync(file, 'utf8'), tampered);
    } finally { cleanupDir(home); }
  });
});

describe('OpenCode writer', () => {
  it('fresh file: generated plugin with header and baked paths; second run ok', () => {
    const home = tmpDir('writers-home-');
    try {
      const opts = fakeHomeOpts(home);
      const r1 = writers.writeOpenCodePlugin(opts);
      assert.equal(r1.status, 'changed', JSON.stringify(r1.reasons));
      const file = harnessLib.harnessConfigFile('opencode', opts);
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
    } finally { cleanupDir(home); }
  });

  it('check mode reports drift on a stale baked node path, without writing', () => {
    const home = tmpDir('writers-home-');
    try {
      const opts = fakeHomeOpts(home);
      const file = harnessLib.harnessConfigFile('opencode', opts);
      let r = writers.writeOpenCodePlugin({ ...opts, check: true });
      assert.equal(r.status, 'drift');
      assert.match(r.reasons.join(';'), /missing/);
      writers.writeOpenCodePlugin(opts);
      assert.equal(writers.writeOpenCodePlugin({ ...opts, check: true }).status, 'ok');
      const tampered = fs.readFileSync(file, 'utf8').replace(FAKE_NODE.replace(/\\/g, '\\\\'), 'C:\\\\stale\\\\node.exe');
      fs.writeFileSync(file, tampered, 'utf8');
      r = writers.writeOpenCodePlugin({ ...opts, check: true });
      assert.equal(r.status, 'drift', JSON.stringify(r.reasons));
      assert.match(r.reasons.join(';'), /stale node path/);
      assert.equal(fs.readFileSync(file, 'utf8'), tampered);
    } finally { cleanupDir(home); }
  });

  it('generated plugin passes node --check as an ES module', () => {
    const home = tmpDir('writers-home-');
    try {
      const opts = fakeHomeOpts(home);
      writers.writeOpenCodePlugin(opts);
      const content = fs.readFileSync(harnessLib.harnessConfigFile('opencode', opts), 'utf8');
      const mjs = path.join(home, 'plugin-copy.mjs');
      fs.writeFileSync(mjs, content, 'utf8');
      const r = spawnSync(process.execPath, ['--check', mjs], { encoding: 'utf8' });
      assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    } finally { cleanupDir(home); }
  });
});

describe('processLib.resolveNode (used by the writers)', () => {
  function fakeMiseTree(major) {
    const dataDir = tmpDir('writers-mise-');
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
      const got = processLib.resolveNode({
        env: { MISE_DATA_DIR: dataDir },
        miseWhereNode: path.join(dataDir, 'i', 'node-fakehash'),
        miseWhichNode: '/somewhere/else/node',
        nodeVersion: '26.15.0',
      });
      assert.equal(got, bin);
    } finally { cleanupDir(dataDir); }
  });

  it('infers the data dir from mise where (installs/node/<version>)', () => {
    const { dataDir, bin } = fakeMiseTree(26);
    try {
      const got = processLib.resolveNode({
        env: {},
        homedir: path.join(dataDir, 'fake-home'),
        platform: process.platform,
        miseWhereNode: path.join(dataDir, 'installs', 'node', '26.15.0'),
        nodeVersion: '26.15.0',
      });
      assert.equal(got, bin);
    } finally { cleanupDir(dataDir); }
  });

  it('falls back to mise which node, then to the running node', () => {
    const dataDir = tmpDir('writers-mise-');
    try {
      const empty = { env: { MISE_DATA_DIR: dataDir }, miseWhereNode: '', nodeVersion: '26.0.0' };
      assert.equal(
        processLib.resolveNode({ ...empty, miseWhichNode: '/mise/current/node' }),
        '/mise/current/node');
      assert.equal(
        processLib.resolveNode({ ...empty, miseWhichNode: '', execPath: '/running/node' }),
        '/running/node');
    } finally { cleanupDir(dataDir); }
  });
});

describe('installAgentHooks orchestration', () => {
  it('skips harnesses that are not present (no config dir, not on PATH)', () => {
    const home = tmpDir('writers-home-');
    try {
      const results = writers.installAgentHooks(fakeHomeOpts(home, {
        env: { PATH: '' },
        whichBinary: () => null,
        existsSync: (p) => fs.existsSync(p),
      }));
      assert.deepEqual(results.map((r) => [r.harness, r.status]), [
        ['claude', 'skip'], ['agy', 'skip'], ['opencode', 'skip'],
      ]);
      assert.equal(fs.existsSync(harnessLib.harnessConfigFile('claude', { homedir: home })), false);
    } finally { cleanupDir(home); }
  });

  it('--harness overrides presence and selects only the named harnesses', () => {
    const home = tmpDir('writers-home-');
    try {
      const results = writers.installAgentHooks(fakeHomeOpts(home, {
        env: { PATH: '' }, harnesses: 'claude',
      }));
      const byHarness = Object.fromEntries(results.map((r) => [r.harness, r.status]));
      assert.equal(byHarness.claude, 'changed');
      assert.equal(byHarness.agy, 'skip');
      assert.equal(byHarness.opencode, 'skip');
      assert.equal(fs.existsSync(harnessLib.harnessConfigFile('claude', { homedir: home })), true);
    } finally { cleanupDir(home); }
  });

  it('--harness bogus selects nothing instead of every detected harness', () => {
    const home = tmpDir('writers-home-');
    try {
      assert.deepEqual(harnessLib.parseHarnessList('bogus'), []);
      const results = writers.installAgentHooks(fakeHomeOpts(home, {
        env: { PATH: '' }, harnesses: 'bogus',
      }));
      assert.deepEqual(results.map((r) => [r.harness, r.status]), [
        ['claude', 'skip'], ['agy', 'skip'], ['opencode', 'skip'],
      ]);
      assert.equal(fs.existsSync(harnessLib.harnessConfigFile('claude', { homedir: home })), false);
    } finally { cleanupDir(home); }
  });

  it('installs for a harness whose config dir exists', () => {
    const home = tmpDir('writers-home-');
    try {
      fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
      const results = writers.installAgentHooks(fakeHomeOpts(home, {
        env: { PATH: '' }, whichBinary: () => null, existsSync: (p) => fs.existsSync(p),
      }));
      const byHarness = Object.fromEntries(results.map((r) => [r.harness, r.status]));
      assert.equal(byHarness.agy, 'changed');
      assert.equal(byHarness.claude, 'skip');
      assert.equal(byHarness.opencode, 'skip');
    } finally { cleanupDir(home); }
  });

  it('check mode runs the real installed commands against scratch notes', () => {
    const home = tmpDir('writers-home-');
    const fixture = FAKE_LINTER_DIR;
    try {
      const opts = {
        homedir: home,
        harnesses: ['claude', 'agy', 'opencode'],
        nodePath: process.execPath,
        scriptPath: SCRIPT,
        pluginSourceDir: fixture,
      };
      writers.installAgentHooks({ ...opts });
      const results = writers.installAgentHooks({ ...opts, check: true });
      assert.deepEqual(results.map((r) => r.status), ['ok', 'ok', 'ok'], JSON.stringify(results, null, 2));
      for (const r of results) assert.equal(r.scratch && r.scratch.ran, true, JSON.stringify(r));
    } finally { cleanupDir(home); }
  });

  it('OpenCode scratch verification passes when a commonjs package.json sits above the plugin folder', () => {
    const home = tmpDir('writers-home-');
    const fixture = FAKE_LINTER_DIR;
    try {
      const opts = {
        homedir: home,
        harnesses: ['opencode'],
        nodePath: process.execPath,
        scriptPath: SCRIPT,
        pluginSourceDir: fixture,
      };
      writers.installAgentHooks({ ...opts });
      const pluginFile = harnessLib.harnessConfigFile('opencode', { homedir: home });
      assert.equal(fs.existsSync(pluginFile), true);
      // The generated plugin is an ES module (.js with export syntax), but
      // the nearest package.json above the plugins folder declares
      // CommonJS, so Node would load the .js file as CommonJS and fail.
      // Scratch verification loads a .mjs copy instead (as OpenCode loads
      // the plugin as an ES module), so it must still pass for real.
      const packageJson = path.join(path.dirname(path.dirname(pluginFile)), 'package.json');
      fs.writeFileSync(packageJson, '{"type":"commonjs"}\n', 'utf8');
      const results = writers.installAgentHooks({ ...opts, check: true });
      const opencode = results.find((r) => r.harness === 'opencode');
      assert.equal(opencode.status, 'ok', JSON.stringify(results, null, 2));
      assert.equal(opencode.scratch && opencode.scratch.ran, true, JSON.stringify(opencode));
      assert.equal(opencode.scratch.ok, true, JSON.stringify(opencode.scratch.reasons));
    } finally { cleanupDir(home); }
  });

  it('check mode with a scratch runner verifies every installed hook once per event', () => {
    const home = tmpDir('writers-home-');
    const fixture = FAKE_LINTER_DIR;
    try {
      const opts = fakeHomeOpts(home, { harnesses: ['claude', 'agy', 'opencode'] });
      writers.installAgentHooks(opts);
      const calls = [];
      const lintNote = (notePath) => {
        const raw = fs.readFileSync(notePath, 'utf8');
        const title = raw.match(/^#\s+(.+)$/m)[1].trim();
        fs.writeFileSync(notePath, `---\ntitle: ${title}\n---\n${raw}`, 'utf8');
      };
      const results = writers.installAgentHooks(fakeHomeOpts(home, {
        harnesses: ['claude', 'agy', 'opencode'],
        check: true,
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
    } finally { cleanupDir(home); }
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
    const dir = tmpDir('writers-mise-');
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
    } finally { cleanupDir(dir); }
  });

  it('V2 setup(): ctx.tool.hook("execute.after") honours status/args.input; subscribe sweeps and dedupes; cleanup aborts', async () => {
    const dir = tmpDir('writers-mise-');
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
    } finally { cleanupDir(dir); }
  });

  function exitScript(dir, code, stderr) {
    const script = path.join(dir, `exit-${code}-${Math.random().toString(36).slice(2)}.cjs`);
    fs.writeFileSync(script, [
      "'use strict';",
      "process.stdin.resume();",
      "process.stdin.on('end', () => {",
      `  process.stderr.write(${JSON.stringify(stderr)});`,
      `  process.exitCode = ${code};`,
      "});",
      '',
    ].join('\n'), 'utf8');
    return script;
  }

  it('V1: exit 2 appends hook stderr to output.output; other exits add nothing', async () => {
    const dir = tmpDir('writers-mise-');
    try {
      const block = await loadPlugin(dir, process.execPath, exitScript(dir, 2, 'a.md: error [status] bad\n'));
      const hooks = await block.server({ directory: dir });
      const output = { output: 'Wrote file' };
      await hooks['tool.execute.after']({ tool: 'write', args: { path: 'a.md' }, cwd: dir }, output);
      assert.match(output.output, /^Wrote file\n\n\[obsidian-vault-tools\] .*\na\.md: error \[status\] bad$/);

      for (const code of [0, 1]) {
        const quiet = await loadPlugin(dir, process.execPath, exitScript(dir, code, 'infra noise\n'));
        const qHooks = await quiet.server({ directory: dir });
        const out = { output: 'Wrote file' };
        await qHooks['tool.execute.after']({ tool: 'write', args: { path: 'a.md' }, cwd: dir }, out);
        assert.equal(out.output, 'Wrote file', `exit ${code} must not surface`);
      }

      const missing = await loadPlugin(dir, path.join(dir, 'no-such-node'), path.join(dir, 'no-such.cjs'));
      const mHooks = await missing.server({ directory: dir });
      const out = { output: 'Wrote file' };
      await mHooks['tool.execute.after']({ tool: 'write', args: { path: 'a.md' }, cwd: dir }, out);
      assert.equal(out.output, 'Wrote file', 'a spawn failure must not surface');
    } finally { cleanupDir(dir); }
  });

  it('V2: exit 2 appends a text item to completed result content', async () => {
    const dir = tmpDir('writers-mise-');
    try {
      const plugin = await loadPlugin(dir, process.execPath, exitScript(dir, 2, 'a.md: error [status] bad\n'));
      let toolHandler = null;
      await plugin.setup({ directory: dir, tool: { hook: async (name, h) => { toolHandler = h; } } });
      const arrayEvent = { status: 'completed', tool: 'write', input: { path: 'a.md' }, result: { content: [{ type: 'text', text: 'Wrote file' }] } };
      await toolHandler(arrayEvent);
      assert.equal(arrayEvent.result.content.length, 2);
      assert.equal(arrayEvent.result.content[1].type, 'text');
      assert.match(arrayEvent.result.content[1].text, /\[obsidian-vault-tools\][\s\S]*\[status\] bad/);

      const stringEvent = { status: 'completed', tool: 'edit', input: { path: 'a.md' }, result: { content: 'Edited', metadata: { k: 1 } } };
      await toolHandler(stringEvent);
      assert.match(stringEvent.result.content, /^Edited\n\n\[obsidian-vault-tools\]/);
      assert.deepEqual(stringEvent.result.metadata, { k: 1 });
    } finally { cleanupDir(dir); }
  });

  it('prefers Bun.spawn when Bun is present (argv array, JSON on stdin)', async () => {
    const dir = tmpDir('writers-mise-');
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
      assert.equal(calls[0].opts.stderr, 'pipe');

      // Exit 2 with stderr on the Bun path is surfaced too.
      globalThis.Bun = {
        spawn: () => ({
          stdin: { write: () => {}, end: () => {} },
          stderr: new Response('x.md: error [status] bad\n').body,
          exited: Promise.resolve(2),
        }),
      };
      const output = { output: 'Wrote file' };
      await hooks['tool.execute.after']({ tool: 'write', args: { path: 'x.md' }, cwd: dir }, output);
      assert.match(output.output, /\[obsidian-vault-tools\][\s\S]*x\.md: error \[status\] bad/);
    } finally {
      if (previousBun === undefined) delete globalThis.Bun;
      else globalThis.Bun = previousBun;
      cleanupDir(dir);
    }
  });
});

describe('findGitBashExe', () => {
  const winSet = (...paths) => {
    const set = new Set(paths.map((p) => p.replace(/\//g, '\\').toLowerCase()));
    return (p) => set.has(String(p).replace(/\//g, '\\').toLowerCase());
  };
  const winOpts = (pathEnv, existsSync) => ({
    platform: 'win32',
    env: { PATH: pathEnv, SystemRoot: 'C:\\Windows', PATHEXT: '.EXE' },
    existsSync,
  });

  it('skips WSL bash on PATH and falls back to Git Bash', () => {
    const r = writers.findGitBashExe(winOpts(
      'C:\\Windows\\System32;C:\\Program Files\\Git\\bin',
      winSet('C:\\Windows\\System32\\bash.exe', 'C:\\Program Files\\Git\\bin\\bash.exe'),
    ));
    assert.equal(r, 'C:\\Program Files\\Git\\bin\\bash.exe');
  });

  it('accepts Git Bash from PATH', () => {
    const r = writers.findGitBashExe(winOpts(
      'C:\\Program Files\\Git\\bin',
      winSet('C:\\Program Files\\Git\\bin\\bash.exe'),
    ));
    assert.match(r, /Git\\bin\\bash\.exe$/i);
  });

  it('skips the WindowsApps bash alias too', () => {
    const r = writers.findGitBashExe(winOpts(
      'C:\\Users\\ben\\AppData\\Local\\Microsoft\\WindowsApps',
      winSet('C:\\Users\\ben\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe'),
    ));
    assert.equal(r, null);
  });

  it('returns null when only WSL bash exists', () => {
    const r = writers.findGitBashExe(winOpts(
      'C:\\Windows\\System32',
      winSet('C:\\Windows\\System32\\bash.exe'),
    ));
    assert.equal(r, null);
  });
});
