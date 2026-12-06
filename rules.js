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
const { redactSecrets } = require('./policy');

const MAX_RULE_BYTES = 12000;
const MAX_MEMORY_LINES = 5000;

function scrubText(text) {
  return redactSecrets(text);
}

function rel(workspace, abs) {
  const r = path.relative(workspace, abs).split(path.sep).join('/');
  return r.startsWith('..') ? abs : r;
}

function splitInlineList(inner) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === '\\' && i + 1 < inner.length) { cur += inner[++i]; continue; }
      if (ch === quote) quote = '';
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ',') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseFrontmatter(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!raw.startsWith('---\n')) return { data: {}, body: raw };
  const end = raw.indexOf('\n---', 4);
  if (end < 0) return { data: {}, body: raw };
  const head = raw.slice(4, end).split('\n');
  const data = {};
  let currentListKey = null;
  for (const line of head) {
    const listItem = /^\s*-\s+(.+)$/.exec(line);
    if (listItem && currentListKey) {
      if (!Array.isArray(data[currentListKey])) data[currentListKey] = [];
      const cleaned = listItem[1].trim().replace(/^["']|["']$/g, '');
      if (cleaned) data[currentListKey].push(cleaned);
      continue;
    }
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) { currentListKey = null; continue; }
    const key = m[1];
    const value = m[2].trim();
    if (!value) {
      data[key] = [];
      currentListKey = key;
    } else if (value.startsWith('[') && value.endsWith(']')) {
      data[key] = splitInlineList(value.slice(1, -1));
      currentListKey = null;
    } else {
      data[key] = value.replace(/^["']|["']$/g, '');
      currentListKey = null;
    }
  }
  return { data, body: raw.slice(end + 4).replace(/^\n+/, '') };
}

function expandRuleBraces(pattern, max = 32) {
  const out = [];
  const queue = [String(pattern || '')];
  while (queue.length && out.length < max) {
    const cur = queue.shift();
    const m = /\{([^{}]+)\}/.exec(cur);
    if (!m) { out.push(cur); continue; }
    for (const part of m[1].split(',')) {
      if (out.length + queue.length >= max * 2) break;
      queue.push(cur.slice(0, m.index) + part + cur.slice(m.index + m[0].length));
    }
  }
  return out.length ? out : [pattern];
}

function globToRe(glob) {
  const variants = expandRuleBraces(String(glob).replace(/\\/g, '/').replace(/^\.\//, ''));
  const res = [];
  let hasSlash = false;
  for (const g of variants) {
    if (g.includes('/')) hasSlash = true;
    let re = '';
    for (let i = 0; i < g.length; i++) {
      const c = g[i];
      if (c === '*') {
        if (g[i + 1] === '*') {
          if (g[i + 2] === '/') {
            re += '(?:.*/)?';
            i += 2;
          } else {
            re += '.*';
            i += 1;
          }
        } else {
          re += '[^/]*';
        }
      } else if (c === '?') {
        re += '[^/]';
      } else {
        re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      }
    }
    res.push(new RegExp('^' + re + '$'));
  }
  return { res, hasSlash };
}

function ruleFiles(workspace) {
  const rootDir = path.join(workspace, '.harness', 'rules');
  const out = [];
  const walkRules = (dir, depth = 0) => {
    if (depth > 3) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walkRules(full, depth + 1);
      else if (e.isFile() && /\.md$/i.test(e.name)) out.push(full);
    }
  };
  walkRules(rootDir);
  return out;
}

function isGlobalGlobList(globs) {
  return globs.some((g) => g === '**' || g === '*' || g === '**/*');
}

function loadRules(workspace, paths = []) {
  const wanted = (Array.isArray(paths) ? paths : []).map((p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
  const out = [];
  for (const file of ruleFiles(workspace)) {
    let text = '';
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_RULE_BYTES) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch { continue; }
    const { data, body } = parseFrontmatter(text);
    const globs = Array.isArray(data.globs)
      ? (data.globs.length ? data.globs : ['**'])
      : (data.globs ? [data.globs] : ['**']);
    let matched = false;
    if (!wanted.length) {
      matched = isGlobalGlobList(globs);
    } else {
      const compiled = globs.map(globToRe);
      matched = wanted.some((p) => {
        const base = path.basename(p);
        return compiled.some(({ res, hasSlash }) =>
          res.some((r) => r.test(p) || (!hasSlash && r.test(base)))
        );
      });
    }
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

function normalizeAssertionKey(assertion) {
  return String(assertion || '')
    .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\b/g, '<ts>')
    .replace(/\/runs\/[a-z0-9_-]+/gi, '/runs/<id>')
    .trim();
}

function recordFailure(workspace, entry = {}) {
  const record = {
    at: new Date().toISOString(),
    module: scrubText(String(entry.module || '')).slice(0, 200),
    path: String(entry.path || '').replace(/\\/g, '/').slice(0, 300),
    assertion: scrubText(String(entry.assertion || '')).slice(0, 800),
    fix: scrubText(String(entry.fix || '')).slice(0, 800),
    command: scrubText(String(entry.command || '')).slice(0, 300),
  };
  if (!record.assertion && !record.path) return null;
  const file = memoryPath(workspace);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : [];
    const recAssertKey = normalizeAssertionKey(record.assertion);
    // Deduplicate identical (path, normalized assertion, fix) pairs so memory stays clean
    const dupIdx = lines.findIndex((raw) => {
      try {
        const it = JSON.parse(raw);
        return it.path === record.path
          && normalizeAssertionKey(it.assertion) === recAssertKey
          && it.fix === record.fix;
      } catch { return false; }
    });
    if (dupIdx >= 0) lines.splice(dupIdx, 1);
    lines.push(JSON.stringify(record));
    if (lines.length > MAX_MEMORY_LINES) lines.splice(0, lines.length - MAX_MEMORY_LINES);
    const tmp = file + '.tmp.' + process.pid + '.' + Math.random().toString(16).slice(2, 8);
    fs.writeFileSync(tmp, lines.join('\n') + '\n');
    fs.renameSync(tmp, file);
    return record;
  } catch {
    return null;
  }
}

function loadMemory(workspace, query = {}) {
  const file = memoryPath(workspace);
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean); } catch { return []; }
  const needleSet = new Set();
  if (Array.isArray(query.paths)) {
    for (const p of query.paths) if (p) needleSet.add(String(p).toLowerCase());
  }
  for (const field of [query.path, query.module, query.query]) {
    if (field) needleSet.add(String(field).toLowerCase());
  }
  const needles = Array.from(needleSet);
  if (!needles.length && !query.all) return [];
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
  const cleanPaths = Array.isArray(paths) ? paths.filter(Boolean) : [];
  const rules = loadRules(workspace, cleanPaths);
  const memory = cleanPaths.length ? loadMemory(workspace, { paths: cleanPaths }) : [];
  let rulesText = '';
  if (rules.length) {
    const rParts = ['PATH RULES (loaded for this change)'];
    for (const r of rules.slice(0, 5)) rParts.push('--- ' + r.file + ' ---\n' + r.text);
    rulesText = rParts.join('\n\n');
    if (rulesText.length > 1800) rulesText = rulesText.slice(0, 1800) + '\n…';
  }
  let memText = '';
  if (memory.length) {
    const mParts = ['LEARNED FAILURES (same path/module)'];
    for (const m of memory) {
      mParts.push('- ' + (m.path || m.module || '?') + ': ' + (m.assertion || '') + ' -> ' + (m.fix || ''));
    }
    memText = mParts.join('\n');
    if (memText.length > 1200) memText = memText.slice(0, 1200) + '\n…';
  }
  const combined = [rulesText, memText].filter(Boolean).join('\n\n');
  return combined.length > 3000 ? combined.slice(0, 3000) + '\n…' : combined;
}

module.exports = {
  parseFrontmatter,
  loadRules,
  recordFailure,
  loadMemory,
  promptBlock,
  memoryPath,
};
