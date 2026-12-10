'use strict';
// Minimal stand-in for the Obsidian Linter plugin bundle, used ONLY by tests
// (the real bundle lives in each vault's .obsidian/plugins/obsidian-linter/).
// It implements the plugin surface lint.cjs calls: loadSettings (via the stub
// Plugin.loadData), isMarkdownFile, shouldIgnoreFile (filesToIgnore from
// data.json), and runLinterFile. runLinterFile strips trailing whitespace and
// ensures YAML frontmatter with title/created/updated, calling vault.modify
// only when the content actually changes (like the real plugin).
const { Plugin } = require('obsidian');

function nowStamp() {
  return `${new Date().toISOString().slice(0, 19)}+00:00`;
}

class FakeLinterPlugin extends Plugin {
  async loadSettings() {
    try {
      this.settings = await this.loadData();
    } catch {
      this.settings = {};
    }
    if (!this.settings || typeof this.settings !== 'object') this.settings = {};
  }

  isMarkdownFile(file) {
    return Boolean(file) && String(file.extension || '').toLowerCase() === 'md';
  }

  shouldIgnoreFile(file) {
    const rules = (this.settings && this.settings.filesToIgnore) || [];
    for (const rule of rules) {
      if (!rule || !rule.match) continue;
      try {
        if (new RegExp(rule.match, rule.flags || '').test(file.path)) return true;
      } catch { /* ignore a bad fixture rule */ }
    }
    return false;
  }

  async runLinterFile(file) {
    const original = await this.app.vault.read(file);
    let content = original.split('\n').map((line) => line.replace(/[ \t]+$/, '')).join('\n');

    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    const h1 = content.match(/^#\s+(.+?)\s*$/m);
    const title = (h1 && h1[1].trim()) || file.basename || 'Untitled';
    if (!fmMatch) {
      const stamp = nowStamp();
      content = `---\ntitle: ${title}\ncreated: "${stamp}"\nupdated: "${stamp}"\n---\n\n${content.replace(/^\n+/, '')}`;
    } else {
      const fm = fmMatch[1];
      const additions = [];
      if (!/^title:/m.test(fm)) additions.push(`title: ${title}`);
      if (!/^created:/m.test(fm)) additions.push(`created: "${nowStamp()}"`);
      if (!/^updated:/m.test(fm)) additions.push(`updated: "${nowStamp()}"`);
      if (additions.length > 0) {
        const body = content.slice(fmMatch[0].length);
        content = `---\n${fm}\n${additions.join('\n')}\n---\n${body.startsWith('\n') ? '' : '\n'}${body}`;
      }
    }

    if (content !== original) await this.app.vault.modify(file, content);
  }
}

module.exports = FakeLinterPlugin;
module.exports.default = FakeLinterPlugin;
