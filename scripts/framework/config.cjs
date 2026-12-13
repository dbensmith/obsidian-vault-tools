'use strict';
// Load and validate a vault's framework config: declarative JSON at
// <vault>/scripts/framework.config.json. A vault without the file has no
// framework and every caller treats it as a no-op. The config is data
// only; nothing in a vault is ever executed.
//
// Validation is strict: an unknown key, a wrong type, or a status a rule
// names but `statuses` does not list is an error, so a typo fails loudly
// instead of silently disabling a check. See docs/reference/configuration.md.
const fs = require('node:fs');
const path = require('node:path');
const fsLib = require('../lib/fs.cjs');

const FRAMEWORK_CONFIG_REL = 'scripts/framework.config.json';
const ENFORCE_MODES = ['report', 'block'];
const FIELD_FORMATS = ['date'];

class FrameworkConfigError extends Error {
  // message is prefixed with the file unless it already names it.
  constructor(file, message) {
    super(String(message).includes(file) ? String(message) : `${file}: ${message}`);
    this.name = 'FrameworkConfigError';
    this.file = file;
  }
}

function frameworkConfigPath(vaultDir) {
  return path.join(vaultDir, ...FRAMEWORK_CONFIG_REL.split('/'));
}

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

function validator(file) {
  const fail = (where, message) => { throw new FrameworkConfigError(file, `${where}: ${message}`); };
  const object = (value, where, allowed, required = []) => {
    if (!isPlainObject(value)) fail(where, 'expected an object');
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) fail(where, `unknown key "${key}" (allowed: ${allowed.join(', ')})`);
    }
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) fail(where, `missing required key "${key}"`);
    }
    return value;
  };
  const strings = (value, where, { nonEmpty = false } = {}) => {
    if (!Array.isArray(value) || !value.every(isNonEmptyString)) fail(where, 'expected an array of non-empty strings');
    if (nonEmpty && value.length === 0) fail(where, 'must not be empty');
    if (new Set(value).size !== value.length) fail(where, 'contains duplicates');
    return value.slice();
  };
  // A selector value: one string or a list of strings; normalized to a list.
  const oneOrMany = (value, where) => (typeof value === 'string' ? strings([value], where) : strings(value, where, { nonEmpty: true }));
  return { fail, object, strings, oneOrMany };
}

function normalizeFolder(folder) {
  return String(folder).replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
}

