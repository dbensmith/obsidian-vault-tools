'use strict';
// Secret resolution from config/secrets.env.tpl (gitignored, personal).
//
// The template holds 1Password secret references in dotenv syntax, with the
// human-readable vault/item names in comments above each line (for example
// `op://<vault-id>/<item-id>/password`).
//
// Every `op` process can trigger its own 1Password desktop-app approval
// prompt, so this module never resolves secrets one at a time with separate
// processes. Callers ask for a batch with resolveBatch(names): values already
// present in the environment (or plain values in the template) are used
// directly and excluded; the remaining references are written to a temporary
// env file (references only, mode 0600, deleted in `finally`) and resolved
// with exactly ONE process:
//
//   op run --no-masking --env-file <tmp> -- node <helper> <names...>
//
// The helper (scripts/lib/secrets-batch-helper.cjs) prints one JSON object of
// the requested names; the parent parses it in memory and never logs it.
// getSecret(name) is kept only as a single-name convenience and is defined in
// terms of resolveBatch([name]) so it can never spawn a per-secret process.
// The MFA code is only valid for about 30 seconds, so callers resolve it as
// part of the batch immediately before use and never cache resolved values.
//
// Everything is injectable for tests: pass `env`, `templatePath`, `template`,
// `templateText`, `runBatch` (a fake (tmpFile, names, ctx) => {status, out}
// standing in for the whole `op run`), or `opRun`/`run` (a spawnSync-shaped
// runner for the real `op` process) to createSecrets(). Tests must never call
// the real `op`.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const processLib = require('./process.cjs');
const { SECRETS_TEMPLATE_FILE } = require('./config.cjs');

const TEMPLATE_FILE = SECRETS_TEMPLATE_FILE;
const DEFAULT_TEMPLATE_FILE = TEMPLATE_FILE;
const BATCH_HELPER = path.join(__dirname, 'secrets-batch-helper.cjs');
const OP_PREFIX = 'op://';
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Superset auth/locked hint (CORE-2): the config-init/config-check variant.
// `sign ?in` alone misses "not signed in", so it must not be the pattern.
const OP_AUTH_RE = /not signed in|sign ?in|locked|session|unauthori[sz]ed|authenticat/i;
const ACCOUNT_SECRET_NAMES = ['OBSIDIAN_EMAIL', 'OBSIDIAN_PASSWORD', 'OBSIDIAN_MFA'];
const E2EE_SECRET_PREFIX = 'OBSIDIAN_E2EE_';

function isOpRef(value) {
  return typeof value === 'string' && value.startsWith(OP_PREFIX);
}

// Normalise runner results via the one shared normaliser (lib/process.cjs),
// untrimmed to preserve this module's historical `out` semantics.
function normalizeRunResult(r) {
  return processLib.normalizeRunResult(r, { trim: false });
}

// Default low-level runner for the single `op run` process. Injectable via
// createSecrets({ opRun }) or createSecrets({ run }) (spawnSync-shaped), or
// opts.spawnSync here.
function defaultOpRun(cmd, args, opts = {}) {
  if (typeof opts.run === 'function') {
    return normalizeRunResult(opts.run(cmd, args, {
      encoding: 'utf8',
      timeout: opts.timeout || 120000,
      windowsHide: true,
    }));
  }
  return processLib.runSync(cmd, args, {
    timeout: opts.timeout || 120000,
    spawnSync: opts.spawnSync || spawnSync,
    trim: false,
  });
}

// Run one `op` command through the shared layer (CORE-2). opts.opRun, when
// given, is the injected spawnSync-shaped runner; otherwise lib/process
// runSync spawns (opts.spawnSync injectable for tests).
function runOpCommand(args, opts = {}) {
  if (typeof opts.opRun === 'function') {
    return processLib.normalizeRunResult(
      opts.opRun('op', args, { timeout: opts.timeout || 120000 }),
    );
  }
  return processLib.runSync('op', args, {
    cwd: opts.cwd,
    env: opts.env,
    input: opts.input,
    timeout: opts.timeout,
    encoding: opts.encoding,
    spawnSync: opts.spawnSync,
    trim: opts.trim,
  });
}

