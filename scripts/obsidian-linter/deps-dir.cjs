'use strict';
// Per-machine install location for lint.cjs's npm deps (kept out of the synced vault).
const path = require('node:path');
const { homeDirOf } = require('../lib/config.cjs');

function nonEmpty(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

module.exports = process.env.OBSIDIAN_LINTER_DEPS || (process.platform === 'win32'
  ? path.join(nonEmpty(process.env.LOCALAPPDATA) || path.join(homeDirOf({}), 'AppData', 'Local'), 'obsidian-linter-headless')
  : path.join(nonEmpty(process.env.XDG_CACHE_HOME) || path.join(homeDirOf({}), '.cache'), 'obsidian-linter-headless'));
