'use strict';

/*
 * File checkpoints. A checkpoint snapshots the current content of changed and
 * untracked files (not the whole repo) before a write action. Restore writes
 * those contents back and leaves unrelated files alone.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { canonicalRoot, isInside, getIgnoreMatcher } = require('./ignore');
const { SECRET_RE, hasSecretContent } = require('./policy');

const MAX_FILES = 80;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_CHECKPOINTS = 40;
const VALID_ID_RE = /^[A-Za-z0-9_-]{1,96}$/;
const SENSITIVE_FILE_RE = /(^|\/)(?:\.env(?:\.[^/]+)?|.*\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519|ecdsa))$/i;

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + '.tmp.' + process.pid + '.' + Math.random().toString(16).slice(2, 8);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function resolveCheckpointFile(workspace, id) {
  const sid = String(id || '').trim();
  if (!VALID_ID_RE.test(sid)) return null;
  const dir = path.resolve(checkpointDir(workspace));
  const target = path.resolve(dir, sid + '.json');
  if (!isInside(dir, target)) return null;
  return target;
}

function indexPath(workspace) {
  return path.join(checkpointDir(workspace), 'index.json');
}

function writeIndex(workspace, items) {
  try {
    atomicWriteJson(indexPath(workspace), {
      version: 1,
      checkpoints: items.slice(0, MAX_CHECKPOINTS),
    });
  } catch {}
}

function safeLineCount(text) {
  if (!text) return 0;
  const parts = String(text).split(/\r?\n/);
  return parts[parts.length - 1] === '' ? parts.length - 1 : parts.length;
}

function safeWorkspacePath(canonWs, relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!rel || rel.includes('\0') || /(^|\/)\.\.(\/|$)/.test(rel)) return null;
  const abs = path.resolve(canonWs, rel);
  if (!isInside(canonWs, abs)) return null;
  // Walk existing ancestors / target to ensure no symlink escapes canonWs
  try {
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) return null;
    const real = fs.realpathSync(abs);
    if (!isInside(canonWs, real)) return null;
  } catch (err) {
    if (err && err.code !== 'ENOENT') return null;
    let cur = path.dirname(abs);
    while (isInside(canonWs, cur) && cur !== canonWs) {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink()) {
          const realDir = fs.realpathSync(cur);
          if (!isInside(canonWs, realDir)) return null;
        }
        break;
      } catch {
        cur = path.dirname(cur);
      }
    }
  }
  return { abs, rel };
}

function pruneOld(workspace) {
  try {
    const dir = checkpointDir(workspace);
    const files = fs.readdirSync(dir)
      .filter((n) => /^cp-.*\.json$/.test(n))
      .map((n) => {
        const full = path.join(dir, n);
        let mtime = 0;
        try { mtime = fs.statSync(full).mtimeMs; } catch {}
        return { name: n, full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    const kept = files.slice(0, MAX_CHECKPOINTS);
    const removedIds = new Set();
    for (const old of files.slice(MAX_CHECKPOINTS)) {
      removedIds.add(old.name.replace(/\.json$/, ''));
      try { fs.rmSync(old.full, { force: true }); } catch {}
    }
    if (removedIds.size > 0) {
      try {
        const idx = JSON.parse(fs.readFileSync(indexPath(workspace), 'utf8'));
        if (idx && Array.isArray(idx.checkpoints)) {
          writeIndex(workspace, idx.checkpoints.filter((c) => !removedIds.has(c.id)));
        }
      } catch {}
    }
    return kept;
  } catch {
    return [];
  }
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
  let top = '';
  const canonWs = canonicalRoot(workspace);
  try {
    top = canonicalRoot(git(workspace, ['rev-parse', '--show-toplevel']).trim());
    status = git(workspace, ['status', '--porcelain', '-uall', '-z', '--', '.']);
  } catch { return null; }
  const out = [];
  const seen = new Set();
  const parts = status.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i];
    if (!line || line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    const gitRel = line.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1; // skip original source path in NUL output
    }
    const abs = path.resolve(top, gitRel);
    if (!isInside(canonWs, abs)) continue;
    const rel = path.relative(canonWs, abs).replace(/\\/g, '/');
    if (!rel || rel.startsWith('.harness/') || rel.includes('/node_modules/') || rel.startsWith('node_modules/')) continue;
    if (seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

function getRevision(workspace) {
  try { return git(workspace, ['rev-parse', '--short', 'HEAD']).trim(); } catch { return ''; }
}

function create(workspace, label = '', requestedFiles = null) {
  const canonWs = canonicalRoot(workspace);
  const files = Array.isArray(requestedFiles) && requestedFiles.length
    ? requestedFiles.map((f) => String(f).replace(/\\/g, '/')).filter(Boolean).slice(0, MAX_FILES)
    : currentFiles(canonWs);
  if (!files) return { ok: false, code: 'not_git', error: 'checkpoint needs a git worktree' };
  const matcher = getIgnoreMatcher(canonWs, { includeGitignore: false, includeCursorignore: true });
  const id = 'cp-' + Date.now().toString(36) + '-' + Math.random().toString(16).slice(2, 8);
  const entries = [];
  const skipped = [];
  let bytes = 0;
  for (const relRaw of files) {
    const safe = safeWorkspacePath(canonWs, relRaw);
    if (!safe) continue;
    const { abs, rel } = safe;
    if (matcher.isCursorIgnored(rel, false) || SECRET_RE.test(rel) || SENSITIVE_FILE_RE.test(rel)) {
      skipped.push({ path: rel, reason: 'ignored_or_sensitive' });
      continue;
    }
    try {
      const lst = fs.lstatSync(abs);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 512 * 1024) continue;
      const buf = fs.readFileSync(abs);
      const isBinary = buf.includes(0);
      if (isBinary) {
        bytes += buf.length;
        if (bytes > MAX_BYTES) break;
        entries.push({
          path: rel,
          encoding: 'base64',
          data: buf.toString('base64'),
          mode: lst.mode & 0o777,
        });
      } else {
        const text = buf.toString('utf8');
        if (hasSecretContent(text)) {
          skipped.push({ path: rel, reason: 'secret_redacted_skip' });
          continue;
        }
        bytes += Buffer.byteLength(text);
        if (bytes > MAX_BYTES) break;
        entries.push({ path: rel, text, mode: lst.mode & 0o777 });
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        entries.push({ path: rel, missing: true });
      } else {
        skipped.push({ path: rel, reason: (err && err.code) || 'unreadable' });
      }
    }
  }
  const revision = getRevision(canonWs);
  const record = {
    version: 2,
    id,
    label: String(label || '').slice(0, 200),
    at: new Date().toISOString(),
    revision,
    files: entries,
    ...(skipped.length ? { skipped } : {}),
  };
  const cpFile = path.join(checkpointDir(canonWs), id + '.json');
  atomicWriteJson(cpFile, record);
  const summary = { id, label: record.label, at: record.at, files: entries.length, revision };
  try {
    let existing = [];
    try {
      const idx = JSON.parse(fs.readFileSync(indexPath(canonWs), 'utf8'));
      if (idx && Array.isArray(idx.checkpoints)) existing = idx.checkpoints;
    } catch {}
    existing.unshift(summary);
    writeIndex(canonWs, existing);
  } catch {}
  pruneOld(canonWs);
  return { ok: true, data: summary };
}

function diff(workspace, id) {
  const canonWs = canonicalRoot(workspace);
  const file = resolveCheckpointFile(canonWs, id);
  if (!file) return { ok: false, code: 'invalid_args', error: 'invalid checkpoint id: ' + id };
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    return { ok: false, code: 'not_found', error: 'checkpoint not found: ' + id };
  }
  const diffs = [];
  for (const item of record.files || []) {
    const safe = safeWorkspacePath(canonWs, item.path);
    if (!safe) continue;
    const { abs } = safe;
    let curBuf = null;
    try { curBuf = fs.readFileSync(abs); } catch {}
    if (item.missing && curBuf == null) continue;
    if (item.encoding === 'base64') {
      const origBuf = Buffer.from(item.data || '', 'base64');
      if (curBuf != null && curBuf.equals(origBuf)) continue;
      const status = item.missing ? 'created_since' : (curBuf == null ? 'deleted_since' : 'modified_since');
      diffs.push({ path: item.path, status, binary: true, beforeBytes: origBuf.length, afterBytes: curBuf ? curBuf.length : 0 });
      continue;
    }
    const cur = curBuf != null ? curBuf.toString('utf8') : null;
    if (!item.missing && cur === item.text) continue;
    const status = item.missing ? 'created_since' : (cur == null ? 'deleted_since' : 'modified_since');
    const beforeLines = safeLineCount(item.text);
    const afterLines = safeLineCount(cur);
    diffs.push({ path: item.path, status, beforeLines, afterLines, deltaLines: afterLines - beforeLines });
  }
  return { ok: true, data: { id: record.id, label: record.label, at: record.at, revision: record.revision || '', changed: diffs } };
}

function list(workspace) {
  try {
    const idx = JSON.parse(fs.readFileSync(indexPath(workspace), 'utf8'));
    if (idx && Array.isArray(idx.checkpoints)) {
      const sorted = idx.checkpoints.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));
      return { ok: true, data: { checkpoints: sorted.slice(0, 20) } };
    }
  } catch {}
  let entries = [];
  try { entries = fs.readdirSync(checkpointDir(workspace)); } catch { return { ok: true, data: { checkpoints: [] } }; }
  const checkpoints = [];
  for (const name of entries.filter((n) => /^cp-.*\.json$/.test(n))) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(checkpointDir(workspace), name), 'utf8'));
      checkpoints.push({ id: rec.id, label: rec.label, at: rec.at, files: (rec.files || []).length, revision: rec.revision || '' });
    } catch {}
  }
  checkpoints.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  if (checkpoints.length) writeIndex(workspace, checkpoints);
  return { ok: true, data: { checkpoints: checkpoints.slice(0, 20) } };
}

function restore(workspace, id) {
  const canonWs = canonicalRoot(workspace);
  const file = resolveCheckpointFile(canonWs, id);
  if (!file) return { ok: false, code: 'invalid_args', error: 'invalid checkpoint id: ' + id };
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    return { ok: false, code: 'not_found', error: 'checkpoint not found: ' + id };
  }
  if (!record || !Array.isArray(record.files)) {
    return { ok: false, code: 'invalid_args', error: 'checkpoint has no files' };
  }
  const restored = [];
  for (const item of record.files) {
    const safe = safeWorkspacePath(canonWs, item.path);
    if (!safe) continue;
    const { abs } = safe;
    try {
      if (item.missing) {
        fs.rmSync(abs, { force: true });
        restored.push(item.path);
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const payload = item.encoding === 'base64'
          ? Buffer.from(item.data || '', 'base64')
          : String(item.text != null ? item.text : '');
        const tmp = abs + '.cp-restore.' + process.pid;
        fs.writeFileSync(tmp, payload);
        fs.renameSync(tmp, abs);
        if (typeof item.mode === 'number') {
          try { fs.chmodSync(abs, item.mode); } catch {}
        }
        restored.push(item.path);
      }
    } catch {}
  }
  return { ok: true, data: { id: record.id, restored } };
}

module.exports = { create, list, restore, diff, checkpointDir };