function isOpAuthError(text) {
  return OP_AUTH_RE.test(String(text === null || text === undefined ? '' : text));
}

// Parse the dotenv subset used by secrets.env.tpl: KEY=VALUE lines, blank and
// `#` comment lines ignored, matching surrounding quotes stripped.
function parseSecretsTemplate(text) {
  const out = {};
  for (const rawLine of String(text == null ? '' : text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const body = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
    const eq = body.indexOf('=');
    if (eq === -1) continue;
    const key = body.slice(0, eq).trim();
    if (!key) continue;
    let value = body.slice(eq + 1).trim();
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }
    out[key] = value;
  }
  return out;
}
const parseEnvTemplate = parseSecretsTemplate;

// Environment variable name holding a vault folder's E2EE password:
// folder upper-cased, every non-alphanumeric character replaced by `_`.
function e2eeSecretName(folder) {
  return `${E2EE_SECRET_PREFIX}${String(folder || '').toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

function redactSecrets(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const s of secrets || []) {
    if (s) out = out.split(String(s)).join('***');
  }
  return out;
}

// Replace every op:// reference in text (lint-then-sync variant passes
// '***'; the default here is the 'op://***' this module has always used).
function redactOpRefs(text, replacement = 'op://***') {
  return String(text == null ? '' : text).replace(/op:\/\/[^\s"']+/g, replacement);
}

function sanitizeErrorText(text, refs, tmpFile) {
  let out = String(text == null ? '' : text);
  for (const ref of refs || []) {
    if (ref) out = out.split(ref).join('op://***');
  }
  if (tmpFile) out = out.split(tmpFile).join('<temp env file>');
  out = redactOpRefs(out);
  return out.trim().slice(0, 300);
}

function parseBatchOutput(out, names) {
  const text = String(out == null ? '' : out).trim();
  if (!text) return null;
  const candidates = [text];
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* try the next candidate */ }
  }
  return null;
}

function createSecrets(opts = {}) {
  const baseEnv = opts.env || process.env;
  const templatePath = opts.templatePath || TEMPLATE_FILE;
  let templateCache = null;

  function template() {
    if (templateCache) return templateCache;
    if (opts.template && typeof opts.template === 'object') {
      templateCache = { ...opts.template };
    } else if (typeof opts.templateText === 'string') {
      templateCache = parseSecretsTemplate(opts.templateText);
    } else {
      try {
        templateCache = parseSecretsTemplate(fs.readFileSync(templatePath, 'utf8'));
      } catch {
        templateCache = {};
      }
    }
    return templateCache;
  }

  function envOf(callOpts) {
    return (callOpts && callOpts.env) || baseEnv;
  }

  // The configured value for a name, without resolving any op:// reference:
  // the environment value when set, otherwise the template value.
  function getSecretRef(name, callOpts = {}) {
    const envVal = envOf(callOpts)[name];
    if (envVal !== undefined && envVal !== null && String(envVal) !== '') return String(envVal);
    const tpl = template()[name];
    return tpl !== undefined && tpl !== '' ? String(tpl) : null;
  }

  function hasSecret(name, callOpts = {}) {
    return getSecretRef(name, callOpts) !== null;
  }

  // Resolve a batch of secrets with at most one `op` process.
  //
  // Names whose configured value is already a plain value (environment or
  // template) are returned directly and excluded from the batch; unset names
  // resolve to null. When at least one name needs 1Password, the references
  // (never values) are written to a temporary env file (mode 0600) and ONE
  // `op run --no-masking --env-file <tmp> -- node <helper> ...` process
  // resolves them all; the temp file is deleted in `finally` on every path.
  // Throws (with references redacted, values never included) when the `op`
  // process fails or its output cannot be parsed.
  function resolveBatch(names, callOpts = {}) {
    const wanted = [];
    for (const n of names || []) {
      const name = String(n);
      if (!NAME_RE.test(name)) throw new Error(`invalid secret name: ${name}`);
      if (!wanted.includes(name)) wanted.push(name);
    }
    const out = {};
    const opNames = [];
    const opRefs = {};
    for (const name of wanted) {
      const envVal = envOf(callOpts)[name];
      if (envVal !== undefined && envVal !== null && String(envVal) !== '' && !isOpRef(String(envVal))) {
        out[name] = String(envVal);
        continue;
      }
      const ref = getSecretRef(name, callOpts);
      if (!ref) {
        out[name] = null;
      } else if (!isOpRef(ref)) {
        out[name] = ref;
      } else {
        opNames.push(name);
        opRefs[name] = ref;
      }
    }
    if (opNames.length === 0) return out;

    const tmpDir = callOpts.tmpDir || opts.tmpDir || os.tmpdir();
    const tmpFile = path.join(tmpDir, `obsidian-vault-tools-secrets-${crypto.randomBytes(8).toString('hex')}.env`);
    const helperPath = callOpts.helperPath || opts.helperPath || BATCH_HELPER;
    try {
      fs.writeFileSync(
        tmpFile,
        `${opNames.map((n) => `${n}=${opRefs[n]}`).join('\n')}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      let result;
      const batchRunner = callOpts.runBatch || opts.runBatch;
      if (typeof batchRunner === 'function') {
        result = normalizeRunResult(batchRunner(tmpFile, [...opNames], { helperPath, envFile: tmpFile }));
      } else {
        const args = ['run', '--no-masking', '--env-file', tmpFile, '--', process.execPath, helperPath, ...opNames];
        const opRun = callOpts.opRun || opts.opRun || opts.run;
        result = opRun
          ? normalizeRunResult(opRun('op', args, { timeout: callOpts.timeout || opts.timeout || 120000 }))
          : defaultOpRun('op', args, { timeout: callOpts.timeout || opts.timeout || 120000 });
      }
      if (result.error || result.status !== 0) {
        const detail = sanitizeErrorText(result.out || (result.error && result.error.message) || '', Object.values(opRefs), tmpFile);
        const hint = isOpAuthError(detail)
          ? ' (1Password is locked or `op` is not signed in)'
          : '';
        const batchError = new Error(`failed to resolve secret(s) ${opNames.join(', ')} via 1Password (one \`op run\`)${hint}${detail ? `: ${detail}` : ''}`);
        batchError.__secretsBatchError = true;
        throw batchError;
      }
      const parsed = parseBatchOutput(result.out, opNames);
      if (!parsed) {
        const batchError = new Error(`failed to resolve secret(s) ${opNames.join(', ')} via 1Password: helper output was not JSON`);
        batchError.__secretsBatchError = true;
        throw batchError;
      }
      for (const name of opNames) {
        const value = parsed[name];
        out[name] = value === undefined || value === null || value === '' ? null : String(value);
      }
      return out;
    } catch (err) {
      if (err && err.__secretsBatchError) throw err;
      const wrapped = new Error(sanitizeErrorText(
        err && err.message ? err.message : String(err),
        Object.values(opRefs),
        tmpFile,
      ));
      wrapped.__secretsBatchError = true;
      throw wrapped;
    } finally {
      try { fs.unlinkSync(tmpFile); } catch { /* already gone */ }
    }
  }

  // Resolve a single secret. An env value that is not an op:// reference is
  // returned as-is; an op:// reference is resolved through resolveBatch with
  // exactly that one name (never a separate per-secret process), on every
  // call, never cached. Returns null when the reference cannot be resolved.
  function getSecret(name, callOpts = {}) {
    const envVal = envOf(callOpts)[name];
    if (envVal !== undefined && envVal !== null && String(envVal) !== '' && !isOpRef(String(envVal))) {
      return String(envVal);
    }
    const ref = getSecretRef(name, callOpts);
    if (!ref) return null;
    if (!isOpRef(ref)) return ref;
    try {
      const value = resolveBatch([name], callOpts)[name];
      return value === undefined || value === null || value === '' ? null : String(value);
    } catch {
      return null;
    }
  }

  return { getSecret, getSecretRef, hasSecret, resolveBatch, template, templatePath };
}

