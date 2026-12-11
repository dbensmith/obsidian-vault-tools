'use strict';
// Per-machine install location for lint.cjs's npm deps (kept out of the synced vault).
// Resolution (env override > repo-local `.cache` test install > per-machine
// cache) lives in install-deps.cjs, shared with setup and check.
const { resolveDepsDir } = require('./install-deps.cjs');

module.exports = resolveDepsDir();
