'use strict';
// Shared guards for this repo's node:test suites (not a suite itself): the
// mise.toml task table and the machine role list. Test-only; no runtime file
// requires this module, and node --test discovery does not pick it up.
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.join(__dirname, '..');

// The two machine roles. bootstrap.test.cjs pins the bootstrap scripts and
// lib/config.resolveMachineRole to this one list.
const MACHINE_ROLES = Object.freeze(['desktop', 'headless']);

// Task name -> run line (null when the task has no run), for every
// [tasks.*] table in mise.toml.
function miseTasks(root = REPO_ROOT) {
  const text = fs.readFileSync(path.join(root, 'mise.toml'), 'utf8');
  const headers = [...text.matchAll(/^\[tasks\.(?:"([^"]+)"|([\w:.-]+))\]$/gm)];
  const out = new Map();
  headers.forEach((m, i) => {
    const name = m[1] || m[2];
    const start = m.index + m[0].length;
    const end = i + 1 < headers.length ? headers[i + 1].index : text.length;
    const run = text.slice(start, end).match(/^run = "([^"]*)"/m);
    out.set(name, run ? run[1] : null);
  });
  return out;
}

// Every `mise run <task>` name invoked in a text.
function miseRunNames(text) {
  return [...String(text).matchAll(/mise run ([a-z][\w:.-]*)/g)]
    .map((m) => m[1].replace(/\.+$/, ''));
}

// The guard shared by mise-tasks.test and setup-machine.test: task names
// invoked in `files` that mise.toml does not define ([] when all exist).
function missingMiseTasks(files, root = REPO_ROOT) {
  const defined = new Set(miseTasks(root).keys());
  const missing = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const name of miseRunNames(text)) {
      if (!defined.has(name)) missing.push(`${path.relative(root, file)}: mise run ${name}`);
    }
  }
  return missing;
}

module.exports = {
  REPO_ROOT,
  MACHINE_ROLES,
  miseTasks,
  miseRunNames,
  missingMiseTasks,
};
