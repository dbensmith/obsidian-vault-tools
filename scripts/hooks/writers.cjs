'use strict';
// Idempotent, marker-based writers for the agent hooks installed by
// `mise run setup` (and verified, without writing, by `mise run setup:check`).
//
// One writer per harness:
//   - Claude Code    ~/.claude/settings.json          (hooks.PostToolUse / Stop)
//   - Antigravity    ~/.gemini/config/hooks.json      (group "obsidian-vault-tools")
//   - OpenCode       ~/.config/opencode/plugins/obsidian-vault-tools.js
//
// JSON writers read the existing file, remove only entries they own
// (command contains `agent-hook.cjs` or the legacy `obsidian-lint.cjs`),
// add the current entries, and write back only if something changed
// (2-space JSON, trailing newline). Everything else is preserved. The
// OpenCode plugin is owned outright and regenerated each run.
//
// Hook commands use absolute, double-quoted paths (node + agent-hook.cjs),
// because agy passes the command to cmd.exe exactly as written while Claude
// runs it in Git Bash on Windows and sh elsewhere. The node path is resolved
// at setup time, preferring mise's stable major-version install path.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const AGENT_HOOK_SCRIPT = path.join(__dirname, 'agent-hook.cjs');
const OWNED_MARKERS = ['agent-hook.cjs', 'obsidian-lint.cjs'];
const HARNESS_NAMES = ['claude', 'agy', 'opencode'];
const AGY_GROUP_KEY = 'obsidian-vault-tools';
const OPENCODE_GROUP_KEY = AGY_GROUP_KEY;

function homeDirOf(opts = {}) {
  const h = opts.homedir !== undefined ? opts.homedir
    : (opts.homeDir !== undefined ? opts.homeDir
      : (opts.home !== undefined ? opts.home : os.homedir()));
  return typeof h === 'function' ? h() : h;
}

function existsSyncOf(opts = {}) {
  return typeof opts.existsSync === 'function' ? opts.existsSync : (p) => fs.existsSync(p);
}

function isOwnedCommand(command) {
  const s = String(command || '');
  return OWNED_MARKERS.some((m) => s.includes(m));
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function semanticEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function serializeJson(obj) {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function readJsonInfo(file) {
  const text = readText(file);
  if (text === null) return { exists: false, text: null, parsed: null, parseError: null };
  try {
    return { exists: true, text, parsed: JSON.parse(text), parseError: null };
  } catch (err) {
    return { exists: true, text, parsed: null, parseError: err && err.message ? err.message : String(err) };
  }
}

function claudeSettingsPath(opts = {}) {
  return opts.claudeSettingsFile || path.join(homeDirOf(opts), '.claude', 'settings.json');
}

function agyHooksPath(opts = {}) {
  return opts.agyHooksFile || path.join(homeDirOf(opts), '.gemini', 'config', 'hooks.json');
}

function opencodePluginPath(opts = {}) {
  return opts.opencodePluginFile || path.join(homeDirOf(opts), '.config', 'opencode', 'plugins', 'obsidian-vault-tools.js');
}

// ---------------------------------------------------------------------------
// Node resolution: prefer mise's stable major-version install path
// (<MISE_DATA_DIR>/installs/node/<major>/...), else `mise which node`.
// The data dir comes from MISE_DATA_DIR, is inferred from `mise where node`,
// falls back to XDG_DATA_HOME/mise, then the per-OS default. Nothing about a
// specific machine or install location is hard-coded.
// ---------------------------------------------------------------------------
function runMiseCommand(args, opts = {}) {
  if (typeof opts.runMise === 'function') {
    try {
      const out = opts.runMise(args);
      if (typeof out === 'string') return out;
      if (out && typeof out === 'object') return String(out.stdout || out.out || '');
      return '';
    } catch { return ''; }
  }
  try {
    const r = spawnSync('mise', args, {
      encoding: 'utf8', windowsHide: true, timeout: 15000, env: opts.env || process.env,
    });
    return `${r.stdout || ''}`;
  } catch { return ''; }
}

function firstLine(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  return s.split(/\r?\n/)[0].trim();
}

function defaultMiseDataDir(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const home = homeDirOf(opts);
  if (typeof env.MISE_DATA_DIR === 'string' && env.MISE_DATA_DIR.trim()) return env.MISE_DATA_DIR.trim();
  if (typeof env.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME.trim()) {
    return path.join(env.XDG_DATA_HOME.trim(), 'mise');
  }
  if (platform === 'win32') {
    const base = (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim())
      ? env.LOCALAPPDATA.trim()
      : path.join(home, 'AppData', 'Local');
    return path.join(base, 'mise');
  }
  return path.join(home, '.local', 'share', 'mise');
}

function pathSegments(p) {
  return String(p || '').split(/[\\/]+/).filter(Boolean);
}

function inferMiseDataDir(wherePath, platform) {
  const sep = platform === 'win32' ? '\\' : '/';
  const raw = String(wherePath || '');
  const segments = pathSegments(raw);
  const joinPrefix = (list) => {
    const joined = list.join(sep);
    if (platform !== 'win32' && raw.startsWith('/')) return `/${joined}`;
    if (platform === 'win32' && raw.startsWith('\\\\')) return `\\\\${joined}`;
    return joined;
  };
  // .../<data>/installs/node/<version>
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i] === 'installs' && segments[i + 1] === 'node' && i > 0) {
      return joinPrefix(segments.slice(0, i));
    }
  }
  // .../<data>/i/node-<hash> (mise's hashed install dir on Windows)
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i] === 'i' && segments[i + 1] && segments[i + 1].startsWith('node-') && i > 0) {
      return joinPrefix(segments.slice(0, i));
    }
  }
  return null;
}

function majorFromWhere(wherePath) {
  const segments = pathSegments(wherePath);
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i] === 'installs' && segments[i + 1] === 'node' && segments[i + 2]) {
      const m = segments[i + 2].match(/^(\d+)/);
      if (m) return m[1];
    }
    if (/^node-/.test(segments[i])) break;
  }
  return null;
}

function nodeBinaryCandidates(dir, platform) {
  if (platform === 'win32') {
    return [
      path.join(dir, 'node.exe'),
      path.join(dir, 'bin', 'node.exe'),
    ];
  }
  return [
    path.join(dir, 'bin', 'node'),
    path.join(dir, 'node'),
  ];
}

