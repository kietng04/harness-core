'use strict';

/*
 * Path-scoped project rules and learned failure memory.
 *
 * .harness/rules/*.md
 * ---
 * globs: ["src/generators/**", "*.ts"]
 * priority: 10
 * ---
 * Rule text...
 *
 * .harness/memory/failures.jsonl records verified failure → fix pairs. Memory is
 * only injected for the same module/path and is capped like instructions.
 */

const fs = require('fs');
const path = require('path');

const MAX_RULE_BYTES = 12000;
const MAX_MEMORY_LINES = 5000;

function rel(workspace, abs) {
  const r = path.relative(workspace, abs).split(path.sep).join('/');
  return r.startsWith('..') ? abs : r;
}

function parseFrontmatter(text) {
  const raw = String(text || '');
  if (!raw.startsWith('---\n')) return { data: {}, body: raw };
  const end = raw.indexOf('\n---', 4);
  if (end < 0) return { data: {}, body: raw };
  const head = raw.slice(4, end).split(/\r?\n/);
  const data = {};
  for (const line of head) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    if (value.startsWith('[') && value.endsWith(']')) {
      value = value.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    } else {
      value = value.replace(/^["']|["']$/g, '');
    }
    data[key] = value;
  }
  return { data, body: raw.slice(end + 4).replace(/^\n/, '') };
}

function globToRe(glob) {
  const g = String(glob).replace(/\\/g, '/');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*';
    } else if (c === '?') re += '.';
    else re += c.replace(/[.+^${}()|[\]]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

function ruleFiles(workspace) {
  const dir = path.join(workspace, '.harness', 'rules');
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.filter((e) => e.isFile() && /\.md$/i.test(e.name))
    .map((e) => path.join(dir, e.name));
}

function loadRules(workspace, paths = []) {
  const wanted = paths.map((p) => String(p).replace(/\\/g, '/'));
  const out = [];
  for (const file of ruleFiles(workspace)) {
    let text = '';
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_RULE_BYTES) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch { continue; }
    const { data, body } = parseFrontmatter(text);
    const globs = Array.isArray(data.globs) ? data.globs : (data.globs ? [data.globs] : ['**']);
    const re = globs.map(globToRe);
    const matched = !wanted.length || wanted.some((p) => re.some((r) => r.test(p) || r.test(path.basename(p))));
    if (!matched) continue;
    out.push({
      file: rel(workspace, file),
      priority: Number(data.priority) || 0,
      text: body.trim(),
    });
  }
  return out.sort((a, b) => b.priority - a.priority || a.file.localeCompare(b.file));
}

function memoryPath(workspace) {
  return path.join(workspace, '.harness', 'memory', 'failures.jsonl');
}

function recordFailure(workspace, entry = {}) {
  const record = {
    at: new Date().toISOString(),
    module: String(entry.module || '').slice(0, 200),
    path: String(entry.path || '').replace(/\\/g, '/').slice(0, 300),
    assertion: String(entry.assertion || '').slice(0, 800),
    fix: String(entry.fix || '').slice(0, 800),
    command: String(entry.command || '').slice(0, 300),
  };
  if (!record.assertion && !record.path) return null;
  const file = memoryPath(workspace);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : [];
    // Deduplicate identical (path, assertion, fix) pairs so memory stays clean
    const dupIdx = lines.findIndex((raw) => {
      try {
        const it = JSON.parse(raw);
        return it.path === record.path && it.assertion === record.assertion && it.fix === record.fix;
      } catch { return false; }
    });
    if (dupIdx >= 0) lines.splice(dupIdx, 1);
    lines.push(JSON.stringify(record));
    if (lines.length > MAX_MEMORY_LINES) lines.splice(0, lines.length - MAX_MEMORY_LINES);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return record;
  } catch {
    return null;
  }
}

function loadMemory(workspace, query = {}) {
  const file = memoryPath(workspace);
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean); } catch { return []; }
  const needles = [];
  if (Array.isArray(query.paths)) {
    for (const p of query.paths) if (p) needles.push(String(p).toLowerCase());
  }
  for (const field of [query.path, query.module, query.query]) {
    if (field) needles.push(String(field).toLowerCase());
  }
  const tokens = new Set();
  for (const n of needles) {
    for (const t of n.split(/[^a-z0-9_.-]+/).filter((x) => x.length >= 3)) tokens.add(t);
  }
  const scored = [];
  const slice = lines.slice(-400);
  for (let i = slice.length - 1; i >= 0; i--) {
    let item;
    try { item = JSON.parse(slice[i]); } catch { continue; }
    const hay = [item.path, item.module, item.assertion, item.command].join(' ').toLowerCase();
    let score = 0;
    if (!needles.length) {
      score = 1;
    } else {
      for (const n of needles) {
        if (hay.includes(n)) score += 10;
      }
      for (const t of tokens) {
        if (hay.includes(t)) score += 2;
      }
    }
    if (score > 0) scored.push({ item, score, recency: i });
  }
  scored.sort((a, b) => b.score - a.score || b.recency - a.recency);
  return scored.slice(0, 5).map((s) => s.item);
}

function promptBlock(workspace, paths = []) {
  const rules = loadRules(workspace, paths);
  const memory = loadMemory(workspace, { paths, path: paths[0] || '' });
  const parts = [];
  if (rules.length) {
    parts.push('PATH RULES (loaded for this change)');
    for (const r of rules.slice(0, 5)) parts.push('--- ' + r.file + ' ---\n' + r.text);
  }
  if (memory.length) {
    parts.push('LEARNED FAILURES (same path/module)');
    for (const m of memory) {
      parts.push('- ' + (m.path || m.module || '?') + ': ' + (m.assertion || '') + ' -> ' + (m.fix || ''));
    }
  }
  const text = parts.join('\n\n');
  return text.length > 3000 ? text.slice(0, 3000) + '\n…' : text;
}

module.exports = {
  parseFrontmatter,
  loadRules,
  recordFailure,
  loadMemory,
  promptBlock,
  memoryPath,
};
