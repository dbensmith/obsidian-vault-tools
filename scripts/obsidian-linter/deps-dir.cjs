'use strict';
// Per-machine install location for lint.cjs's npm deps (kept out of the synced vault).
const path = require('node:path');
const { machineBaseDir, trimmedEnvValue } = require('../lib/config.cjs');

module.exports = trimmedEnvValue(process.env, 'OBSIDIAN_LINTER_DEPS')
  || path.join(machineBaseDir('cache'), 'obsidian-linter-headless');