function resolveStableNodePath(opts = {}) {
  const platform = opts.platform || process.platform;
  const existsSync = existsSyncOf(opts);
  const whereRaw = opts.miseWhereNode !== undefined ? opts.miseWhereNode
    : (opts.whereNode !== undefined ? opts.whereNode : runMiseCommand(['where', 'node'], opts));
  const wherePath = firstLine(whereRaw);

  const dataDirs = [];
  const addDataDir = (d) => {
    if (typeof d === 'string' && d.trim() && !dataDirs.includes(d.trim())) dataDirs.push(d.trim());
  };
  const env = opts.env || process.env;
  if (typeof env.MISE_DATA_DIR === 'string' && env.MISE_DATA_DIR.trim()) addDataDir(env.MISE_DATA_DIR.trim());
  if (wherePath) addDataDir(inferMiseDataDir(wherePath, platform));
  addDataDir(defaultMiseDataDir(opts));

  const majors = [];
  const addMajor = (m) => {
    const s = m === null || m === undefined ? '' : String(m).match(/^(\d+)/);
    const v = s ? s[1] : '';
    if (v && !majors.includes(v)) majors.push(v);
  };
  addMajor(opts.major);
  if (wherePath) addMajor(majorFromWhere(wherePath));
  addMajor(opts.nodeVersion || (process.versions && process.versions.node));

  for (const dataDir of dataDirs) {
    for (const major of majors) {
      const stableDir = path.join(dataDir, 'installs', 'node', major);
      for (const candidate of nodeBinaryCandidates(stableDir, platform)) {
        try { if (existsSync(candidate)) return candidate; } catch { /* keep looking */ }
      }
    }
  }
  return null;
}

function resolveNodePath(opts = {}) {
  const platform = opts.platform || process.platform;
  const existsSync = existsSyncOf(opts);

  const stable = resolveStableNodePath(opts);
  if (stable) return stable;

  // Fall back to `mise which node` (mise is the authority on its own layout).
  const whichRaw = opts.miseWhichNode !== undefined ? opts.miseWhichNode
    : (opts.whichNode !== undefined ? opts.whichNode : runMiseCommand(['which', 'node'], opts));
  const whichPath = firstLine(whichRaw);
  if (whichPath) return whichPath;

  // Infer from `mise where node` if which was unavailable.
  const whereRaw = opts.miseWhereNode !== undefined ? opts.miseWhereNode
    : (opts.whereNode !== undefined ? opts.whereNode : runMiseCommand(['where', 'node'], opts));
  const wherePath = firstLine(whereRaw);
  if (wherePath) {
    for (const candidate of nodeBinaryCandidates(wherePath, platform)) {
      try { if (existsSync(candidate)) return candidate; } catch { /* keep looking */ }
    }
  }

  const execPath = opts.execPath || process.execPath;
  if (execPath) {
    try { if (existsSync(execPath)) return execPath; } catch { /* fall through */ }
    return execPath;
  }
  return null;
}
const getNodePath = resolveNodePath;
const resolveNode = resolveNodePath;
const findNodePath = resolveNodePath;
const getStableNodePath = resolveStableNodePath;

function buildHookCommand(nodePath, scriptPath, harness, event, opts = {}) {
  const platform = opts.platform || process.platform;
  const fix = (p) => {
    const s = String(p);
    return platform === 'win32' ? s.replace(/\\/g, '/') : s;
  };
  return `"${fix(nodePath)}" "${fix(scriptPath)}" --harness ${harness} --event ${event}`;
}

function hookSetup(opts = {}) {
  const nodePath = opts.nodePath || resolveNodePath(opts);
  const scriptPath = opts.scriptPath || AGENT_HOOK_SCRIPT;
  return {
    nodePath: nodePath || null,
    scriptPath,
    commands: nodePath ? {
      claudePost: buildHookCommand(nodePath, scriptPath, 'claude', 'post-edit', opts),
      claudeStop: buildHookCommand(nodePath, scriptPath, 'claude', 'stop', opts),
      agyPost: buildHookCommand(nodePath, scriptPath, 'agy', 'post-edit', opts),
      agyStop: buildHookCommand(nodePath, scriptPath, 'agy', 'stop', opts),
    } : {},
  };
}

// ---------------------------------------------------------------------------
// Command diagnostics shared by the JSON writers (check mode reporting:
// missing entry, stale node/script path, path that does not exist).
// ---------------------------------------------------------------------------
function quotedPaths(command) {
  const out = [];
  const re = /"([^"]+)"/g;
  let m;
  while ((m = re.exec(String(command || ''))) !== null) out.push(m[1]);
  return out;
}

function analyzeCommand(command, expectedCommand, setup, opts = {}) {
  const reasons = [];
  const existsSync = existsSyncOf(opts);
  const tokens = quotedPaths(command);
  if (tokens.length < 2) {
    reasons.push('hook command does not use two absolute double-quoted paths (node + agent-hook.cjs)');
    return reasons;
  }
  const [nodeToken, scriptToken] = tokens;
  if (setup.nodePath && nodeToken !== setup.nodePath && nodeToken.replace(/\\/g, '/') !== String(setup.nodePath).replace(/\\/g, '/')) {
    reasons.push(`stale node path in hook command: ${nodeToken}`);
  }
  try { if (!existsSync(nodeToken)) reasons.push(`node path does not exist: ${nodeToken}`); } catch { /* ignore */ }
  if (setup.scriptPath && scriptToken !== setup.scriptPath && scriptToken.replace(/\\/g, '/') !== String(setup.scriptPath).replace(/\\/g, '/')) {
    reasons.push(`stale agent-hook path in hook command: ${scriptToken}`);
  }
  try { if (!existsSync(scriptToken)) reasons.push(`agent-hook path does not exist: ${scriptToken}`); } catch { /* ignore */ }
  if (reasons.length === 0 && command !== expectedCommand) {
    reasons.push('hook command differs from the expected command');
  }
  return reasons;
}

function finishJsonWriter({ harness, file, oldInfo, newObj, checkOnly, diagnose }) {
  if (oldInfo.parseError) {
    return { harness, status: 'fail', file, reasons: [`invalid JSON in ${file}: ${oldInfo.parseError}`], changed: false };
  }
  if (oldInfo.exists && !isPlainObject(oldInfo.parsed)) {
    return { harness, status: 'fail', file, reasons: [`top-level JSON in ${file} must be an object; refusing to overwrite`], changed: false };
  }
  const diagReasons = diagnose ? diagnose(oldInfo.exists ? oldInfo.parsed : {}) : [];
  if (oldInfo.exists && semanticEqual(oldInfo.parsed, newObj)) {
    const pathReasons = diagReasons.filter((r) => /does not exist/.test(r));
    if (checkOnly && pathReasons.length) {
      return { harness, status: 'drift', file, reasons: pathReasons, changed: false };
    }
    return { harness, status: 'ok', file, reasons: pathReasons, changed: false };
  }
  if (checkOnly) {
    const reasons = diagReasons.length ? diagReasons : [`${harness} hook configuration differs from the desired configuration`];
    return { harness, status: 'drift', file, reasons, changed: false };
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, serializeJson(newObj));
  } catch (err) {
    return { harness, status: 'fail', file, reasons: [`could not write ${file}: ${err && err.message ? err.message : String(err)}`], changed: false };
  }
  return { harness, status: 'changed', file, reasons: diagReasons, changed: true };
}

