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
// (2-space JSON, trailing newline, atomic temp+rename via lib/fs).
// Everything else is preserved. The OpenCode plugin is owned outright and
// regenerated each run from opencode-plugin.tmpl.js next to this file
// (the generated plugin is standalone and cannot import this repo's lib/).
//
// Hook commands are `mise -C <repo> exec -- node <repo>/scripts/hooks/agent-hook.cjs`
// with the repo path double-quoted, because agy passes the command to cmd.exe
// exactly as written while Claude runs it in Git Bash on Windows and sh
// elsewhere. Only the repo clone path is baked: mise resolves node from the
// repo's mise.toml at invocation, so hooks do not depend on shell profiles or
// on a machine-specific node install path. The OpenCode plugin is spawned
// without a shell, so it also bakes the absolute mise executable.
//
// Shared pieces live in scripts/lib/: harness table + list parsing
// (harnesses.cjs), JSON/text IO + atomic writes (fs.cjs), node/PATH
// resolution (process.cjs), error text (cli.cjs). Callers use those lib
// entry points directly; this module exports only the writers and the
// orchestration setup-machine.cjs builds on.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const configLib = require('../lib/config.cjs');
const sharedFs = require('../lib/fs.cjs');
const processLib = require('../lib/process.cjs');
const cliLib = require('../lib/cli.cjs');
const harnessLib = require('../lib/harnesses.cjs');

const AGENT_HOOK_SCRIPT = configLib.AGENT_HOOK_SCRIPT;
const AGENT_HOOK_MARKER = 'agent-hook.cjs';
const LEGACY_MARKER = 'obsidian-lint.cjs';
const OWNED_MARKERS = [AGENT_HOOK_MARKER, LEGACY_MARKER];
const AGY_GROUP_KEY = 'obsidian-vault-tools';

function existsSyncOf(opts = {}) {
  return typeof opts.existsSync === 'function' ? opts.existsSync : (p) => fs.existsSync(p);
}

function isOwnedCommand(command) {
  const s = String(command || '');
  return OWNED_MARKERS.some((m) => s.includes(m));
}

function isLegacyCommand(command) {
  return String(command || '').includes(LEGACY_MARKER);
}

function isAgentHookCommand(command) {
  return String(command || '').includes(AGENT_HOOK_MARKER);
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

// Order-sensitive stable stringify (writers-local by design: hook lists are
// ordered, so the ruleset array-sorting canonicaliser must not be reused
// here -- reordered/duplicated entries must not read as "ok").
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

function samePath(a, b) {
  return a === b || String(a).replace(/\\/g, '/') === String(b).replace(/\\/g, '/');
}

function buildHookCommand({ repoRoot, scriptPath }, harness, event, opts = {}) {
  const platform = opts.platform || process.platform;
  const fix = (p) => {
    const s = String(p);
    return platform === 'win32' ? s.replace(/\\/g, '/') : s;
  };
  return `mise -C "${fix(repoRoot)}" exec -- node "${fix(scriptPath)}" --harness ${harness} --event ${event}`;
}

// Absolute mise for the spawned OpenCode plugin: a process with no shell
// cannot rely on PATH shims, so setup bakes one and fails loudly when it
// cannot be found. Explicit opts.misePath wins; null disables resolution.
function resolveMiseExe(opts = {}) {
  if (opts.misePath === null) return null;
  if (typeof opts.misePath === 'string' && opts.misePath) return opts.misePath;
  const platform = opts.platform || process.platform;
  const existsSync = existsSyncOf(opts);
  const home = configLib.homeDirOf(opts);
  const env = opts.env || process.env;
  const candidates = [];
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    candidates.push(
      path.join(home, '.local', 'bin', 'mise.exe'),
      path.join(localAppData, 'bin', 'mise.exe'),
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'mise.exe'),
    );
  } else {
    candidates.push(path.join(home, '.local', 'bin', 'mise'));
  }
  for (const c of candidates) {
    try { if (existsSync(c)) return c; } catch { /* keep looking */ }
  }
  return processLib.which('mise', {
    env,
    platform,
    homedir: home,
    existsSync: typeof opts.existsSync === 'function' ? opts.existsSync : undefined,
    misePath: null,
  });
}

function hookSetup(opts = {}) {
  const repoRoot = opts.repoRoot || configLib.REPO_ROOT;
  const scriptPath = opts.scriptPath || AGENT_HOOK_SCRIPT;
  return {
    repoRoot,
    scriptPath,
    commands: {
      claudePost: buildHookCommand({ repoRoot, scriptPath }, 'claude', 'post-edit', opts),
      claudeStop: buildHookCommand({ repoRoot, scriptPath }, 'claude', 'stop', opts),
      agyPost: buildHookCommand({ repoRoot, scriptPath }, 'agy', 'post-edit', opts),
      agyStop: buildHookCommand({ repoRoot, scriptPath }, 'agy', 'stop', opts),
    },
  };
}

