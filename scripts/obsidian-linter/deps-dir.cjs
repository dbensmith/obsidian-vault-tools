'use strict';
// Per-machine install location for lint.cjs's npm deps (kept out of the synced vault).
const os = require('node:os');
const path = require('node:path');

module.exports = process.env.OBSIDIAN_LINTER_DEPS || (process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'obsidian-linter-headless')
  : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'obsidian-linter-headless'));
