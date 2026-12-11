'use strict';
// Shared CLI plumbing for the strict-flag entrypoints (config-init,
// config-check, pii-guard, ruleset, check, lint-then-sync): one argv parser
// that REJECTS unknown flags, one stdin reader, one error-to-string, one
// logger factory, one main() boilerplate, and one status-line formatter
// whose counters are scoped to a reporter instance -- never module globals
// (SETUP-13). The linters' lenient passthrough parsers are deliberately NOT
// consolidated here (CORE-6): they accept unknown flags by design.
const { errorText } = require('./fs.cjs');

// Parse/usage failures. runMain maps these to the usage exit code (2);
// every other error maps to its errorExit option.
class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.isUsageError = true;
    this.exitCode = 2;
  }
}

function camelCase(flagName) {
  return String(flagName).replace(/^--?/, '').replace(/-([a-zA-Z0-9])/g, (_, c) => c.toUpperCase());
}

function normalizeFlag(flag) {
  const s = String(flag);
  return s.startsWith('-') ? s : `--${s}`;
}

// parseArgs(argv, spec) where spec is:
//   booleans:  ['--force', '--dry-run', ...]   (dashes optional)
//   values:    ['--from-json', ...]           (--x v and --x=v; empty is an error)
//   multis:    ['--harness', ...]             (like values, but repeated
//                                              occurrences accumulate in order)
//   commands:  ['apply', 'check']             (first positional, validated)
//   restAfter: '--checker'                    (everything after goes to rest verbatim)
// --help/-h is always a boolean (flags.help). '--' ends flag parsing.
// Returns { flags, values, command, rest }: flags default false, values
// default null (multi values default to []), positionals (other than a
// validated command) collect in rest. Unknown options, missing values,
// unknown commands, and (with commands) extra positionals throw UsageError.
function parseArgs(argv = [], spec = {}) {
  const args = Array.from(argv || [], String);
  const boolByFlag = new Map();
  const flags = {};
  for (const raw of spec.booleans || []) {
    const flag = normalizeFlag(raw);
    boolByFlag.set(flag, camelCase(flag));
    flags[camelCase(flag)] = false;
  }
  if (!boolByFlag.has('--help')) {
    boolByFlag.set('--help', 'help');
    flags.help = false;
  }
  const valByFlag = new Map();
  const values = {};
  for (const raw of spec.values || []) {
    const flag = normalizeFlag(raw);
    valByFlag.set(flag, camelCase(flag));
    values[camelCase(flag)] = null;
  }
  const multiByFlag = new Map();
  for (const raw of spec.multis || []) {
    const flag = normalizeFlag(raw);
    multiByFlag.set(flag, camelCase(flag));
    values[camelCase(flag)] = [];
  }
  const commands = Array.isArray(spec.commands) && spec.commands.length ? spec.commands : null;
  const restAfter = spec.restAfter || null;

  const rest = [];
  let command = null;
  let onlyRest = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (onlyRest) { rest.push(a); continue; }
    if (restAfter && a === restAfter) { rest.push(...args.slice(i + 1)); break; }
    if (a === '--') { onlyRest = true; continue; }
    if (a === '--help' || a === '-h') { flags.help = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const namePart = eq === -1 ? a : a.slice(0, eq);
      if (boolByFlag.has(namePart)) {
        if (eq !== -1) throw new UsageError(`${namePart} does not take a value`);
        flags[boolByFlag.get(namePart)] = true;
        continue;
      }
      if (valByFlag.has(namePart) || multiByFlag.has(namePart)) {
        let v;
        if (eq !== -1) v = a.slice(eq + 1);
        else if (i + 1 < args.length) v = args[++i];
        else throw new UsageError(`${namePart} requires a value`);
        if (v === '') throw new UsageError(`${namePart} requires a value`);
        if (multiByFlag.has(namePart)) values[multiByFlag.get(namePart)].push(v);
        else values[valByFlag.get(namePart)] = v;
        continue;
      }
      throw new UsageError(`unknown option: ${a}`);
    }
    if (a.startsWith('-') && a !== '-') throw new UsageError(`unknown option: ${a}`);
    if (commands) {
      if (command === null) {
        if (!commands.includes(a)) {
          throw new UsageError(`unknown command: ${a} (expected ${commands.join(' or ')})`);
        }
        command = a;
      } else {
        throw new UsageError(`unexpected argument: ${a}`);
      }
    } else {
      rest.push(a);
    }
  }
  return { flags, values, command, rest };
}

// All of stdin as text; '' when stdin is a TTY (the agent-hook fast path).
function readStdin(stream = process.stdin) {
  return (async () => {
    if (!stream || stream.isTTY) return '';
    const chunks = [];
    for await (const c of stream) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c), 'utf8'));
    }
    return Buffer.concat(chunks).toString('utf8');
  })();
}