// ---------------------------------------------------------------------------
// Claude Code: ~/.claude/settings.json
// ---------------------------------------------------------------------------
function applyClaudeHooks(settings, postCommand, stopCommand) {
  if (!isPlainObject(settings.hooks)) settings.hooks = {};
  for (const eventName of Object.keys(settings.hooks)) {
    const groups = settings.hooks[eventName];
    if (!Array.isArray(groups)) continue;
    const kept = [];
    for (const group of groups) {
      if (isPlainObject(group) && Array.isArray(group.hooks)) {
        group.hooks = group.hooks.filter((h) => !(isPlainObject(h) && isOwnedCommand(h.command)));
        if (group.hooks.length) kept.push(group);
      } else if (isPlainObject(group) && 'command' in group) {
        if (!isOwnedCommand(group.command)) kept.push(group);
      } else {
        kept.push(group);
      }
    }
    if (kept.length) settings.hooks[eventName] = kept;
    else delete settings.hooks[eventName];
  }
  if (!Array.isArray(settings.hooks.PostToolUse)) settings.hooks.PostToolUse = [];
  if (!Array.isArray(settings.hooks.Stop)) settings.hooks.Stop = [];
  settings.hooks.PostToolUse.push({
    matcher: 'Write|Edit|MultiEdit',
    hooks: [{ type: 'command', command: postCommand, timeout: 60 }],
  });
  settings.hooks.Stop.push({
    hooks: [{ type: 'command', command: stopCommand, timeout: 60 }],
  });
  return settings;
}

function collectClaudeEntries(settings) {
  const entries = [];
  const hooks = isPlainObject(settings) && isPlainObject(settings.hooks) ? settings.hooks : {};
  for (const [eventName, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (isPlainObject(group) && Array.isArray(group.hooks)) {
        for (const h of group.hooks) entries.push({ event: eventName, command: String((h && h.command) || '') });
      } else if (isPlainObject(group) && typeof group.command === 'string') {
        entries.push({ event: eventName, command: group.command });
      }
    }
  }
  return entries;
}

function diagnoseClaude(settings, setup, opts) {
  const reasons = [];
  const entries = collectClaudeEntries(settings);
  const oldEvents = [...new Set(entries.filter((e) => e.command.includes('obsidian-lint.cjs')).map((e) => e.event))];
  for (const ev of oldEvents) reasons.push(`extra old obsidian-lint.cjs hook in ${ev}`);
  const required = [
    { event: 'PostToolUse', expected: setup.commands.claudePost, label: 'PostToolUse' },
    { event: 'Stop', expected: setup.commands.claudeStop, label: 'Stop' },
  ];
  for (const req of required) {
    const matches = entries.filter((e) => e.event === req.event && e.command.includes('agent-hook.cjs'));
    if (matches.length === 0) reasons.push(`Claude ${req.label} agent-hook entry is missing`);
    else if (matches.length > 1) reasons.push(`Claude ${req.label} has ${matches.length} agent-hook entries (expected 1)`);
    else reasons.push(...analyzeCommand(matches[0].command, req.expected, setup, opts));
  }
  return reasons;
}

function writeClaudeHooks(opts = {}) {
  const checkOnly = Boolean(opts.checkOnly || opts.check);
  const setup = hookSetup(opts);
  const file = claudeSettingsPath(opts);
  if (!setup.nodePath) {
    return { harness: 'claude', status: 'fail', file, reasons: ['could not resolve an absolute node path (mise which node failed)'], changed: false };
  }
  const oldInfo = readJsonInfo(file);
  if (oldInfo.exists && isPlainObject(oldInfo.parsed) && oldInfo.parsed.hooks !== undefined &&
      !isPlainObject(oldInfo.parsed.hooks)) {
    return { harness: 'claude', status: 'fail', file, reasons: [`hooks in ${file} must be an object; refusing to overwrite`], changed: false };
  }
  const next = oldInfo.exists && isPlainObject(oldInfo.parsed) ? cloneJson(oldInfo.parsed) : {};
  applyClaudeHooks(next, setup.commands.claudePost, setup.commands.claudeStop);
  const result = finishJsonWriter({
    harness: 'claude', file, oldInfo, newObj: next, checkOnly,
    diagnose: (old) => diagnoseClaude(old, setup, opts),
  });
  return { ...result, nodePath: setup.nodePath, scriptPath: setup.scriptPath };
}
const installClaudeHooks = writeClaudeHooks;
function checkClaudeHooks(opts = {}) {
  return writeClaudeHooks({ ...opts, checkOnly: true });
}

// ---------------------------------------------------------------------------
// Antigravity CLI: ~/.gemini/config/hooks.json
// Top level maps hook-group names to event configs. We own the group
// `obsidian-vault-tools`; other groups are preserved (owned entries are
// stripped from them so legacy hooks cannot double-lint).
// ---------------------------------------------------------------------------
function desiredAgyGroup(postCommand, stopCommand) {
  return {
    enabled: true,
    PostToolUse: [
      {
        matcher: 'write_file|edit_file',
        hooks: [{ type: 'command', command: postCommand, timeout: 60 }],
      },
    ],
    // Stop handlers are FLAT (no matcher/hooks wrapper).
    Stop: [{ type: 'command', command: stopCommand, timeout: 60 }],
  };
}

