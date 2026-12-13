'use strict';
// Single-source guard (CORE-14): every `mise run <task>` literal in scripts,
// the bootstrap pair, the pre-commit hook and CI must name a task defined in
// mise.toml. Docs are excluded: they describe tasks rather than invoke them.
// Also pins every task's run target to an existing script, and the lib
// script-path constants to the tasks that invoke them.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { walkFiles } = require('./lib/fs.cjs');
const configLib = require('./lib/config.cjs');
const { REPO_ROOT, miseTasks, missingMiseTasks } = require('./test-guards.cjs');

const repoRoot = REPO_ROOT;
const tasks = miseTasks();
const defined = new Set(tasks.keys());

const scannedFiles = [
  ...walkFiles(path.join(repoRoot, 'scripts'), { ext: 'cjs' }),
  path.join(repoRoot, 'bootstrap.sh'),
  path.join(repoRoot, 'bootstrap.ps1'),
  path.join(repoRoot, '.githooks', 'pre-commit'),
  path.join(repoRoot, '.github', 'workflows', 'ci.yml'),
];

// Task name -> the one script its run line invokes (null when it has none).
const taskScripts = new Map();
for (const [name, run] of tasks) {
  const m = run && run.match(/^node \{\{ config_root \}\}\/(\S+\.cjs)/);
  taskScripts.set(name, m ? path.join(repoRoot, ...m[1].split('/')) : null);
}

describe('mise task names invoked in the repo', () => {
  it('are all defined in mise.toml', () => {
    assert.deepEqual(missingMiseTasks(scannedFiles), []);
  });

  it('parses the task table (sanity check on the guard itself)', () => {
    assert.ok(defined.has('check'));
    assert.ok(defined.has('setup'));
    assert.ok(defined.has('config:init'));
    assert.ok(defined.has('github:protect:check'));
    assert.ok(defined.has('index:generate'));
    assert.ok(defined.has('index:check'));
  });

  it('every task run target is an existing script', () => {
    const missing = [];
    for (const [name, script] of taskScripts) {
      if (script && !fs.existsSync(script)) missing.push(`${name} -> ${path.relative(repoRoot, script)}`);
    }
    assert.deepEqual(missing, []);
  });

  it('the four lib script-path constants match the tasks that invoke them', () => {
    const constants = {
      agentHook: configLib.AGENT_HOOK_SCRIPT,
      obsidianLint: configLib.OBSIDIAN_LINT_SCRIPT,
      linterHeadless: configLib.LINTER_HEADLESS_SCRIPT,
      lintThenSync: configLib.LINT_THEN_SYNC_SCRIPT,
    };
    for (const [key, file] of Object.entries(constants)) {
      assert.equal(fs.existsSync(file), true, `${key} script exists: ${file}`);
      for (const [name, script] of taskScripts) {
        if (script && path.basename(script) === path.basename(file)) {
          assert.equal(script, file, `task ${name} must invoke the lib constant ${key}`);
        }
      }
    }
    assert.equal(taskScripts.get('lint'), configLib.OBSIDIAN_LINT_SCRIPT);
    assert.equal(taskScripts.get('sync:headless'), configLib.LINT_THEN_SYNC_SCRIPT);
  });
});