// Validate a parsed config object and return the normalized config.
function validateFrameworkConfig(raw, file = FRAMEWORK_CONFIG_REL) {
  const v = validator(file);
  v.object(raw, 'config', ['$schema', 'version', 'enforce', 'statusField', 'statuses', 'folders', 'ignore', 'fields', 'rules', 'stale'], ['version', 'statuses', 'folders']);
  if (raw.version !== 1) v.fail('version', 'only version 1 is supported');

  const enforce = raw.enforce === undefined ? 'report' : raw.enforce;
  if (!ENFORCE_MODES.includes(enforce)) v.fail('enforce', `expected one of ${ENFORCE_MODES.join(', ')}`);

  const statusField = raw.statusField === undefined ? 'status' : raw.statusField;
  if (!isNonEmptyString(statusField)) v.fail('statusField', 'expected a non-empty string');

  const statuses = v.strings(raw.statuses, 'statuses', { nonEmpty: true });
  const knownStatus = (list, where) => {
    for (const s of list) if (!statuses.includes(s)) v.fail(where, `unknown status "${s}" (not in statuses)`);
    return list;
  };

  v.object(raw.folders, 'folders', Object.keys(raw.folders || {}));
  const folders = [];
  for (const [name, spec] of Object.entries(raw.folders)) {
    const where = `folders.${name}`;
    const folder = normalizeFolder(name);
    if (!folder || folder.startsWith('..') || path.isAbsolute(folder)) v.fail(where, 'expected a vault-relative folder');
    v.object(spec, where, ['type', 'statuses', 'description'], ['statuses']);
    if (spec.type !== undefined && !isNonEmptyString(spec.type)) v.fail(`${where}.type`, 'expected a non-empty string');
    if (spec.description !== undefined && !isNonEmptyString(spec.description)) v.fail(`${where}.description`, 'expected a non-empty string');
    folders.push({
      folder,
      type: spec.type === undefined ? null : spec.type,
      description: spec.description === undefined ? null : spec.description,
      statuses: knownStatus(v.strings(spec.statuses, `${where}.statuses`, { nonEmpty: true }), `${where}.statuses`),
    });
  }
  if (folders.length === 0) v.fail('folders', 'must list at least one folder');
  // Longest folder first, so a note matches its innermost configured folder.
  folders.sort((a, b) => b.folder.length - a.folder.length);
  const folderNames = folders.map((f) => f.folder);

  const ignore = raw.ignore === undefined ? [] : v.strings(raw.ignore, 'ignore');

  const fields = {};
  if (raw.fields !== undefined) {
    v.object(raw.fields, 'fields', Object.keys(raw.fields));
    for (const [name, spec] of Object.entries(raw.fields)) {
      const where = `fields.${name}`;
      v.object(spec, where, ['values', 'format', 'link']);
      if (spec.format !== undefined && !FIELD_FORMATS.includes(spec.format)) v.fail(`${where}.format`, `expected one of ${FIELD_FORMATS.join(', ')}`);
      if (spec.link !== undefined && typeof spec.link !== 'boolean') v.fail(`${where}.link`, 'expected true or false');
      fields[name] = {
        values: spec.values === undefined ? null : v.strings(spec.values, `${where}.values`, { nonEmpty: true }),
        format: spec.format || null,
        link: spec.link === true,
      };
    }
  }

  const when = (value, where) => {
    if (value === undefined) return { folders: null, statuses: null };
    v.object(value, where, ['folder', 'status']);
    const out = { folders: null, statuses: null };
    if (value.folder !== undefined) {
      out.folders = v.oneOrMany(value.folder, `${where}.folder`).map(normalizeFolder);
      for (const f of out.folders) if (!folderNames.includes(f)) v.fail(`${where}.folder`, `"${f}" is not a configured folder`);
    }
    if (value.status !== undefined) out.statuses = knownStatus(v.oneOrMany(value.status, `${where}.status`), `${where}.status`);
    return out;
  };

  const rules = [];
  if (raw.rules !== undefined) {
    if (!Array.isArray(raw.rules)) v.fail('rules', 'expected an array');
    raw.rules.forEach((rule, i) => {
      const where = `rules[${i}]`;
      v.object(rule, where, ['when', 'requireFields', 'requireSections']);
      if (rule.requireFields === undefined && rule.requireSections === undefined) v.fail(where, 'needs requireFields or requireSections');
      rules.push({
        index: i,
        when: when(rule.when, `${where}.when`),
        requireFields: rule.requireFields === undefined ? [] : v.strings(rule.requireFields, `${where}.requireFields`),
        requireSections: rule.requireSections === undefined ? [] : v.strings(rule.requireSections, `${where}.requireSections`),
      });
    });
  }

  const stale = [];
  if (raw.stale !== undefined) {
    if (!Array.isArray(raw.stale)) v.fail('stale', 'expected an array');
    raw.stale.forEach((entry, i) => {
      const where = `stale[${i}]`;
      v.object(entry, where, ['when', 'field', 'days'], ['field', 'days']);
      if (!isNonEmptyString(entry.field)) v.fail(`${where}.field`, 'expected a non-empty string');
      if (!Number.isInteger(entry.days) || entry.days < 1) v.fail(`${where}.days`, 'expected a positive integer');
      stale.push({ index: i, when: when(entry.when, `${where}.when`), field: entry.field, days: entry.days });
    });
  }

  return { file, enforce, statusField, statuses, folders, ignore, fields, rules, stale };
}

// Load a vault's framework config. Returns null when the vault has no
// config file; throws FrameworkConfigError when it exists but is invalid.
function loadFrameworkConfig(vaultDir) {
  const file = frameworkConfigPath(vaultDir);
  if (!fs.existsSync(file)) return null;
  let raw;
  try {
    raw = fsLib.readJson(file, { label: FRAMEWORK_CONFIG_REL });
  } catch (err) {
    throw new FrameworkConfigError(FRAMEWORK_CONFIG_REL, fsLib.errorText(err));
  }
  return validateFrameworkConfig(raw, FRAMEWORK_CONFIG_REL);
}

module.exports = {
  FRAMEWORK_CONFIG_REL,
  FrameworkConfigError,
  frameworkConfigPath,
  loadFrameworkConfig,
  validateFrameworkConfig,
};
