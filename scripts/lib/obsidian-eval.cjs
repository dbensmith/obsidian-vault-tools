'use strict';
// Parsing for Obsidian CLI `eval` output, which prints `=> <value>` before
// the evaluated result. One parser for obsidian-lint, setup-machine, and
// obsidian-app (SETUP-3/LINT-12).
//
// Match choice: the LAST '=> ' in the output wins. This is the setup
// report's bug finding: waitForVaultReady used indexOf (first match), so
// any '=> ' appearing before the real result made the JSON parse fail
// until timeout; obsidian-lint's lastIndexOf variant was correct. The
// anchored first-match variant in obsidian-app is deliberately not used.
function parseEvalOutput(stdout) {
  const text = String(stdout || '');
  const idx = text.lastIndexOf('=> ');
  if (idx === -1) return null;
  return text.slice(idx + 3).trim();
}

module.exports = {
  parseEvalOutput,
};