function stripOwnedFromAgyOtherGroups(obj) {
  for (const groupName of Object.keys(obj)) {
    if (groupName === AGY_GROUP_KEY) continue;
    const group = obj[groupName];
    if (!isPlainObject(group)) continue;
    let removedOwned = false;
    for (const eventName of Object.keys(group)) {
      const value = group[eventName];
      if (!Array.isArray(value)) continue;
      const kept = [];
      for (const item of value) {
        if (isPlainObject(item) && typeof item.command === 'string') {
          if (isOwnedCommand(item.command)) { removedOwned = true; continue; }
          kept.push(item);
        } else if (isPlainObject(item) && Array.isArray(item.hooks)) {
          const before = item.hooks.length;
          item.hooks = item.hooks.filter((h) => !(isPlainObject(h) && isOwnedCommand(h.command)));
          if (item.hooks.length < before) removedOwned = true;
          if (item.hooks.length) kept.push(item);
        } else {
          kept.push(item);
        }
      }
      if (kept.length) group[eventName] = kept;
      else delete group[eventName];
    }
    const hasEntries = Object.values(group).some((v) => Array.isArray(v) && v.length > 0);
    if (removedOwned && !hasEntries) delete obj[groupName];
  }
}

function applyAgyHooks(hooksFile, postCommand, stopCommand) {
  stripOwnedFromAgyOtherGroups(hooksFile);
  hooksFile[AGY_GROUP_KEY] = desiredAgyGroup(postCommand, stopCommand);
  return hooksFile;
}

function collectAgyEntries(hooksFile) {
  const entries = [];
  if (!isPlainObject(hooksFile)) return entries;
  for (const [groupName, group] of Object.entries(hooksFile)) {
    if (!isPlainObject(group)) continue;
    for (const [eventName, value] of Object.entries(group)) {
      if (!Array.isArray(value)) continue;
      for (const item of value) {
        if (isPlainObject(item) && typeof item.command === 'string') {
          entries.push({ group: groupName, event: eventName, command: item.command });
        } else if (isPlainObject(item) && Array.isArray(item.hooks)) {
          for (const h of item.hooks) {
            entries.push({ group: groupName, event: eventName, command: String((h && h.command) || '') });
          }
        }
      }
    }
  }
  return entries;
}

function diagnoseAgy(hooksFile, setup, opts) {
  const reasons = [];
  const entries = collectAgyEntries(hooksFile);
  const oldGroups = [...new Set(entries.filter((e) => e.command.includes('obsidian-lint.cjs')).map((e) => `${e.group}:${e.event}`))];
  for (const where of oldGroups) reasons.push(`extra old obsidian-lint.cjs hook in ${where}`);
  const outside = entries.filter((e) => e.group !== AGY_GROUP_KEY && e.command.includes('agent-hook.cjs'));
  if (outside.length) reasons.push(`extra agent-hook.cjs entries outside the ${AGY_GROUP_KEY} group`);
  const group = isPlainObject(hooksFile) ? hooksFile[AGY_GROUP_KEY] : null;
  if (!isPlainObject(group)) {
    reasons.push(`Antigravity ${AGY_GROUP_KEY} hook group is missing`);
    return reasons;
  }
  if (group.enabled !== true) reasons.push(`Antigravity ${AGY_GROUP_KEY} group is not enabled`);
  const required = [
    { event: 'PostToolUse', expected: setup.commands.agyPost, label: 'PostToolUse' },
    { event: 'Stop', expected: setup.commands.agyStop, label: 'Stop' },
  ];
  for (const req of required) {
    const matches = entries.filter((e) => e.group === AGY_GROUP_KEY && e.event === req.event && e.command.includes('agent-hook.cjs'));
    if (matches.length === 0) reasons.push(`Antigravity ${req.label} agent-hook entry is missing`);
    else if (matches.length > 1) reasons.push(`Antigravity ${req.label} has ${matches.length} agent-hook entries (expected 1)`);
    else reasons.push(...analyzeCommand(matches[0].command, req.expected, setup, opts));
  }
  return reasons;
}

function writeAgyHooks(opts = {}) {
  const checkOnly = Boolean(opts.checkOnly || opts.check);
  const setup = hookSetup(opts);
  const file = agyHooksPath(opts);
  if (!setup.nodePath) {
    return { harness: 'agy', status: 'fail', file, reasons: ['could not resolve an absolute node path (mise which node failed)'], changed: false };
  }
  const oldInfo = readJsonInfo(file);
  const next = oldInfo.exists && isPlainObject(oldInfo.parsed) ? cloneJson(oldInfo.parsed) : {};
  applyAgyHooks(next, setup.commands.agyPost, setup.commands.agyStop);
  const result = finishJsonWriter({
    harness: 'agy', file, oldInfo, newObj: next, checkOnly,
    diagnose: (old) => diagnoseAgy(old, setup, opts),
  });
  return { ...result, nodePath: setup.nodePath, scriptPath: setup.scriptPath };
}
const installAgyHooks = writeAgyHooks;
function checkAgyHooks(opts = {}) {
  return writeAgyHooks({ ...opts, checkOnly: true });
}