// ---------------------------------------------------------------------------
// Hook-entry walking: both entry shapes at either nesting level -- grouped
// { matcher, hooks: [{ command }] } items and flat { command } items (agy
// Stop handlers are flat). The walker passes the RAW entry to the callback
// with its kind, so callers keep their own decision about non-string
// commands (apply preserves flat non-string commands; collect ignores
// them). Entries with both `command` and `hooks` classify as groups here
// (a malformed shape neither writer ever emits).
// ---------------------------------------------------------------------------
function entryKind(item) {
  if (!isPlainObject(item)) return 'other';
  if (Array.isArray(item.hooks)) return 'group';
  if ('command' in item) return 'flat';
  return 'other';
}

function walkHookEntries(list, visit) {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    const kind = entryKind(item);
    if (kind === 'group') {
      for (const entry of item.hooks) visit(entry, 'group', item);
    } else if (kind === 'flat') {
      visit(item, 'flat', item);
    }
  }
}

// Remove owned commands from one entry list (in place on the kept items).
// Returns the kept list and whether anything owned was removed.
function stripOwnedCommands(list) {
  let removed = false;
  const kept = [];
  for (const item of list) {
    const kind = entryKind(item);
    if (kind === 'group') {
      const before = item.hooks.length;
      item.hooks = item.hooks.filter((h) => !(isPlainObject(h) && isOwnedCommand(h.command)));
      if (item.hooks.length < before) removed = true;
      if (item.hooks.length) kept.push(item);
    } else if (kind === 'flat') {
      if (isOwnedCommand(item.command)) removed = true;
      else kept.push(item);
    } else {
      kept.push(item);
    }
  }
  return { kept, removed };
}

// ---------------------------------------------------------------------------
// Command diagnostics shared by the JSON writers and the OpenCode writer
// (check mode reporting: missing entry, stale node/script path, path that
// does not exist).
// ---------------------------------------------------------------------------
function quotedPaths(command) {
  const out = [];
  const re = /"([^"]+)"/g;
  let m;
  while ((m = re.exec(String(command || ''))) !== null) out.push(m[1]);
  return out;
}

function scriptPathInRepo(repoRoot) {
  return path.join(String(repoRoot), 'scripts', 'hooks', 'agent-hook.cjs');
}

function diagnoseBakedPaths({
  miseToken, repoToken, scriptToken, setup, existsSync, label,
  missingMise, missingRepo, missingScript,
}) {
  const reasons = [];
  if (miseToken) {
    if (setup.misePath && !samePath(miseToken, setup.misePath)) {
      reasons.push(`stale mise path ${label}: ${miseToken}`);
    }
    try { if (!existsSync(miseToken)) reasons.push(`mise path does not exist: ${miseToken}`); } catch { /* ignore */ }
  } else if (missingMise) {
    reasons.push(missingMise);
  }
  if (repoToken) {
    if (setup.repoRoot && !samePath(repoToken, setup.repoRoot)) {
      reasons.push(`stale repo path ${label}: ${repoToken}`);
    }
    try { if (!existsSync(repoToken)) reasons.push(`repo path does not exist: ${repoToken}`); } catch { /* ignore */ }
  } else if (missingRepo) {
    reasons.push(missingRepo);
  }
  if (scriptToken) {
    if (setup.scriptPath && !samePath(scriptToken, setup.scriptPath)) {
      reasons.push(`stale agent-hook path ${label}: ${scriptToken}`);
    }
    try { if (!existsSync(scriptToken)) reasons.push(`agent-hook path does not exist: ${scriptToken}`); } catch { /* ignore */ }
  } else if (missingScript) {
    reasons.push(missingScript);
  }
  return reasons;
}

function analyzeCommand(command, expectedCommand, setup, opts = {}) {
  const tokens = quotedPaths(command);
  if (tokens.length !== 2) {
    return ['hook command does not use two absolute double-quoted paths (repo + agent-hook.cjs)'];
  }
  const reasons = diagnoseBakedPaths({
    repoToken: tokens[0],
    scriptToken: tokens[1],
    setup,
    existsSync: existsSyncOf(opts),
    label: 'in hook command',
  });
  if (reasons.length === 0 && command !== expectedCommand) {
    reasons.push('hook command differs from the expected command');
  }
  return reasons;
}

// Entry diagnosis shared by Claude and agy: report extra legacy
// obsidian-lint.cjs entries, then require exactly one agent-hook.cjs
// entry per required event (scoped by the caller's `matches` predicate).
function legacyHookReasons(entries, keyOf) {
  const keys = [...new Set(entries.filter((e) => isLegacyCommand(e.command)).map(keyOf))];
  return keys.map((k) => `extra old obsidian-lint.cjs hook in ${k}`);
}

