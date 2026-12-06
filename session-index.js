'use strict';

/*
 * Search local harness run artifacts (script/output/result) across turns.
 * No network, no secrets: only text files under HARNESS_HOME/runs.
 */

const fs = require('fs');
const path = require('path');
const { redactSecrets } = require('./policy');

const MAX_FILE = 2 * 1024 * 1024;
const MAX_HITS = 20;
const MAX_WALK_FILES = 2000;
const ARTIFACT_NAME_RE = /(?:script\.sh|output\.txt|tool-result\.json|reply\.md|session\.json|turn-\d+\.jsonl)$/i;

function isArtifactPath(fullPath, name) {
  if (ARTIFACT_NAME_RE.test(name)) return true;
  if (/\.txt$/i.test(name) && /(?:^|[\\/])(?:verify|review)[\\/][^\\/]+\.txt$/i.test(fullPath)) return true;
  return false;
}

function walk(dir, files, depth = 0, seenReal = new Set()) {
  if (depth > 4 || files.length >= MAX_WALK_FILES) return;
  let realDir;
  try {
    realDir = fs.realpathSync(dir);
  } catch { return; }
  if (seenReal.has(realDir)) return;
  seenReal.add(realDir);

  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (files.length >= MAX_WALK_FILES) break;
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) walk(p, files, depth + 1, seenReal);
    else if (e.isFile() && isArtifactPath(p, e.name)) {
      try {
        const st = fs.statSync(p);
        files.push({ file: p, mtime: st.mtimeMs, size: st.size });
      } catch {}
    }
  }
}

function redact(text) {
  return redactSecrets(text);
}

function isSafeUserRegex(pattern) {
  if (!pattern || pattern.length > 200) return false;
  // Guard common catastrophic backtracking structures like (a+)+, ([a-z]*)*, (.*)+
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern)) return false;
  return true;
}

function search(home, options = {}) {
  const query = String(options.query || options.q || '').trim();
  const pathNeedle = String(options.path || '').trim();
  const failureNeedle = String(options.failure || '').trim();
  const needles = [pathNeedle, failureNeedle].filter(Boolean).map((s) => s.toLowerCase());
  if (!query && !needles.length) return { ok: false, code: 'invalid_args', error: 'query or path/failure is required' };

  const rootSet = new Set();
  const roots = [];
  const addRoot = (r) => {
    const res = path.resolve(r);
    if (!rootSet.has(res)) {
      rootSet.add(res);
      roots.push(res);
    }
  };
  addRoot(path.join(home, 'runs'));
  const wsCanon = options.workspace ? path.resolve(options.workspace) : '';
  if (wsCanon) addRoot(path.join(wsCanon, '.harness', 'runs'));

  const seenReal = new Set();
  const files = [];
  for (const root of roots) walk(root, files, 0, seenReal);
  files.sort((a, b) => b.mtime - a.mtime);

  let re = null;
  if (query) {
    if (options.regex === true && !isSafeUserRegex(query)) {
      return { ok: false, code: 'invalid_args', error: 'unsafe or oversized regex pattern' };
    }
    try {
      re = options.regex === true
        ? new RegExp(query, 'i')
        : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    } catch (e) {
      return { ok: false, code: 'invalid_args', error: 'invalid regex: ' + e.message };
    }
  }

  const limitRaw = Number(options.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 100) : MAX_HITS;
  const homeRunsDir = path.resolve(path.join(home, 'runs'));
  const hits = [];
  for (const { file, size } of files) {
    if (size > MAX_FILE) continue;
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch { continue; }
    // When searching a specific workspace, isolate home/runs artifacts tagged with another workspace
    if (wsCanon && file.startsWith(homeRunsDir + path.sep) && /session\.json$/i.test(file)) {
      try {
        const meta = JSON.parse(text);
        if (meta && meta.workspace && path.resolve(meta.workspace) !== wsCanon) continue;
      } catch {}
    }
    const lowFile = file.toLowerCase();
    const lowText = needles.length ? text.toLowerCase() : '';
    if (needles.length && !needles.every((n) => lowFile.includes(n) || lowText.includes(n))) continue;
    const relFile = path.relative(home, file);
    if (!re) {
      hits.push({ file: relFile, line: 1, preview: redact(text.slice(0, 300)) });
    } else {
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        hits.push({
          file: relFile,
          line: i + 1,
          preview: redact(lines.slice(Math.max(0, i - 1), i + 2).join('\n').slice(0, 500)),
        });
        break;
      }
    }
    if (hits.length >= limit) break;
  }
  return { ok: true, data: { query, path: pathNeedle || failureNeedle, hits, scanned: files.length } };
}

module.exports = { search, walk };