// ---------------------------------------------------------------------------
// OpenCode plugin (generated, owned outright, regenerated each run).
// Covers V1 (`server()` returning tool.execute.after + event hooks) and V2
// (`setup(ctx)` with ctx.tool.hook / ctx.event.subscribe + abort cleanup).
// ---------------------------------------------------------------------------
const OPENCODE_PLUGIN_TEMPLATE = String.raw`// Generated by obsidian-vault-tools (\`mise run setup\`). Do not edit;
// this file is regenerated on every setup run. It lints notes written by
// OpenCode inside configured Obsidian vaults via scripts/hooks/agent-hook.cjs.
import { spawn } from "node:child_process";

const NODE_PATH = __NODE_PATH_JSON__;
const SCRIPT_PATH = __SCRIPT_PATH_JSON__;
const ELIGIBLE_TOOLS = new Set([
  "write", "edit", "patch", "apply_patch", "write_file", "edit_file",
]);

function isObject(v) {
  return Boolean(v) && typeof v === "object";
}

function firstString() {
  for (let i = 0; i < arguments.length; i++) {
    const v = arguments[i];
    if (typeof v === "string" && v.trim() !== "") return v;
    if (typeof v === "number" && isFinite(v)) return String(v);
  }
  return "";
}

function toolNameOf(source) {
  if (!isObject(source)) return "";
  const candidates = [
    source.tool, source.toolName, source.tool_name,
    isObject(source.tool) ? source.tool.name : "",
    isObject(source.tool) ? source.tool.id : "",
    isObject(source.input) ? source.input.tool : "",
    isObject(source.input) ? source.input.toolName : "",
    source.toolCall ? source.toolCall.name : "",
    source.tool_call ? source.tool_call.name : "",
    source.name,
  ];
  for (const c of candidates) {
    const s = firstString(c).toLowerCase();
    if (!s || s === "execute.after" || s === "tool.execute.after") continue;
    return s;
  }
  return "";
}

function argsOf(source) {
  if (!isObject(source)) return {};
  let args = source.args || source.input || source.arguments ||
    (source.toolCall && (source.toolCall.args || source.toolCall.arguments)) ||
    (source.tool_call && (source.tool_call.args || source.tool_call.arguments)) || {};
  if (isObject(args) && isObject(args.args)) args = args.args;
  if (isObject(args) && isObject(args.input) && !args.path && !args.filePath && !args.patchText) args = args.input;
  return isObject(args) ? args : {};
}

function sessionIdOf() {
  for (let i = 0; i < arguments.length; i++) {
    const s = arguments[i];
    if (!isObject(s)) continue;
    const v = firstString(
      s.sessionID, s.sessionId, s.session_id,
      isObject(s.properties) ? s.properties.sessionID : "",
      isObject(s.properties) ? s.properties.sessionId : "",
      isObject(s.properties) ? s.properties.session_id : "",
      isObject(s.session) ? s.session.id : "",
      isObject(s.session) ? s.session.sessionID : "",
      isObject(s.input) ? s.input.sessionID : "",
      isObject(s.input) ? s.input.sessionId : ""
    );
    if (v) return v;
  }
  return "";
}

function pathsFromArgs(args, toolName) {
  const out = [];
  const push = (v) => {
    const s = firstString(v).trim().replace(/^["']|["']$/g, "").replace(/^\x60|\x60$/g, "");
    if (s && out.indexOf(s) === -1) out.push(s);
  };
  if (!isObject(args)) return out;
  push(args.path); push(args.filePath); push(args.file_path); push(args.Path);
  push(args.file); push(args.targetFile); push(args.target_file);
  if (Array.isArray(args.files)) {
    for (const f of args.files) push(isObject(f) ? firstString(f.path, f.filePath, f.file_path) : f);
  }
  const patchTexts = [];
  const collectText = (v) => { if (typeof v === "string" && v.indexOf("***") !== -1) patchTexts.push(v); };
  collectText(args.patchText); collectText(args.patch_text); collectText(args.patch); collectText(args.diff);
  const isPatch = toolName === "patch" || toolName === "apply_patch" || patchTexts.length > 0;
  if (isPatch) {
    for (const text of patchTexts) {
      const re = /^\*\*\*\s+(?:Add File|Update File|Move to):[ \t]*(.+)$/gm;
      let m;
      while ((m = re.exec(text)) !== null) push(m[1]);
    }
  }
  return out;
}

function cwdOf(state) {
  for (let i = 0; i < arguments.length; i++) {
    const s = arguments[i];
    if (!isObject(s)) continue;
    const v = firstString(s.cwd, s.directory, s.worktree, s.workspacePath, s.workspace_path);
    if (v) return v;
  }
  if (state && state.defaultCwd) return state.defaultCwd;
  try { return process.cwd(); } catch { return ""; }
}

async function runAgentHook(eventName, filePaths, cwd) {
  try {
    const payload = JSON.stringify({ filePaths: filePaths || [], cwd: cwd || "" });
    const argv = [NODE_PATH, SCRIPT_PATH, "--harness", "opencode", "--event", eventName];
    if (typeof Bun !== "undefined" && Bun && typeof Bun.spawn === "function") {
      const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "ignore", stderr: "ignore", windowsHide: true });
      try {
        const stdin = proc && proc.stdin;
        if (stdin && typeof stdin.write === "function") {
          stdin.write(payload);
          if (typeof stdin.end === "function") stdin.end();
        } else if (proc && typeof proc.write === "function") {
          proc.write(payload);
        } else if (stdin && typeof stdin.getWriter === "function") {
          const writer = stdin.getWriter();
          await writer.write(new TextEncoder().encode(payload));
          await writer.close();
        }
      } catch { /* swallow */ }
      try { if (proc && proc.exited && typeof proc.exited.then === "function") await proc.exited; } catch { /* swallow */ }
      return;
    }
    await new Promise((resolve) => {
      let child;
      try {
        child = spawn(NODE_PATH, argv.slice(1), { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
      } catch { resolve(); return; }
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      child.on("error", finish);
      child.on("close", finish);
      try {
        if (child.stdin) {
          child.stdin.on("error", () => {});
          child.stdin.end(payload);
        }
      } catch { finish(); }
    });
  } catch { /* a broken hook must not break agent turns */ }
}

function makeState(source) {
  return {
    swept: new Set(),
    defaultCwd: isObject(source) ? firstString(source.directory, source.worktree, source.cwd) : "",
  };
}

async function handlePostEdit(state, source) {
  try {
    if (isObject(source) && typeof source.status === "string" && source.status !== "completed") return;
    const args = argsOf(source);
    const tool = toolNameOf(source) || toolNameOf(args);
    if (tool && !ELIGIBLE_TOOLS.has(tool)) return;
    const filePaths = pathsFromArgs(args, tool);
    if (!filePaths.length) return;
    const sid = sessionIdOf(source, args);
    if (sid) state.swept.delete(sid);
    await runAgentHook("post-edit", filePaths, cwdOf(state, source, args));
  } catch { /* swallow */ }
}

async function handleTurnEnd(state, event) {
  try {
    const ev = isObject(event) && isObject(event.event) ? event.event : event;
    const type = firstString(isObject(ev) ? ev.type : "", isObject(ev) ? ev.name : "");
    if (type !== "session.idle" && type !== "session.execution.succeeded") return;
    const sid = sessionIdOf(ev) || "default";
    if (state.swept.has(sid)) return;
    state.swept.add(sid);
    await runAgentHook("stop", [], cwdOf(state, ev));
  } catch { /* swallow */ }
}

export default {
  id: "obsidian-vault-tools",
  async server(serverInput) {
    const state = makeState(serverInput);
    return {
      "tool.execute.after": async (input, output) => {
        await handlePostEdit(state, input);
      },
      event: async (input) => {
        const ev = isObject(input) && input.event ? input.event : input;
        await handleTurnEnd(state, ev);
      },
    };
  },
  async setup(ctx) {
    const state = makeState(ctx);
    try {
      if (ctx && ctx.tool && typeof ctx.tool.hook === "function") {
        await ctx.tool.hook("execute.after", async (event) => {
          await handlePostEdit(state, event);
        });
      }
    } catch { /* swallow */ }
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const onEvent = async (ev) => { await handleTurnEnd(state, ev); };
    let unsubscribe = null;
    try {
      if (ctx && ctx.event && typeof ctx.event.subscribe === "function") {
        let sub;
        try {
          sub = ctx.event.subscribe({ signal: controller ? controller.signal : undefined }, onEvent);
        } catch {
          sub = ctx.event.subscribe(onEvent);
        }
        if (sub && typeof sub.then === "function") {
          try { sub = await sub; } catch { sub = null; }
        }
        if (typeof sub === "function") unsubscribe = sub;
        else if (sub && typeof sub.unsubscribe === "function") unsubscribe = () => sub.unsubscribe();
        if (sub && typeof sub[Symbol.asyncIterator] === "function") {
          (async () => {
            try {
              for await (const ev of sub) {
                await onEvent(ev);
                if (controller && controller.signal && controller.signal.aborted) break;
              }
            } catch { /* swallow */ }
          })();
        }
      }
    } catch { /* swallow */ }
    return () => {
      try { if (controller) controller.abort(); } catch { /* swallow */ }
      try { if (unsubscribe) unsubscribe(); } catch { /* swallow */ }
    };
  },
};
`;