function diagnoseRequiredEntries(entries, { labelPrefix, required, matches, setup, opts }) {
  const reasons = [];
  for (const req of required) {
    const found = entries.filter((e) => matches(e, req));
    if (found.length === 0) reasons.push(`${labelPrefix} ${req.label} agent-hook entry is missing`);
    else if (found.length > 1) reasons.push(`${labelPrefix} ${req.label} has ${found.length} agent-hook entries (expected 1)`);
    else reasons.push(...analyzeCommand(found[0].command, req.expected, setup, opts));
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// Writer finish step (one skeleton for JSON and text writers): unchanged
// (semantic-equal for JSON, byte-equal for text) -> ok/drift on baked-path
// reasons only; check mode -> drift with the diagnosis; otherwise an
// atomic write via lib/fs.writeAtomic. Check-mode option is `check`.
// ---------------------------------------------------------------------------
function finishWriter({ harness, file, desired, check, unchanged, diagnoseReasons, diffReason }) {
  if (unchanged) {
    const pathReasons = diagnoseReasons.filter((r) => /does not exist/.test(r));
    if (check && pathReasons.length) {
      return { harness, status: 'drift', file, reasons: pathReasons, changed: false };
    }
    return { harness, status: 'ok', file, reasons: pathReasons, changed: false };
  }
  if (check) {
    const reasons = diagnoseReasons.length ? diagnoseReasons : [diffReason];
    return { harness, status: 'drift', file, reasons, changed: false };
  }
  try {
    sharedFs.writeAtomic(file, desired);
  } catch (err) {
    return { harness, status: 'fail', file, reasons: [`could not write ${file}: ${cliLib.errorText(err)}`], changed: false };
  }
  return { harness, status: 'changed', file, reasons: diagnoseReasons, changed: true };
}

function finishJsonWriter({ harness, file, oldInfo, newObj, check, diagnose }) {
  if (oldInfo.parseError) {
    return { harness, status: 'fail', file, reasons: [`invalid JSON in ${file}: ${oldInfo.parseError}`], changed: false };
  }
  if (oldInfo.exists && !isPlainObject(oldInfo.parsed)) {
    return { harness, status: 'fail', file, reasons: [`top-level JSON in ${file} must be an object; refusing to overwrite`], changed: false };
  }
  const diagnoseReasons = diagnose ? diagnose(oldInfo.exists ? oldInfo.parsed : {}) : [];
  return finishWriter({
    harness,
    file,
    desired: sharedFs.serializeJson(newObj),
    check,
    // Semantic (order-insensitive) equality, NOT byte equality: a settings
    // file that already says the right thing in a different key order is
    // left untouched, formatting included.
    unchanged: Boolean(oldInfo.exists && semanticEqual(oldInfo.parsed, newObj)),
    diagnoseReasons,
    diffReason: `${harness} hook configuration differs from the desired configuration`,
  });
}

function finishTextWriter({ harness, file, desired, check, existing, diagnoseReasons, diffReason }) {
  return finishWriter({
    harness,
    file,
    desired,
    check,
    unchanged: existing === desired,
    diagnoseReasons,
    diffReason,
  });
}

// ---------------------------------------------------------------------------
// Claude Code: ~/.claude/settings.json
// ---------------------------------------------------------------------------
function applyClaudeHooks(settings, postCommand, stopCommand) {
  if (!isPlainObject(settings.hooks)) settings.hooks = {};
  for (const eventName of Object.keys(settings.hooks)) {
    const groups = settings.hooks[eventName];
    if (!Array.isArray(groups)) continue;
    const { kept } = stripOwnedCommands(groups);
    if (kept.length) settings.hooks[eventName] = kept;
    else delete settings.hooks[eventName];
  }
  if (!Array.isArray(settings.hooks.PostToolUse)) settings.hooks.PostToolUse = [];
  if (!Array.isArray(settings.hooks.Stop)) settings.hooks.Stop = [];
  const claude = harnessLib.HARNESSES.claude;
  settings.hooks.PostToolUse.push({
    matcher: claude.postEditMatcher,
    hooks: [{ type: 'command', command: postCommand, timeout: claude.hookTimeoutSec }],
  });
  settings.hooks.Stop.push({
    hooks: [{ type: 'command', command: stopCommand, timeout: claude.hookTimeoutSec }],
  });
  return settings;
}

function collectClaudeEntries(settings) {
  const entries = [];
  const hooks = isPlainObject(settings) && isPlainObject(settings.hooks) ? settings.hooks : {};
  for (const [eventName, groups] of Object.entries(hooks)) {
    walkHookEntries(groups, (entry, kind) => {
      if (kind === 'group') {
        entries.push({ event: eventName, command: String((entry && entry.command) || '') });
      } else if (typeof entry.command === 'string') {
        entries.push({ event: eventName, command: entry.command });
      }
    });
  }
  return entries;
}

function diagnoseClaude(settings, setup, opts) {
  const entries = collectClaudeEntries(settings);
  return [
    ...legacyHookReasons(entries, (e) => e.event),
    ...diagnoseRequiredEntries(entries, {
      labelPrefix: 'Claude',
      required: [
        { event: 'PostToolUse', expected: setup.commands.claudePost, label: 'PostToolUse' },
        { event: 'Stop', expected: setup.commands.claudeStop, label: 'Stop' },
      ],
      matches: (e, req) => e.event === req.event && isAgentHookCommand(e.command),
      setup,
      opts,
    }),
  ];
}

// The one mise-missing failure result for the spawned OpenCode plugin.
function miseMissingResult(harness, file) {
  return { harness, status: 'fail', file, reasons: ['could not resolve an absolute mise path for the OpenCode plugin (install mise or set MISE_PATH)'], changed: false };
}

function writeClaudeHooks(opts = {}) {
  const check = Boolean(opts.check);
  const setup = hookSetup(opts);
  const file = harnessLib.harnessConfigFile('claude', opts);
  const oldInfo = sharedFs.tryReadJson(file);
  if (oldInfo.exists && isPlainObject(oldInfo.parsed) && oldInfo.parsed.hooks !== undefined &&
      !isPlainObject(oldInfo.parsed.hooks)) {
    return { harness: 'claude', status: 'fail', file, reasons: [`hooks in ${file} must be an object; refusing to overwrite`], changed: false };
  }
  const next = oldInfo.exists && isPlainObject(oldInfo.parsed) ? cloneJson(oldInfo.parsed) : {};
  applyClaudeHooks(next, setup.commands.claudePost, setup.commands.claudeStop);
  const result = finishJsonWriter({
    harness: 'claude', file, oldInfo, newObj: next, check,
    diagnose: (old) => diagnoseClaude(old, setup, opts),
  });
  return result;
}

// ---------------------------------------------------------------------------
// Antigravity CLI: ~/.gemini/config/hooks.json
// Top level maps hook-group names to event configs. We own the group
// `obsidian-vault-tools`; other groups are preserved (owned entries are
// stripped from them so legacy hooks cannot double-lint).
// ---------------------------------------------------------------------------
function desiredAgyGroup(postCommand, stopCommand) {
  const agy = harnessLib.HARNESSES.agy;
  return {
    enabled: true,
    PostToolUse: [
      {
        matcher: agy.postEditMatcher,
        hooks: [{ type: 'command', command: postCommand, timeout: agy.hookTimeoutSec }],
      },
    ],
    // Stop handlers are FLAT (no matcher/hooks wrapper).
    Stop: [{ type: 'command', command: stopCommand, timeout: agy.hookTimeoutSec }],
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
      const { kept, removed } = stripOwnedCommands(value);
      if (removed) removedOwned = true;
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
      walkHookEntries(value, (entry, kind) => {
        if (kind === 'group') {
          entries.push({ group: groupName, event: eventName, command: String((entry && entry.command) || '') });
        } else if (typeof entry.command === 'string') {
          entries.push({ group: groupName, event: eventName, command: entry.command });
        }
      });
    }
  }
  return entries;
}

function diagnoseAgy(hooksFile, setup, opts) {
  const reasons = [];
  const entries = collectAgyEntries(hooksFile);
  reasons.push(...legacyHookReasons(entries, (e) => `${e.group}:${e.event}`));
  const outside = entries.filter((e) => e.group !== AGY_GROUP_KEY && isAgentHookCommand(e.command));
  if (outside.length) reasons.push(`extra agent-hook.cjs entries outside the ${AGY_GROUP_KEY} group`);
  const group = isPlainObject(hooksFile) ? hooksFile[AGY_GROUP_KEY] : null;
  if (!isPlainObject(group)) {
    reasons.push(`Antigravity ${AGY_GROUP_KEY} hook group is missing`);
    return reasons;
  }
  if (group.enabled !== true) reasons.push(`Antigravity ${AGY_GROUP_KEY} group is not enabled`);
  reasons.push(...diagnoseRequiredEntries(entries, {
    labelPrefix: 'Antigravity',
    required: [
      { event: 'PostToolUse', expected: setup.commands.agyPost, label: 'PostToolUse' },
      { event: 'Stop', expected: setup.commands.agyStop, label: 'Stop' },
    ],
    matches: (e, req) => e.group === AGY_GROUP_KEY && e.event === req.event && isAgentHookCommand(e.command),
    setup,
    opts,
  }));
  return reasons;
}

function writeAgyHooks(opts = {}) {
  const check = Boolean(opts.check);
  const setup = hookSetup(opts);
  const file = harnessLib.harnessConfigFile('agy', opts);
  const oldInfo = sharedFs.tryReadJson(file);
  const next = oldInfo.exists && isPlainObject(oldInfo.parsed) ? cloneJson(oldInfo.parsed) : {};
  applyAgyHooks(next, setup.commands.agyPost, setup.commands.agyStop);
  return finishJsonWriter({
    harness: 'agy', file, oldInfo, newObj: next, check,
    diagnose: (old) => diagnoseAgy(old, setup, opts),
  });
}

// ---------------------------------------------------------------------------
// OpenCode plugin (generated, owned outright, regenerated each run).
// Covers V1 (`server()` returning tool.execute.after + event hooks) and V2
// (`setup(ctx)` with ctx.tool.hook / ctx.event.subscribe + abort cleanup).
// The template is opencode-plugin.tmpl.js verbatim next to this file; the
// generated plugin stays standalone (it cannot import this repo's lib/).
// ---------------------------------------------------------------------------
let cachedPluginTemplate = null;

function opencodePluginTemplate() {
  if (cachedPluginTemplate === null) {
    cachedPluginTemplate = fs.readFileSync(path.join(__dirname, 'opencode-plugin.tmpl.js'), 'utf8');
  }
  return cachedPluginTemplate;
}

function buildOpenCodePlugin(opts = {}) {
  const repoRoot = opts.repoRoot || configLib.REPO_ROOT;
  const misePath = opts.misePath !== undefined ? opts.misePath : resolveMiseExe(opts);
  if (!misePath) return null;
  return opencodePluginTemplate()
    .replaceAll('__MISE_PATH_JSON__', JSON.stringify(String(misePath)))
    .replaceAll('__REPO_ROOT_JSON__', JSON.stringify(String(repoRoot)));
}

function parseBakedPaths(content) {
  const grab = (name) => {
    const m = String(content || '').match(new RegExp(`const ${name} = ("(?:\\\\.|[^"\\\\])*");`));
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
  };
  return { misePath: grab('MISE_PATH'), repoRoot: grab('REPO_ROOT') };
}

function diagnoseOpenCodePlugin(existing, setup, opts, file) {
  if (existing === null) return [`OpenCode plugin is missing: ${file}`];
  const baked = parseBakedPaths(existing);
  return diagnoseBakedPaths({
    miseToken: baked.misePath,
    repoToken: baked.repoRoot,
    scriptToken: baked.repoRoot ? scriptPathInRepo(baked.repoRoot) : null,
    setup,
    existsSync: existsSyncOf(opts),
    label: 'in OpenCode plugin',
    missingMise: 'OpenCode plugin has no baked mise path',
    missingRepo: 'OpenCode plugin has no baked repo path',
    missingScript: 'OpenCode plugin has no baked agent-hook path',
  });
}

function writeOpenCodePlugin(opts = {}) {
  const check = Boolean(opts.check);
  const repoRoot = opts.repoRoot || configLib.REPO_ROOT;
  const scriptPath = opts.scriptPath || AGENT_HOOK_SCRIPT;
  const misePath = resolveMiseExe(opts);
  const file = harnessLib.harnessConfigFile('opencode', opts);
  if (!misePath) return miseMissingResult('opencode', file);
  const setup = { repoRoot, scriptPath, misePath };
  const desired = buildOpenCodePlugin({ repoRoot, misePath });
  const existing = sharedFs.readText(file);
  return finishTextWriter({
    harness: 'opencode',
    file,
    desired,
    check,
    existing,
    diagnoseReasons: diagnoseOpenCodePlugin(existing, setup, opts, file),
    diffReason: 'OpenCode plugin differs from the generated plugin',
  });
}

// ---------------------------------------------------------------------------
// Harness presence + orchestrated install/check
// ---------------------------------------------------------------------------
// Binary lookup for presence detection only: an injected whichBinary wins;
// otherwise lib/process.which with the mise fallback DISABLED (misePath:
// null unless the caller supplied one) so presence stays a pure PATH walk
// -- no spawn. A harness counts as present when its config dir exists or
// one of its table binaries is found.
function findBinary(name, opts = {}) {
  if (typeof opts.whichBinary === 'function') {
    try { const r = opts.whichBinary(name, opts); return r ? String(r) : null; } catch { return null; }
  }
  return processLib.which(name, {
    env: opts.env,
    platform: opts.platform,
    homedir: configLib.homeDirOf(opts),
    existsSync: typeof opts.existsSync === 'function' ? opts.existsSync : undefined,
    misePath: opts.misePath !== undefined ? opts.misePath : null,
  });
}

function harnessPresent(harness, opts = {}) {
  const entry = harnessLib.HARNESSES[harness];
  if (!entry) return false;
  const existsSync = existsSyncOf(opts);
  try { if (existsSync(harnessLib.harnessConfigDir(harness, opts))) return true; } catch { /* ignore */ }
  for (const b of entry.binaries) {
    if (findBinary(b, opts)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Scratch-note verification (check mode): run each installed hook once
// against a note in a temporary vault that is created and deleted here.
// OBSIDIAN_VAULT / OBSIDIAN_LINT_EXTRA_VAULTS point the hook at the temp
// vault only, so nothing touches a real vault. This is the single home of
// scratch verification for every caller (setup-machine delegates here).
// ---------------------------------------------------------------------------
// WSL also ships a bash.exe (the System32 launcher or the WindowsApps
// alias). It cannot run Windows paths, so it must never be mistaken for
// Git Bash: in WSL, C:/... is not executable and a Windows cwd is not
// addressable.
function isWslBash(exe, opts = {}) {
  if (!exe) return false;
  const norm = String(exe).replace(/\//g, '\\').toLowerCase();
  const env = opts.env || process.env;
  const winDir = String(env.SystemRoot || env.windir || 'C:\\Windows')
    .replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return norm.startsWith(`${winDir}\\`) || norm.includes('\\windowsapps\\');
}

function findGitBashExe(opts = {}) {
  // Git for Windows first: PATH on Windows often has WSL's system32 bash
  // ahead of it, and Claude's shell-form hooks use Git Bash when installed.
  const platform = opts.platform || process.platform;
  const existsSync = existsSyncOf(opts);
  if (platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe',
    ];
    for (const c of candidates) {
      try { if (existsSync(c)) return c; } catch { /* keep looking */ }
    }
  }
  // Then PATH, excluding WSL's launchers (lib/process.which, mise fallback
  // disabled so this never spawns).
  const viaPath = processLib.which('bash', {
    env: opts.env,
    platform,
    homedir: configLib.homeDirOf(opts),
    existsSync: typeof opts.existsSync === 'function' ? opts.existsSync : undefined,
    misePath: null,
  });
  if (viaPath && !isWslBash(viaPath, opts)) return viaPath;
  return null;
}

function runCommandInShell(command, stdinText, harness, env, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'win32') {
    if (harness === 'claude') {
      const gitBash = findGitBashExe(opts);
      if (gitBash) {
        return processLib.runSync(gitBash, ['-c', command], {
          input: stdinText, timeout: 60000, env,
        });
      }
    }
    // lib/process.runSync already models shell:true (empty args array).
    return processLib.runSync(command, [], {
      input: stdinText, timeout: 60000, shell: true, env,
    });
  }
  return processLib.runSync('sh', ['-c', command], {
    input: stdinText, timeout: 60000, env,
  });
}

function scratchPluginSourceDir(opts = {}) {
  if (opts.pluginSourceDir) return opts.pluginSourceDir;
  try {
    const cfg = configLib.loadConfig({ homedir: configLib.homeDirOf(opts) });
    for (const v of (cfg && cfg.vaults) || []) {
      const dir = path.join(v.path, '.obsidian', 'plugins', configLib.LINTER_PLUGIN_ID);
      if (fs.existsSync(path.join(dir, 'main.js'))) return dir;
    }
  } catch { /* fall through to the repo fixture */ }
  return path.join(__dirname, '..', 'obsidian-linter', 'fixtures', 'fake-linter');
}

function seedScratchPlugin(tmpVault, opts) {
  const src = scratchPluginSourceDir(opts);
  if (!src || !fs.existsSync(path.join(src, 'main.js'))) return false;
  const dest = path.join(tmpVault, '.obsidian', 'plugins', configLib.LINTER_PLUGIN_ID);
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isFile()) fs.copyFileSync(path.join(src, entry.name), path.join(dest, entry.name));
  }
  return true;
}

function scratchAttemptsFor(harness, opts) {
  const attempts = [];
  if (harness === 'claude') {
    const info = sharedFs.tryReadJson(harnessLib.harnessConfigFile('claude', opts));
    if (!isPlainObject(info.parsed)) return attempts;
    const wanted = [
      { event: 'post-edit', configEvent: 'PostToolUse' },
      { event: 'stop', configEvent: 'Stop' },
    ];
    for (const w of wanted) {
      const entry = collectClaudeEntries(info.parsed).find((e) => e.event === w.configEvent && isAgentHookCommand(e.command));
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
    const info = sharedFs.tryReadJson(harnessLib.harnessConfigFile('agy', opts));
    if (!isPlainObject(info.parsed)) return attempts;
    const entries = collectAgyEntries(info.parsed).filter((e) => e.group === AGY_GROUP_KEY && isAgentHookCommand(e.command));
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
    const file = harnessLib.harnessConfigFile('opencode', opts);
    const text = sharedFs.readText(file);
    if (text === null) return attempts;
    const baked = parseBakedPaths(text);
    if (!baked.misePath || !baked.repoRoot) return attempts;
    for (const event of ['post-edit', 'stop']) {
      attempts.push({
        event, misePath: baked.misePath, repoRoot: baked.repoRoot,
        scriptPath: scriptPathInRepo(baked.repoRoot), pluginFile: file,
        buildPayload: (notePath, tmpVault) => (event === 'stop'
          ? { filePaths: [], cwd: tmpVault }
          : { filePaths: [notePath], cwd: tmpVault }),
      });
    }
  }
  return attempts;
}

// OpenCode scratch runs exercise the GENERATED plugin file itself (load
// it and call its handler, as writers.test.cjs does for the behaviour
// tests) rather than invoking agent-hook.cjs directly — a syntactically
// broken generated plugin must fail scratch verification. The loader is
// written into the scratch vault (deleted with it) and drives the
// plugin's V1 server() hooks: tool.execute.after for post-edit, the
// session.idle event for stop. The plugin then spawns the baked
// agent-hook command exactly as OpenCode would.
function runOpenCodePluginScratch(attempt, stdinText, env, tmpVault, opts = {}) {
  const loaderPath = path.join(tmpVault, 'opencode-scratch-loader.mjs');
  const loader = [
    "import { pathToFileURL } from 'node:url';",
    'const pluginFile = process.argv[2];',
    'const eventName = process.argv[3];',
    "let data = '';",
    "process.stdin.on('data', (c) => { data += c; });",
    "await new Promise((resolve) => process.stdin.on('end', resolve));",
    "const payload = JSON.parse(data || '{}');",
    'const mod = await import(pathToFileURL(pluginFile).href);',
    'const plugin = mod.default || mod;',
    "const cwd = payload.cwd || '';",
    "const sessionID = 'obsidian-vault-tools-scratch';",
    "if (typeof plugin.server !== 'function') throw new Error('generated OpenCode plugin has no server()');",
    'const hooks = await plugin.server({ directory: cwd });',
    "if (eventName === 'stop') {",
    "  await hooks.event({ event: { type: 'session.idle', properties: { sessionID } } });",
    '} else {',
    "  const output = { output: 'tool ok' };",
    '  for (const fp of payload.filePaths || []) {',
    "    await hooks['tool.execute.after']({ tool: 'write', args: { path: fp }, cwd, sessionID }, output);",
    '  }',
    '  process.stdout.write(JSON.stringify({ output: output.output }));',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(loaderPath, loader, 'utf8');
  // Load a .mjs copy: Node picks a .js file's module type from the nearest
  // package.json, which may be CommonJS above the real plugins folder.
  // OpenCode itself always loads the plugin as an ES module.
  const pluginCopy = path.join(tmpVault, 'opencode-plugin-under-test.mjs');
  fs.copyFileSync(attempt.pluginFile, pluginCopy);
  return processLib.runSync(opts.execPath || process.execPath, [loaderPath, pluginCopy, attempt.event], {
    input: stdinText, timeout: 60000, env,
  });
}

// OpenCode surfacing check: a note that breaks a blocking framework rule
// must come back to the model inside the tool result. The scratch vault
// gets a minimal framework config with enforce "block" and a note with an
// unknown status. Only the generated plugin is under test here.
const SURFACE_MARKER = '[obsidian-vault-tools]';

function verifyOpenCodeSurfacing(attempt, opts) {
  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'obsidian-hook-surface-'));
  try {
    seedScratchPlugin(tmpVault, opts);
    const { FRAMEWORK_CONFIG_REL } = require('../framework/config.cjs');
    const configFile = path.join(tmpVault, ...FRAMEWORK_CONFIG_REL.split('/'));
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, `${JSON.stringify({
      version: 1, enforce: 'block', statuses: ['ok'], folders: { scratch: { statuses: ['ok'] } },
    }, null, 2)}\n`, 'utf8');
    const notePath = path.join(tmpVault, 'scratch', 'Surface Check.md');
    fs.mkdirSync(path.dirname(notePath), { recursive: true });
    fs.writeFileSync(notePath, '---\ntitle: Surface Check\nstatus: not-a-status\n---\n# Surface Check\n', 'utf8');
    const env = {
      ...(opts.env || process.env),
      OBSIDIAN_VAULT: tmpVault,
      OBSIDIAN_LINT_EXTRA_VAULTS: tmpVault,
      OBSIDIAN_LINT_BACKEND: 'headless',
    };
    const stdinText = JSON.stringify({ filePaths: [notePath], cwd: tmpVault });
    const r = runOpenCodePluginScratch({ ...attempt, event: 'post-edit' }, stdinText, env, tmpVault, opts);
    if (!r || r.error) return [`surfacing scratch run failed: ${r && r.error ? cliLib.errorText(r.error) : 'no result'}`];
    if (r.status !== 0) return [`surfacing scratch run exited ${r.status}: ${`${r.stdout || ''}${r.stderr || ''}`.trim().slice(0, 250)}`];
    let output = '';
    try { output = String(JSON.parse(r.stdout || '{}').output || ''); } catch { output = ''; }
    if (!output.includes(SURFACE_MARKER) || !/\[status\]/.test(output)) {
      return [`surfacing scratch run did not append the framework error to the tool result: ${output.slice(0, 250)}`];
    }
    return [];
  } catch (err) {
    return [`surfacing scratch run failed: ${cliLib.errorText(err)}`];
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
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
    try { return Boolean(existsSync(a.misePath) && existsSync(a.scriptPath) && (!a.pluginFile || existsSync(a.pluginFile))); } catch { return true; }
  });
  if (usable.length === 0) return { harness, ran: false, ok: false, reasons: [] };

  const injected = typeof opts.runHookCommand === 'function' ? opts.runHookCommand : null;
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
      if (injected) {
        r = injected({
          harness, event: attempt.event, command: attempt.command || null,
          misePath: attempt.misePath || null, repoRoot: attempt.repoRoot || null,
          scriptPath: attempt.scriptPath || null,
          pluginFile: attempt.pluginFile || null,
          args: ['--harness', harness, '--event', attempt.event],
          payload, stdinText, env, tmpVault, notePath,
        });
      } else if (attempt.command) {
        r = runCommandInShell(attempt.command, stdinText, harness, env, opts);
      } else {
        r = runOpenCodePluginScratch(attempt, stdinText, env, tmpVault, opts);
      }
      if (!r || r.error) {
        reasons.push(`${attempt.event} scratch run failed: ${r && r.error ? cliLib.errorText(r.error) : 'no result'}`);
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
      reasons.push(`${attempt.event} scratch run failed: ${cliLib.errorText(err)}`);
    } finally {
      fs.rmSync(tmpVault, { recursive: true, force: true });
    }
  }
  if (harness === 'opencode' && !injected) {
    const post = usable.find((a) => a.event === 'post-edit' && a.pluginFile);
    if (post) reasons.push(...verifyOpenCodeSurfacing(post, opts));
  }
  return { harness, ran: true, ok: reasons.length === 0, reasons };
}