// One coercion from anything secrets-shaped to a full secrets object
// (CORE-3/SETUP-1, replacing common.makeSecrets, setup normalizeSecrets/
// secretsFor, and the duplicated batch-or-loop fallbacks). Input may be:
//   - a createSecrets() result (or any object with getSecret/getSecretRef/
//     resolveBatch functions): missing members are synthesized --
//     resolveBatch loops getSecret with ''/null -> null coercion,
//     getSecret delegates to resolveBatch([name]) catching errors to null,
//     and a missing getSecretRef is a stub returning null (so callers
//     checking `ref === null` fall back to the resolved value instead of
//     reporting "not configured" for a {getSecret}-only fake);
//   - { secrets: {...} }: unwrapped, then treated as above;
//   - construction opts ({env, template, templateText, templatePath,
//     runBatch, opRun, run, ...}) with no functions: delegated to
//     createSecrets(). Empty/null input likewise yields createSecrets({}).
// Always returns { getSecret, getSecretRef, hasSecret, resolveBatch }.
function adaptSecrets(deps = {}) {
  const source = deps && typeof deps === 'object' ? deps : {};
  const input = source.secrets && typeof source.secrets === 'object' ? source.secrets : source;
  const hasFn = (k) => typeof input[k] === 'function';
  if (hasFn('getSecret') || hasFn('getSecretRef') || hasFn('resolveBatch')) {
    const baseGetSecret = hasFn('getSecret') ? input.getSecret : null;
    const baseGetSecretRef = hasFn('getSecretRef') ? input.getSecretRef : null;
    const baseResolveBatch = hasFn('resolveBatch') ? input.resolveBatch : null;
    const getSecretRef = baseGetSecretRef || (() => null);
    const resolveBatch = baseResolveBatch || ((names, callOpts = {}) => {
      const out = {};
      for (const n of names || []) {
        const name = String(n);
        let v = null;
        try { v = baseGetSecret ? baseGetSecret(name, callOpts) : null; } catch { v = null; }
        out[name] = v === undefined || v === null || v === '' ? null : String(v);
      }
      return out;
    });
    const getSecret = baseGetSecret || ((name, callOpts = {}) => {
      try {
        const v = resolveBatch([name], callOpts)[name];
        return v === undefined || v === null || v === '' ? null : String(v);
      } catch { return null; }
    });
    const hasSecret = hasFn('hasSecret') ? input.hasSecret : (name, callOpts = {}) => {
      try {
        if (baseGetSecretRef) return getSecretRef(name, callOpts) !== null;
        const v = getSecret(name, callOpts);
        return v !== null && v !== undefined && v !== '';
      } catch { return false; }
    };
    return { getSecret, getSecretRef, hasSecret, resolveBatch };
  }
  const created = createSecrets({
    env: source.env,
    templatePath: source.templatePath,
    template: source.template,
    templateText: source.templateText,
    runBatch: source.runBatch,
    opRun: source.opRun,
    run: source.run,
    tmpDir: source.tmpDir,
    timeout: source.timeout,
    helperPath: source.helperPath,
  });
  return {
    getSecret: created.getSecret,
    getSecretRef: created.getSecretRef,
    hasSecret: created.hasSecret,
    resolveBatch: created.resolveBatch,
  };
}

const defaultSecrets = createSecrets();

function getSecret(name, opts) {
  return defaultSecrets.getSecret(name, opts);
}

function getSecretRef(name, opts) {
  return defaultSecrets.getSecretRef(name, opts);
}

function resolveBatch(names, opts) {
  return defaultSecrets.resolveBatch(names, opts);
}

module.exports = {
  TEMPLATE_FILE,
  DEFAULT_TEMPLATE_FILE,
  SECRETS_TEMPLATE_FILE: TEMPLATE_FILE,
  BATCH_HELPER,
  OP_PREFIX,
  NAME_RE,
  OP_AUTH_RE,
  ACCOUNT_SECRET_NAMES,
  E2EE_SECRET_PREFIX,
  isOpRef,
  isOpAuthError,
  parseSecretsTemplate,
  parseEnvTemplate,
  e2eeSecretName,
  redactSecrets,
  redactOpRefs,
  sanitizeErrorText,
  parseBatchOutput,
  createSecrets,
  adaptSecrets,
  runOpCommand,
  getSecret,
  getSecretRef,
  resolveBatch,
  defaultOpRun,
};