function buildOpenCodePlugin(opts = {}) {
  const setup = opts.nodePath !== undefined && opts.scriptPath !== undefined
    ? { nodePath: opts.nodePath, scriptPath: opts.scriptPath }
    : hookSetup(opts);
  if (!setup.nodePath) return null;
  return OPENCODE_PLUGIN_TEMPLATE
    .replaceAll('__NODE_PATH_JSON__', JSON.stringify(String(setup.nodePath)))
    .replaceAll('__SCRIPT_PATH_JSON__', JSON.stringify(String(setup.scriptPath || AGENT_HOOK_SCRIPT)));
}
const generateOpenCodePlugin = buildOpenCodePlugin;
const renderOpenCodePlugin = buildOpenCodePlugin;

function parseBakedPaths(content) {
  const grab = (name) => {
    const m = String(content || '').match(new RegExp(`const ${name} = ("(?:\\\\.|[^"\\\\])*");`));
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
  };
  return { nodePath: grab('NODE_PATH'), scriptPath: grab('SCRIPT_PATH') };
}

function writeOpenCodePlugin(opts = {}) {
  const checkOnly = Boolean(opts.checkOnly || opts.check);
  const setup = hookSetup(opts);
  const file = opencodePluginPath(opts);
  if (!setup.nodePath) {
    return { harness: 'opencode', status: 'fail', file, reasons: ['could not resolve an absolute node path (mise which node failed)'], changed: false };
  }
  const desired = buildOpenCodePlugin({ nodePath: setup.nodePath, scriptPath: setup.scriptPath });
  const existing = readText(file);
  const diagnose = () => {
    const reasons = [];
    if (existing === null) return [`OpenCode plugin is missing: ${file}`];
    const baked = parseBakedPaths(existing);
    if (!baked.nodePath) reasons.push('OpenCode plugin has no baked node path');
    else {
      if (setup.nodePath && baked.nodePath !== setup.nodePath) reasons.push(`stale node path in OpenCode plugin: ${baked.nodePath}`);
      try { if (!existsSyncOf(opts)(baked.nodePath)) reasons.push(`node path does not exist: ${baked.nodePath}`); } catch { /* ignore */ }
    }
    if (!baked.scriptPath) reasons.push('OpenCode plugin has no baked agent-hook path');
    else {
      if (setup.scriptPath && baked.scriptPath !== setup.scriptPath) reasons.push(`stale agent-hook path in OpenCode plugin: ${baked.scriptPath}`);
      try { if (!existsSyncOf(opts)(baked.scriptPath)) reasons.push(`agent-hook path does not exist: ${baked.scriptPath}`); } catch { /* ignore */ }
    }
    return reasons;
  };
  if (existing === desired) {
    const pathReasons = diagnose().filter((r) => /does not exist/.test(r));
    if (checkOnly && pathReasons.length) {
      return { harness: 'opencode', status: 'drift', file, reasons: pathReasons, changed: false, nodePath: setup.nodePath, scriptPath: setup.scriptPath };
    }
    return { harness: 'opencode', status: 'ok', file, reasons: pathReasons, changed: false, nodePath: setup.nodePath, scriptPath: setup.scriptPath };
  }
  if (checkOnly) {
    const reasons = diagnose();
    if (!reasons.length) reasons.push('OpenCode plugin differs from the generated plugin');
    return { harness: 'opencode', status: 'drift', file, reasons, changed: false, nodePath: setup.nodePath, scriptPath: setup.scriptPath };
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, desired);
  } catch (err) {
    return { harness: 'opencode', status: 'fail', file, reasons: [`could not write ${file}: ${err && err.message ? err.message : String(err)}`], changed: false };
  }
  return { harness: 'opencode', status: 'changed', file, reasons: diagnose(), changed: true, nodePath: setup.nodePath, scriptPath: setup.scriptPath };
}
const installOpenCodePlugin = writeOpenCodePlugin;
function checkOpenCodePlugin(opts = {}) {
  return writeOpenCodePlugin({ ...opts, checkOnly: true });
}

// ---------------------------------------------------------------------------
// Harness presence + orchestrated install/check
// ---------------------------------------------------------------------------
function findOnPath(name, opts = {}) {
  if (typeof opts.whichBinary === 'function') {
    try { const r = opts.whichBinary(name, opts); return r ? String(r) : null; } catch { return null; }
  }
  if (typeof opts.which === 'function') {
    try { const r = opts.which(name, opts); return r ? String(r) : null; } catch { return null; }
  }
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const pathEnv = String(env.PATH || env.Path || '');
  if (!pathEnv) return null;
  const existsSync = existsSyncOf(opts);
  const names = platform === 'win32' ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir.trim()) continue;
    for (const n of names) {
      const candidate = path.join(dir.trim(), n);
      try {
        if (!existsSync(candidate)) continue;
        if (platform !== 'win32' && typeof opts.existsSync !== 'function') {
          try { fs.accessSync(candidate, fs.constants.X_OK); } catch { continue; }
        }
        return candidate;
      } catch { /* keep looking */ }
    }
  }
  return null;
}
const whichOnPath = findOnPath;

function harnessConfigDir(harness, opts = {}) {
  const home = homeDirOf(opts);
  switch (harness) {
    case 'claude': return path.join(home, '.claude');
    case 'agy': return path.join(home, '.gemini');
    case 'opencode': return path.join(home, '.config', 'opencode');
    default: return home;
  }
}