const WRITERS = {
  claude: writeClaudeHooks,
  agy: writeAgyHooks,
  opencode: writeOpenCodePlugin,
};

function installAgentHooks(opts = {}) {
  const check = Boolean(opts.check);
  // lib parseHarnessList: null/undefined -> null (detect presence); any
  // other input with nothing valid left -> [] (select nothing). A bogus
  // --harness therefore skips every harness instead of installing all.
  const forced = opts.harnesses !== undefined ? harnessLib.parseHarnessList(opts.harnesses) : null;
  const results = [];

  for (const harness of harnessLib.HARNESS_NAMES) {
    let result;
    if (forced !== null && !forced.includes(harness)) {
      result = { harness, status: 'skip', file: null, reasons: ['not selected by --harness'], changed: false };
    } else if (forced === null && !harnessPresent(harness, opts)) {
      result = { harness, status: 'skip', file: null, reasons: ['not installed'], changed: false };
    } else {
      try {
        result = WRITERS[harness]({ ...opts, check });
      } catch (err) {
        result = {
          harness, status: 'fail', file: null, changed: false,
          reasons: [cliLib.errorText(err)],
        };
      }
      if (check && (result.status === 'ok' || result.status === 'drift')) {
        try {
          const scratch = verifyInstalledHookOnScratch(harness, opts);
          result.scratch = scratch;
          if (scratch.ran && !scratch.ok) {
            result = { ...result, status: 'fail', reasons: [...(result.reasons || []), ...scratch.reasons] };
          }
        } catch (err) {
          result = {
            ...result, status: 'fail',
            reasons: [...(result.reasons || []), `scratch verification failed: ${cliLib.errorText(err)}`],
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

module.exports = {
  buildHookCommand,
  findGitBashExe,
  writeClaudeHooks,
  writeAgyHooks,
  writeOpenCodePlugin,
  buildOpenCodePlugin,
  parseBakedPaths,
  installAgentHooks,
};