// errorText is defined in lib/fs.cjs (imported above, re-exported below) so
// every lib module shares the one implementation without import cycles.

// Logger factory (lint-then-sync makeLogger semantics): error/warn fall
// back to the info function when not supplied separately. { quiet: true }
// silences log/warn but never error.
function createLogger(opts = {}) {
  const info = typeof opts.log === 'function' ? opts.log : (m) => console.log(m);
  const errorFn = typeof opts.error === 'function' ? opts.error : info;
  const warnFn = typeof opts.warn === 'function' ? opts.warn : info;
  const quiet = opts.quiet === true;
  const noop = () => {};
  return {
    log: quiet ? noop : (m) => info(String(m)),
    warn: quiet ? noop : (m) => warnFn(String(m)),
    error: (m) => errorFn(String(m)),
  };
}

const STEP_LABELS = {
  ok: 'ok     ',
  changed: 'changed',
  drift: 'DRIFT  ',
  skip: 'skip   ',
  fail: 'FAILED ',
};

// The one check/apply status line: `[ok     ] name — detail` (exact padding
// setup/ruleset already print). Canonical statuses only: ok, changed,
// drift, skip, fail. Callers translate their own vocabularies first
// (skipped -> skip, unchanged -> ok).
function formatStep(name, status, detail = '') {
  const label = STEP_LABELS[status];
  if (!label) throw new Error(`unknown step status: ${status}`);
  const d = detail === null || detail === undefined ? '' : String(detail);
  return `[${label}] ${name}${d ? ` — ${d}` : ''}`;
}

// Step reporter with counters scoped to this instance (resettable between
// runs; the setup-machine module globals this replaces were neither).
function createReporter(opts = {}) {
  const logFn = typeof opts.log === 'function' ? opts.log : (m) => console.log(m);
  const counts = { ok: 0, changed: 0, drift: 0, skip: 0, fail: 0 };
  return {
    step(name, status, detail = '') {
      const line = formatStep(name, status, detail);
      counts[status] += 1;
      logFn(line);
      return line;
    },
    reset() {
      for (const k of Object.keys(counts)) counts[k] = 0;
    },
    counts() {
      return { ...counts };
    },
  };
}

function normalizeExitCode(code) {
  return typeof code === 'number' && Number.isFinite(code) ? Math.trunc(code) : 0;
}

// main() boilerplate: run fn(argv, ctx) and map the outcome to an exit
// code. A numeric return is the code (undefined -> 0); a UsageError prints
// message (+ opts.usage when given) and yields opts.usageExit (default 2);
// any other throw prints the error and yields opts.errorExit (default 1 --
// CLIs whose contract is 2 on runtime errors, e.g. pii-guard/ruleset, pass
// { errorExit: 2 }). Async fn results are awaited. runMain itself never
// sets process.exitCode and never calls process.exit: the caller assigns
// the returned code (`process.exitCode = await runMain(main)`), so tests
// can call it without poisoning the test process.
function runMain(fn, opts = {}) {
  if (typeof fn !== 'function') throw new TypeError('runMain requires a function');
  const argv = opts.argv !== undefined ? opts.argv : process.argv.slice(2);
  const log = typeof opts.log === 'function' ? opts.log : (m) => console.log(m);
  const errorLog = typeof opts.errorLog === 'function' ? opts.errorLog : (m) => console.error(m);
  const logger = opts.logger || createLogger({
    log: typeof opts.log === 'function' ? opts.log : undefined,
    error: typeof opts.errorLog === 'function' ? opts.errorLog : undefined,
    quiet: opts.quiet,
  });
  const ctx = { argv, log, errorLog, logger };
  const fail = (err) => {
    if (err && (err instanceof UsageError || err.isUsageError)) {
      const usageText = typeof opts.usage === 'function' ? opts.usage() : opts.usage;
      errorLog(usageText ? `${errorText(err)}\n${usageText}` : errorText(err));
      return opts.usageExit !== undefined ? opts.usageExit : 2;
    }
    errorLog(errorText(err));
    return opts.errorExit !== undefined ? opts.errorExit : 1;
  };
  try {
    const result = fn(argv, ctx);
    if (result && typeof result.then === 'function') {
      return result.then(normalizeExitCode, fail);
    }
    return normalizeExitCode(result);
  } catch (err) {
    return fail(err);
  }
}

module.exports = {
  parseArgs,
  UsageError,
  readStdin,
  errorText,
  createLogger,
  formatStep,
  createReporter,
  runMain,
};
