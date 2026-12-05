'use strict';

/*
 * File checkpoints. A checkpoint snapshots the current content of changed and
 * untracked files (not the whole repo) before a write action. Restore writes
 * those contents back and leaves unrelated files alone.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MAX_FILES = 80;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_CHECKPOINTS = 40;

function pruneOld(workspace) {
  try {
    const dir = checkpointDir(workspace);
    const files = fs.readdirSync(dir)
      .filter((n) => /^cp-.*\.json$/.test(n))
      .map((n) => ({ name: n, full: path.join(dir, n), mtime: fs.statSync(path.join(dir, n)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(MAX_CHECKPOINTS)) {
      try { fs.rmSync(old.full, { force: true }); } catch {}
    }
  } catch {}
}

function checkpointDir(workspace) {
  return path.join(workspace, '.harness', 'checkpoints');
}

function git(workspace, args) {
  return execFileSync('git', args, {
    cwd: workspace,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function currentFiles(workspace) {
  let status = '';
  try { status = git(workspace, ['status', '--porcelain']); } catch { return null; }
  const out = [];
  for (const line of status.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const p = line.slice(3).trim();
    const arrow = p.indexOf(' -> ');
    const rel = (arrow >= 0 ? p.slice(arrow + 4) : p).replace(/^"|"$/g, '');
    if (!rel || rel.startsWith('.harness/') || rel.includes('/node_modules/') || rel.startsWith('node_modules/')) continue;
    out.push(rel);
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

function create(workspace, label = '', requestedFiles = null) {
  const files = Array.isArray(requestedFiles) && requestedFiles.length
    ? requestedFiles.map((f) => String(f).replace(/\\/g, '/')).filter(Boolean).slice(0, MAX_FILES)
    : currentFiles(workspace);
  if (!files) return { ok: false, code: 'not_git', error: 'checkpoint needs a git worktree' };
  const id = 'cp-' + Date.now().toString(36) + '-' + Math.random().toString(16).slice(2, 8);
  const entries = [];
  let bytes = 0;
  for (const rel of files) {
    const abs = path.resolve(workspace, rel);
    const inside = path.relative(workspace, abs);
    if (inside.startsWith('..') || path.isAbsolute(inside)) continue;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      const text = fs.readFileSync(abs, 'utf8');
      bytes += Buffer.byteLength(text);
      if (bytes > MAX_BYTES) break;
      entries.push({ path: rel, text });
    } catch {
      entries.push({ path: rel, missing: true });
    }
  }
  const record = {
    version: 1,
    id,
    label: String(label || '').slice(0, 200),
    at: new Date().toISOString(),
    files: entries,
  };
  fs.mkdirSync(checkpointDir(workspace), { recursive: true });
  fs.writeFileSync(path.join(checkpointDir(workspace), id + '.json'), JSON.stringify(record, null, 2));
  pruneOld(workspace);
  return { ok: true, data: { id, label: record.label, files: entries.length, at: record.at } };
}

function diff(workspace, id) {
  const file = path.join(checkpointDir(workspace), String(id || '') + '.json');
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    return { ok: false, code: 'not_found', error: 'checkpoint not found: ' + id };
  }
  const diffs = [];
  for (const item of record.files || []) {
    const abs = path.resolve(workspace, item.path);
    const inside = path.relative(workspace, abs);
    if (inside.startsWith('..') || path.isAbsolute(inside)) continue;
    let cur = null;
    try { cur = fs.readFileSync(abs, 'utf8'); } catch {}
    if (item.missing && cur == null) continue;
    if (!item.missing && cur === item.text) continue;
    const status = item.missing ? 'created_since' : (cur == null ? 'deleted_since' : 'modified_since');
    const beforeLines = item.text ? item.text.split('\n').length : 0;
    const afterLines = cur != null ? cur.split('\n').length : 0;
    diffs.push({ path: item.path, status, beforeLines, afterLines, deltaLines: afterLines - beforeLines });
  }
  return { ok: true, data: { id: record.id, label: record.label, at: record.at, changed: diffs } };
}

function list(workspace) {
  let entries = [];
  try { entries = fs.readdirSync(checkpointDir(workspace)); } catch { return { ok: true, data: { checkpoints: [] } }; }
  const checkpoints = [];
  for (const name of entries.filter((n) => /^cp-.*\.json$/.test(n))) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(checkpointDir(workspace), name), 'utf8'));
      checkpoints.push({ id: rec.id, label: rec.label, at: rec.at, files: (rec.files || []).length });
    } catch {}
  }
  checkpoints.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return { ok: true, data: { checkpoints: checkpoints.slice(0, 20) } };
}

function restore(workspace, id) {
  const file = path.join(checkpointDir(workspace), String(id || '') + '.json');
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    return { ok: false, code: 'not_found', error: 'checkpoint not found: ' + id };
  }
  if (!record || !Array.isArray(record.files)) {
    return { ok: false, code: 'invalid_args', error: 'checkpoint has no files' };
  }
  const restored = [];
  for (const item of record.files) {
    const abs = path.resolve(workspace, item.path);
    const inside = path.relative(workspace, abs);
    if (inside.startsWith('..') || path.isAbsolute(inside)) continue;
    try {
      if (item.missing) {
        fs.rmSync(abs, { force: true });
        restored.push(item.path);
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, item.text);
        restored.push(item.path);
      }
    } catch {}
  }
  return { ok: true, data: { id: record.id, restored } };
}

module.exports = { create, list, restore, diff, checkpointDir };
