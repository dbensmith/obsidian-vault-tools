#!/usr/bin/env node
'use strict';
// Batch helper executed by `op run` (see scripts/lib/secrets.cjs): `op run`
// injects the resolved values into this process's environment, and this
// helper prints them as one JSON object on stdout for the parent process to
// parse in memory. The JSON (which contains secret values) is only ever
// written to the pipe back to the parent; it is never logged to a file or
// terminal by this helper, and the parent never prints it.
//
// Usage: node secrets-batch-helper.cjs <ENV_NAME> [<ENV_NAME> ...]

const { parseArgs, errorText } = require('./cli.cjs');
const { NAME_RE } = require('./secrets.cjs');

function collect(names, env = process.env) {
  const out = {};
  for (const name of names) {
    const value = env[name];
    out[name] = value === undefined || value === null || value === '' ? null : String(value);
  }
  return out;
}

function usage() {
  return 'Usage: node secrets-batch-helper.cjs <ENV_NAME> [<ENV_NAME> ...]\n'
    + 'Prints a JSON object of the named environment variables (null when unset).';
}

if (require.main === module) {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`secrets-batch-helper: ${errorText(err)}\n`);
    process.exitCode = 2;
  }
  if (parsed) {
    if (parsed.flags.help) {
      process.stdout.write(`${usage()}\n`);
    } else if (parsed.rest.length === 0) {
      process.stderr.write('secrets-batch-helper: at least one environment variable name is required\n');
      process.exitCode = 2;
    } else if (!parsed.rest.every((a) => NAME_RE.test(a))) {
      process.stderr.write('secrets-batch-helper: names must match [A-Za-z_][A-Za-z0-9_]*\n');
      process.exitCode = 2;
    } else {
      process.stdout.write(`${JSON.stringify(collect(parsed.rest))}\n`);
    }
  }
}

module.exports = { collect };