function harnessPresent(harness, opts = {}) {
  if (typeof opts.isPresent === 'function') {
    try { return Boolean(opts.isPresent(harness, opts)); } catch { /* fall through */ }
  }
  if (typeof opts.harnessPresent === 'function') {
    try { return Boolean(opts.harnessPresent(harness, opts)); } catch { /* fall through */ }
  }
  const existsSync = existsSyncOf(opts);
  try { if (existsSync(harnessConfigDir(harness, opts))) return true; } catch { /* ignore */ }
  const binaries = {
    claude: ['claude'],
    agy: ['agy', 'antigravity'],
    opencode: ['opencode'],
  }[harness] || [harness];
  for (const b of binaries) {
    if (findOnPath(b, opts)) return true;
  }
  return false;
}
const isHarnessPresent = harnessPresent;

function parseHarnessList(value) {
  if (value === null || value === undefined) return null;
  const raw = Array.isArray(value) ? value.flatMap((v) => String(v).split(',')) : String(value).split(',');
  const out = [];
  for (const part of raw) {
    let h = part.trim().toLowerCase();
    if (h === 'antigravity' || h === 'gemini') h = 'agy';
    if (HARNESS_NAMES.includes(h) && !out.includes(h)) out.push(h);
  }
  return out.length ? out : null;
}

// ---------------------------------------------------------------------------
// Scratch-note verification (check mode): run each installed hook once
// against a note in a temporary vault that is created and deleted here.
// OBSIDIAN_VAULT / OBSIDIAN_LINT_EXTRA_VAULTS point the hook at the temp
// vault only, so nothing touches a real vault.
// ---------------------------------------------------------------------------
function findGitBashExe() {
  const candidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
  ];
  for (const c of candidates) { if (fs.existsSync(c)) return c; }
  return null;
}

function runCommandInShell(command, stdinText, harness, env, opts = {}) {
  const platform = opts.platform || process.platform;
  const base = {
    input: stdinText, encoding: 'utf8', timeout: 60000, windowsHide: true, env,
  };
  if (platform === 'win32') {
    if (harness === 'claude') {
      const gitBash = findGitBashExe();
      if (gitBash) return spawnSync(gitBash, ['-c', command], base);
    }
    const r = spawnSync(command, { ...base, shell: true });
    return r;
  }
  return spawnSync('sh', ['-c', command], base);
}

function scratchPluginSourceDir(opts = {}) {
  const explicit = opts.pluginSourceDir || opts.linterPluginDir || opts.fixturePluginDir || null;
  if (explicit) return explicit;
  const seedVault = opts.seedVaultDir || opts.copyPluginFromVault || null;
  if (seedVault) return path.join(seedVault, '.obsidian', 'plugins', 'obsidian-linter');
  try {
    const configLib = require('../lib/config.cjs');
    const cfg = configLib.loadConfig({ homedir: homeDirOf(opts) });
    for (const v of (cfg && cfg.vaults) || []) {
      const dir = path.join(v.path, '.obsidian', 'plugins', 'obsidian-linter');
      if (fs.existsSync(path.join(dir, 'main.js'))) return dir;
    }
  } catch { /* fall through to the repo fixture */ }
  return path.join(__dirname, '..', 'obsidian-linter', 'fixtures', 'fake-linter');
}

function seedScratchPlugin(tmpVault, opts) {
  const src = scratchPluginSourceDir(opts);
  if (!src || !fs.existsSync(path.join(src, 'main.js'))) return false;
  const dest = path.join(tmpVault, '.obsidian', 'plugins', 'obsidian-linter');
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isFile()) fs.copyFileSync(path.join(src, entry.name), path.join(dest, entry.name));
  }
  return true;
}

function scratchAttemptsFor(harness, opts) {
  const attempts = [];
  if (harness === 'claude') {
    const info = readJsonInfo(claudeSettingsPath(opts));
    if (!isPlainObject(info.parsed)) return attempts;
    const wanted = [
      { event: 'post-edit', configEvent: 'PostToolUse' },
      { event: 'stop', configEvent: 'Stop' },
    ];
    for (const w of wanted) {
      const entry = collectClaudeEntries(info.parsed).find((e) => e.event === w.configEvent && e.command.includes('agent-hook.cjs'));
      if (entry) {
        attempts.push({
          event: w.event,
          command: entry.command,
          buildPayload: (notePath, tmpVault) => (w.event === 'stop'
            ? { cwd: tmpVault }
            : { tool_input: { file_path: notePath }, cwd: tmpVault }),
        });
      }
    }
  } else if (harness === 'agy') {
    const info = readJsonInfo(agyHooksPath(opts));
    if (!isPlainObject(info.parsed)) return attempts;
    const entries = collectAgyEntries(info.parsed).filter((e) => e.group === AGY_GROUP_KEY && e.command.includes('agent-hook.cjs'));
    const post = entries.find((e) => e.event === 'PostToolUse');
    const stop = entries.find((e) => e.event === 'Stop');
    if (post) {
      attempts.push({
        event: 'post-edit', command: post.command,
        buildPayload: (notePath, tmpVault) => ({
          toolCall: { name: 'write_file', args: { Path: notePath } }, cwd: tmpVault, workspacePaths: [tmpVault], error: '',
        }),
      });
    }
    if (stop) {
      attempts.push({
        event: 'stop', command: stop.command,
        buildPayload: (notePath, tmpVault) => ({ cwd: tmpVault, workspacePaths: [tmpVault] }),
      });
    }
  } else if (harness === 'opencode') {
    const file = opencodePluginPath(opts);
    const text = readText(file);
    if (text === null) return attempts;
    const baked = parseBakedPaths(text);
    if (!baked.nodePath || !baked.scriptPath) return attempts;
    for (const event of ['post-edit', 'stop']) {
      attempts.push({
        event, nodePath: baked.nodePath, scriptPath: baked.scriptPath,
        buildPayload: (notePath, tmpVault) => (event === 'stop'
          ? { filePaths: [], cwd: tmpVault }
          : { filePaths: [notePath], cwd: tmpVault }),
      });
    }
  }
  return attempts;
}

