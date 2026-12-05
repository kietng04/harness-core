'use strict';

/*
 * Search local harness run artifacts (script/output/result) across turns.
 * No network, no secrets: only text files under HARNESS_HOME/runs.
 */

const fs = require('fs');
const path = require('path');

const MAX_FILE = 2 * 1024 * 1024;
const MAX_HITS = 20;

function walk(dir, files, depth = 0) {
  if (depth > 4) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, files, depth + 1);
    else if (e.isFile() && /(?:script\.sh|output\.txt|tool-result\.json|reply\.md|session\.json)$/.test(e.name)) files.push(p);
  }
}

function redact(text) {
  return String(text || '')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{16})/g, '[REDACTED]');
}

function search(home, options = {}) {
  const query = String(options.query || options.q || '').trim();
  const needle = String(options.path || options.failure || '').trim();
  if (!query && !needle) return { ok: false, code: 'invalid_args', error: 'query or path/failure is required' };
  const roots = [path.join(home, 'runs')];
  if (options.workspace) roots.push(path.join(options.workspace, '.harness', 'runs'));
  const files = [];
  for (const root of roots) walk(root, files);
  // Sort newest-first so recent runs match immediately
  const withTime = files.map((f) => {
    let mtime = 0;
    try { mtime = fs.statSync(f).mtimeMs; } catch {}
    return { f, mtime };
  }).sort((a, b) => b.mtime - a.mtime);
  let re = null;
  if (query) {
    try {
      re = options.regex === true
        ? new RegExp(query, 'i')
        : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    } catch (e) {
      return { ok: false, code: 'invalid_args', error: 'invalid regex: ' + e.message };
    }
  }
  const lowNeedle = needle.toLowerCase();
  const hits = [];
  for (const { f: file } of withTime) {
    let text = '';
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_FILE) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch { continue; }
    if (lowNeedle && !file.toLowerCase().includes(lowNeedle) && !text.toLowerCase().includes(lowNeedle)) continue;
    if (!re) {
      hits.push({ file: path.relative(home, file), line: 1, preview: redact(text.slice(0, 300)) });
    } else {
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        hits.push({
          file: path.relative(home, file),
          line: i + 1,
          preview: redact(lines.slice(Math.max(0, i - 1), i + 2).join('\n').slice(0, 500)),
        });
        break;
      }
    }
    if (hits.length >= (Number(options.limit) || MAX_HITS)) break;
  }
  return { ok: true, data: { query, path: needle, hits, scanned: files.length } };
}

module.exports = { search, walk };
