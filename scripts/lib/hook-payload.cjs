'use strict';
// Hook payload normalisation (hooks-2): every agent harness's stdin
// payload -> { filePaths: string[], cwd: string }, plus the linter's
// single-file extraction. Node builtins only (plus lib/harnesses.cjs),
// so the agent-hook fast path stays cheap.
//
// Canonical signature: normalizePayload(payload, harness, event) with
// positional harness/event strings, exactly as agent-hook.cjs has always
// called it. A missing/empty harness defaults to 'claude' via
// lib/harnesses normalizeHarnessOrClaude; an unknown harness name
// throws (runHook catches it and exits 0, per the hook contract).
//
// The generated OpenCode plugin is the deliberate exception: it is
// written into the user's OpenCode config dir and cannot import this
// repo's lib/, so its extraction helpers live verbatim in
// scripts/hooks/opencode-plugin.tmpl.js. The behaviour tests in
// scripts/hooks/writers.test.cjs are the drift guard between the
// template and the opencode branch below.
const { normalizeHarnessOrClaude, normalizeEventName } = require('./harnesses.cjs');

function asObject(v) {
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

function firstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim() !== '') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function cwdFrom(obj) {
  const o = asObject(obj);
  const direct = firstString(o.cwd, o.currentWorkingDirectory, o.current_working_directory);
  if (direct) return direct;
  const lists = [o.workspacePaths, o.workspace_paths, o.workspacePath, o.workspace_path];
  for (const list of lists) {
    if (Array.isArray(list) && list.length) {
      const first = firstString(list[0]);
      if (first) return first;
    } else {
      const single = firstString(list);
      if (single) return single;
    }
  }
  return '';
}

function normalizePayload(payload, harness, event) {
  const h = normalizeHarnessOrClaude(harness);
  const ev = normalizeEventName(event);

  const p = asObject(payload);
  const filePaths = [];
  const addPath = (v) => {
    const s = firstString(v);
    if (s && !filePaths.includes(s)) filePaths.push(s);
  };
  let cwd = '';

  if (h === 'opencode') {
    // The generated OpenCode plugin passes { filePaths, cwd } directly.
    const directPaths = Array.isArray(p.filePaths) ? p.filePaths : (p.filePaths ? [p.filePaths] : []);
    for (const v of directPaths) addPath(v);
    addPath(p.filePath);
    addPath(p.path);
    cwd = cwdFrom(p);
  } else if (h === 'agy') {
    if (ev !== 'stop') {
      const toolCall = asObject(p.toolCall || p.tool_call || {});
      const err = p.error !== undefined ? p.error : toolCall.error;
      const hasError = typeof err === 'string' ? err.trim() !== '' : Boolean(err);
      const rawName = firstString(toolCall.name, toolCall.toolName, toolCall.tool_name, p.toolName, p.tool_name, p.name);
      const baseName = rawName.toLowerCase().split(/[\s.:]+/).filter(Boolean).pop() || '';
      const eligible = !baseName || ['write_file', 'edit_file', 'write', 'edit'].includes(baseName);
      const args = asObject(toolCall.args || toolCall.arguments || p.args || p.arguments || {});
      if (!hasError && eligible) {
        addPath(firstString(
          args.Path, args.path, args.filePath, args.file_path, args.file, args.target_file, args.targetFile,
          toolCall.Path, toolCall.path, toolCall.filePath, toolCall.file_path,
        ));
      }
    }
    cwd = cwdFrom(p) || cwdFrom(p.toolCall || p.tool_call || {});
  } else {
    // Claude Code. `TargetFile` stays in the field list so every shape
    // the linter's --hook mode accepted before (hooks-2) still works.
    if (ev !== 'stop') {
      const ti = asObject(p.tool_input || p.toolInput || {});
      addPath(firstString(ti.file_path, ti.filePath, ti.path, ti.Path, ti.TargetFile, p.file_path));
      if (filePaths.length === 0) {
        // Generic fallbacks: agy-shaped and direct OpenCode-shaped payloads.
        const toolCall = asObject(p.toolCall || p.tool_call || {});
        const args = asObject(toolCall.args || toolCall.arguments || {});
        addPath(firstString(args.Path, args.path, args.filePath, args.file_path, toolCall.Path, toolCall.path));
        const directPaths = Array.isArray(p.filePaths) ? p.filePaths : (p.filePaths ? [p.filePaths] : []);
        for (const v of directPaths) addPath(v);
      }
    }
    cwd = cwdFrom(p);
  }

  if (ev === 'stop') return { filePaths: [], cwd };
  return { filePaths, cwd };
}

// The one stdin-JSON parse for hook entrypoints (both linters' --hook
// mode and agent-hook.cjs): blank, malformed, or non-object input yields
// {} so callers can read .cwd / .filePaths unconditionally. A payload
// that parses to an object is returned as-is.
function parseHookPayloadText(text) {
  if (typeof text !== 'string' || !text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

// All file paths of a (Claude-shaped) payload, for the linters' --hook
// mode. normalizePayload's claude branch picks one view (tool_input over
// toolInput, first non-empty field, direct filePaths only as a fallback),
// so a payload carrying distinct paths under both tool_input and
// toolInput — or direct filePaths alongside tool_input — needs the views
// merged here: the claude view, the swapped-toolInput view when both keys
// are present, then the direct filePaths. Order is first-seen; duplicates
// collapse.
function extractHookFilePaths(payload) {
  const p = asObject(payload);
  const out = [];
  const addAll = (list) => {
    for (const v of list || []) {
      const s = String(v).trim();
      if (s && !out.includes(s)) out.push(s);
    }
  };
  addAll(normalizePayload(p, 'claude', 'post-edit').filePaths);
  if (p.tool_input && p.toolInput) {
    addAll(normalizePayload({ ...p, tool_input: p.toolInput }, 'claude', 'post-edit').filePaths);
  }
  const direct = Array.isArray(p.filePaths) ? p.filePaths : (p.filePaths ? [p.filePaths] : []);
  addAll(direct);
  return out;
}

module.exports = {
  normalizePayload,
  cwdFrom,
  parseHookPayloadText,
  extractHookFilePaths,
};