function verifyInstalledHookOnScratch(harness, opts = {}) {
  const attempts = scratchAttemptsFor(harness, opts);
  const existsSync = existsSyncOf(opts);
  const usable = attempts.filter((a) => {
    if (a.command) {
      const tokens = quotedPaths(a.command);
      if (tokens.length >= 2) {
        try { return Boolean(existsSync(tokens[0]) && existsSync(tokens[1])); } catch { return true; }
      }
      return false;
    }
    try { return Boolean(existsSync(a.nodePath) && existsSync(a.scriptPath)); } catch { return true; }
  });
  if (usable.length === 0) return { harness, ran: false, ok: false, reasons: [] };

  const injected = opts.runHookCommand || opts.runScratchHook || opts.runHook || null;
  const reasons = [];
  for (const attempt of usable) {
    const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-hook-check-'));
    try {
      seedScratchPlugin(tmpVault, opts);
      const notePath = path.join(tmpVault, 'Scratch Check.md');
      const raw = '# Scratch Check\n\nTrailing spaces   \n';
      fs.writeFileSync(notePath, raw, 'utf8');
      const payload = attempt.buildPayload(notePath, tmpVault);
      const stdinText = JSON.stringify(payload);
      const env = {
        ...(opts.env || process.env),
        OBSIDIAN_VAULT: tmpVault,
        OBSIDIAN_LINT_EXTRA_VAULTS: tmpVault,
        OBSIDIAN_LINT_BACKEND: 'headless',
      };
      let r;
      if (typeof injected === 'function') {
        r = injected({
          harness, event: attempt.event, command: attempt.command || null,
          nodePath: attempt.nodePath || null, scriptPath: attempt.scriptPath || null,
          args: attempt.command ? ['--harness', harness, '--event', attempt.event]
            : [attempt.scriptPath, '--harness', 'opencode', '--event', attempt.event],
          payload, stdinText, env, tmpVault, notePath,
        });
      } else if (attempt.command) {
        r = runCommandInShell(attempt.command, stdinText, harness, env, opts);
      } else {
        r = spawnSync(attempt.nodePath, [attempt.scriptPath, '--harness', 'opencode', '--event', attempt.event], {
          input: stdinText, encoding: 'utf8', timeout: 60000, windowsHide: true, env,
        });
      }
      if (!r || r.error) {
        reasons.push(`${attempt.event} scratch run failed: ${r && r.error ? r.error.message : 'no result'}`);
        continue;
      }
      const status = typeof r.status === 'number' ? r.status : 0;
      if (status !== 0) {
        reasons.push(`${attempt.event} scratch run exited ${status}: ${`${r.stdout || ''}${r.stderr || ''}`.trim().slice(0, 250)}`);
        continue;
      }
      const after = fs.existsSync(notePath) ? fs.readFileSync(notePath, 'utf8') : '';
      if (after === raw || !/^---\r?\ntitle: Scratch Check\r?\n/.test(after)) {
        reasons.push(`${attempt.event} scratch run exited 0 but did not lint the scratch note`);
      }
    } catch (err) {
      reasons.push(`${attempt.event} scratch run failed: ${err && err.message ? err.message : String(err)}`);
    } finally {
      fs.rmSync(tmpVault, { recursive: true, force: true });
    }
  }
  return { harness, ran: true, ok: reasons.length === 0, reasons };
}
const runScratchVerification = verifyInstalledHookOnScratch;

const WRITERS = {
  claude: writeClaudeHooks,
  agy: writeAgyHooks,
  opencode: writeOpenCodePlugin,
};

function installAgentHooks(opts = {}) {
  const checkOnly = Boolean(opts.checkOnly || opts.check);
  const forced = opts.harnesses !== undefined ? parseHarnessList(opts.harnesses) : null;
  const runScratch = opts.runScratch !== undefined ? Boolean(opts.runScratch) : checkOnly;
  const results = [];
  let cachedNodePath = opts.nodePath;
  let nodeResolved = opts.nodePath !== undefined;

  for (const harness of HARNESS_NAMES) {
    let result;
    if (forced && !forced.includes(harness)) {
      result = { harness, status: 'skipped', file: null, reasons: ['not selected by --harness'], changed: false };
    } else if (!forced && !harnessPresent(harness, opts)) {
      result = { harness, status: 'skipped', file: null, reasons: ['not installed'], changed: false };
    } else {
      if (!nodeResolved) { cachedNodePath = resolveNodePath(opts); nodeResolved = true; }
      try {
        result = WRITERS[harness]({ ...opts, nodePath: cachedNodePath, checkOnly });
      } catch (err) {
        result = {
          harness, status: 'fail', file: null, changed: false,
          reasons: [`${err && err.message ? err.message : String(err)}`],
        };
      }
      if (checkOnly && runScratch && (result.status === 'ok' || result.status === 'drift')) {
        try {
          const scratch = verifyInstalledHookOnScratch(harness, { ...opts, nodePath: cachedNodePath });
          result.scratch = scratch;
          if (scratch.ran && !scratch.ok) {
            result = { ...result, status: 'fail', reasons: [...(result.reasons || []), ...scratch.reasons] };
          }
        } catch (err) {
          result = {
            ...result, status: 'fail',
            reasons: [...(result.reasons || []), `scratch verification failed: ${err && err.message ? err.message : String(err)}`],
          };
        }
      }
    }
    results.push(result);
    if (typeof opts.onResult === 'function') {
      try { opts.onResult(result); } catch { /* reporting must not break setup */ }
    }
  }
  return results;
}
const setupAgentHooks = installAgentHooks;
const runAgentHookSetup = installAgentHooks;

module.exports = {
  REPO_ROOT,
  AGENT_HOOK_SCRIPT,
  OWNED_MARKERS,
  HARNESS_NAMES,
  AGY_GROUP_KEY,
  OPENCODE_GROUP_KEY,
  homeDirOf,
  isOwnedCommand,
  claudeSettingsPath,
  agyHooksPath,
  opencodePluginPath,
  resolveNodePath,
  getNodePath,
  resolveNode,
  findNodePath,
  getStableNodePath,
  resolveStableNodePath,
  defaultMiseDataDir,
  buildHookCommand,
  hookSetup,
  writeClaudeHooks,
  installClaudeHooks,
  checkClaudeHooks,
  applyClaudeHooks,
  collectClaudeEntries,
  diagnoseClaude,
  writeAgyHooks,
  installAgyHooks,
  checkAgyHooks,
  desiredAgyGroup,
  applyAgyHooks,
  collectAgyEntries,
  diagnoseAgy,
  buildOpenCodePlugin,
  generateOpenCodePlugin,
  renderOpenCodePlugin,
  parseBakedPaths,
  writeOpenCodePlugin,
  installOpenCodePlugin,
  checkOpenCodePlugin,
  findOnPath,
  whichOnPath,
  harnessPresent,
  isHarnessPresent,
  harnessConfigDir,
  parseHarnessList,
  verifyInstalledHookOnScratch,
  runScratchVerification,
  installAgentHooks,
  setupAgentHooks,
  runAgentHookSetup,
};
