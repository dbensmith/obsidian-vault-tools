'use strict';
// Secret resolution from config/secrets.env.tpl (gitignored, personal).
//
// The template holds 1Password secret references (`op://<vault-id>/<item-id>/...`)
// in dotenv syntax, with the human-readable vault/item names in comments above
// each line, so `op run --env-file=config/secrets.env.tpl` can substitute them
// before this process starts. getSecret() therefore:
//   - returns process.env[name] directly when it is set and is not an op://
//     reference (already resolved by `op run` or another secret manager);
//   - otherwise takes the reference from the environment or the template and
//     resolves it with `op read` at the moment it is needed, never earlier
//     and never cached (the MFA code is only valid for about 30 seconds).
// Everything is injectable for tests: pass `env`, `templatePath`, `template`,
// `templateText`, or `opRead` to createSecrets().
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { REPO_ROOT } = require('./config.cjs');

const TEMPLATE_FILE = path.join(REPO_ROOT, 'config', 'secrets.env.tpl');
const DEFAULT_TEMPLATE_FILE = TEMPLATE_FILE;

// Default `op read` runner. Injectable via createSecrets({ run }) or
// createSecrets({ opRead }); tests must never call the real `op`.
function defaultOpRead(ref, opts = {}) {
  if (!ref) return null;
  const runFn = opts.run || spawnSync;
  let r;
  if (opts.run) {
    r = runFn('op', ['read', '--no-newline', ref], { timeout: opts.timeout || 120000 });
  } else {
    r = runFn('op', ['read', '--no-newline', ref], { encoding: 'utf8', timeout: opts.timeout || 120000, windowsHide: true });
  }
  if (!r || r.error || r.status !== 0) return null;
  const out = r.out !== undefined ? r.out : `${r.stdout || ''}${r.stderr || ''}`;
  const trimmed = String(out || '').trim();
  return trimmed === '' ? null : trimmed;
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
  return `OBSIDIAN_E2EE_${String(folder || '').toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

function redactSecrets(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const s of secrets || []) {
    if (s) out = out.split(String(s)).join('***');
  }
  return out;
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

  // Resolve a secret only when called. An env value that is not an op://
  // reference is returned as-is; an op:// reference (from the environment or
  // the template) is resolved through the injected reader on every call.
  function getSecret(name, callOpts = {}) {
    const envVal = envOf(callOpts)[name];
    if (envVal !== undefined && envVal !== null && String(envVal) !== '' && !String(envVal).startsWith('op://')) {
      return String(envVal);
    }
    const ref = getSecretRef(name, callOpts);
    if (!ref) return null;
    if (!ref.startsWith('op://')) return ref;
    const reader = callOpts.opRead || opts.opRead || ((r) => defaultOpRead(r, { run: opts.run }));
    const value = reader(ref);
    return value === undefined || value === null || value === '' ? null : String(value);
  }

  return { getSecret, getSecretRef, hasSecret, template, templatePath };
}

const defaultSecrets = createSecrets();

function getSecret(name, opts) {
  return defaultSecrets.getSecret(name, opts);
}

function getSecretRef(name, opts) {
  return defaultSecrets.getSecretRef(name, opts);
}

module.exports = {
  TEMPLATE_FILE,
  DEFAULT_TEMPLATE_FILE,
  SECRETS_TEMPLATE_FILE: TEMPLATE_FILE,
  parseSecretsTemplate,
  parseEnvTemplate,
  e2eeSecretName,
  redactSecrets,
  createSecrets,
  getSecret,
  getSecretRef,
  defaultOpRead,
  opRead: defaultOpRead,
};
