'use strict';

/*
 * Local, offline code search. Lexical baseline + BM25 + light structure and
 * Vietnamese/English query expansion. No embeddings, no network, no service.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const ignore = require('./ignore');
const policy = require('./policy');

const VERSION = 1;
const CACHE_DIR = ['.harness', 'index'];
const CACHE_FILE = 'repo-search-v1.json';
const SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', '.harness', 'node_modules', 'vendor', 'dist', 'build',
  'out', 'target', 'coverage', '.next', '.nuxt', '.cache', '__pycache__',
  '.pytest_cache', '.venv', 'venv', 'Pods', 'DerivedData',
]);
const SKIP_RE = policy.SECRET_RE;
const READ_BLOCKED_RE = /(^|\/)(?:\.git(?:\/|$)|\.harness\/(?:session\.json(?:\.tmp)?|hooks\.json|audit\.jsonl|lock|[^/]*\.lock|journal(?:\/|$)|checkpoints(?:\/|$)|index(?:\/|$)))/i;
const RG_MAX_TARGETS = 400;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_WALK_DIR_SIGS = 6000;
const HIGH_PRIORITY_DIRS = new Set(['src', 'lib', 'packages', 'apps', 'cmd', 'internal', 'pkg', 'core']);
const LOW_PRIORITY_DIRS = new Set(['docs', 'doc', 'examples', 'example', 'fixtures', 'bench', 'scripts']);

function getMaxWalkFiles() {
  const n = Number(process.env.HARNESS_MAX_WALK_FILES);
  return Number.isFinite(n) && n >= 100 ? Math.floor(n) : 20000;
}

function dirPriorityRank(name) {
  const lower = String(name || '').toLowerCase();
  if (HIGH_PRIORITY_DIRS.has(lower)) return 0;
  if (LOW_PRIORITY_DIRS.has(lower)) return 2;
  return 1;
}

function hasSkippedSegment(rel, includeLast = false) {
  const clean = toPosix(String(rel || '')).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!clean || clean === '.') return false;
  const parts = clean.split('/');
  const end = includeLast ? parts.length : parts.length - 1;
  for (let i = 0; i < end; i++) {
    if (SKIP_DIRS.has(parts[i])) return true;
  }
  return false;
}

function isIndexableFileName(name) {
  const base = path.basename(String(name || ''));
  const ext = path.extname(base).toLowerCase();
  return !ext || TEXT_EXT.has(ext) || base === 'Makefile' || base === 'Dockerfile';
}
const TEXT_EXT = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.md', '.txt', '.sh',
  '.bash', '.zsh', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.kts', '.c',
  '.h', '.cc', '.cpp', '.hpp', '.cs', '.php', '.swift', '.m', '.mm', '.sql',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.html', '.css', '.scss',
  '.less', '.xml', '.gradle', '.properties', '.dockerfile', '.makefile', '.mk',
  '.svelte', '.vue', '.astro', '.proto', '.graphql', '.gql', '.scala',
]);
const SYMBOL_RE = /\b(?:export\s+)?(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:async\s+)?(?:function|class|interface|type|enum|struct|trait|record|def|fn|func|const|let|var)\s+([A-Za-z_$][\w$]*)/g;
const SYNONYMS = {
  resume: ['restore', 'checkpoint', 'continue', 'session', 'tieptuc', 'khoiphuc'],
  restore: ['resume', 'checkpoint', 'continue'],
  checkpoint: ['resume', 'restore', 'session'],
  session: ['resume', 'checkpoint', 'state'],
  continue: ['resume', 'restore', 'next'],
  khoiphuc: ['resume', 'restore', 'checkpoint'],
  khoi: ['resume', 'restore', 'checkpoint'],
  phuc: ['restore', 'resume', 'checkpoint'],
  tieptuc: ['resume', 'continue', 'next'],
  phien: ['session', 'resume'],
  error: ['loi', 'failure', 'exception', 'fail'],
  loi: ['error', 'failure', 'exception'],
  verify: ['verification', 'check', 'test', 'kiemtra'],
  verification: ['verify', 'check', 'evidence'],
  kiemtra: ['check', 'verify', 'test'],
  test: ['spec', 'check', 'verify'],
  config: ['configuration', 'settings', 'cauhinh'],
  cauhinh: ['config', 'configuration', 'settings'],
  search: ['find', 'lookup', 'query', 'timkiem'],
  timkiem: ['search', 'find', 'query'],
  delete: ['remove', 'unlink', 'xoa'],
  xoa: ['delete', 'remove'],
  create: ['add', 'new', 'tao'],
  tao: ['create', 'add', 'new'],
  update: ['edit', 'patch', 'change', 'sua'],
  sua: ['update', 'edit', 'patch', 'fix'],
  bug: ['error', 'fail', 'loi'],
};

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function pathKey(p) {
  const norm = toPosix(String(p || '')).replace(/^\.\//, '').replace(/\/+$/, '');
  return process.platform === 'darwin' ? norm.toLowerCase() : norm;
}

function nativeRealpath(p) {
  return process.platform === 'darwin' && fs.realpathSync.native
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function canonicalRoot(root) {
  try { return nativeRealpath(root); } catch { return path.resolve(root); }
}

function sameWorkspacePath(a, b) {
  if (process.platform === 'darwin') {
    return String(a || '').toLowerCase() === String(b || '').toLowerCase();
  }
  return a === b;
}

function isInside(root, target) {
  const r = process.platform === 'darwin' ? String(root || '').toLowerCase() : root;
  const t = process.platform === 'darwin' ? String(target || '').toLowerCase() : target;
  const rel = path.relative(r, t);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function splitCamel(word) {
  return String(word)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/\s+/)
    .filter(Boolean);
}

function foldVietnamese(word) {
  return String(word)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

const ASCII_SEP = new Set([46, 47, 92, 95, 45]); // . / \ _ -

function isAsciiWordByte(c) {
  return (c >= 48 && c <= 57) // 0-9
    || (c >= 65 && c <= 90)   // A-Z
    || (c >= 97 && c <= 122)  // a-z
    || c === 95 || c === 36 || c === 46 || c === 47 || c === 92 || c === 45; // _ $ . / \ -
}

function isAsciiStripEdge(c) {
  return c === 46 || c === 95 || c === 45; // . _ -
}

function fastHash64(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ (ch & 0xff), 0x01000193);
    h2 = Math.imul(h2 ^ ((ch >>> 8) ^ Math.imul(ch & 0xff, 0x85ebca6b)), 0xc2b2ae35);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function addFastAsciiToken(out, raw) {
  let s = 0;
  let e = raw.length;
  while (s < e && isAsciiStripEdge(raw.charCodeAt(s))) s++;
  while (e > s && isAsciiStripEdge(raw.charCodeAt(e - 1))) e--;
  const len = e - s;
  if (len < 2 || len > 80) return;
  out.add(raw.slice(s, e).toLowerCase());
}

function addFastCamelParts(out, part) {
  const len = part.length;
  if (len < 2) return;
  let start = 0;
  for (let i = 1; i < len; i++) {
    const cur = part.charCodeAt(i);
    if (cur < 65 || cur > 90) continue;
    const prev = part.charCodeAt(i - 1);
    const prevLowerOrDigit = (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
    const next = i + 1 < len ? part.charCodeAt(i + 1) : 0;
    const acronymSplit = prev >= 65 && prev <= 90 && next >= 97 && next <= 122;
    if (prevLowerOrDigit || acronymSplit) {
      addFastAsciiToken(out, part.slice(start, i));
      start = i;
    }
  }
  if (start === 0) {
    addFastAsciiToken(out, part);
  } else {
    addFastAsciiToken(out, part.slice(start));
  }
}

function tokenizeFastAscii(raw, out) {
  const len = raw.length;
  let i = 0;
  while (i < len) {
    while (i < len && !isAsciiWordByte(raw.charCodeAt(i))) i++;
    if (i >= len) break;
    const wStart = i;
    while (i < len && isAsciiWordByte(raw.charCodeAt(i))) i++;
    const word = raw.slice(wStart, i);
    addFastAsciiToken(out, word);
    // Split on . / \ _ -
    let pStart = 0;
    let hasSep = false;
    for (let j = 0; j < word.length; j++) {
      if (ASCII_SEP.has(word.charCodeAt(j))) {
        hasSep = true;
        if (j > pStart) {
          const part = word.slice(pStart, j);
          addFastAsciiToken(out, part);
          addFastCamelParts(out, part);
        }
        pStart = j + 1;
      }
    }
    if (!hasSep) {
      addFastCamelParts(out, word);
    } else if (pStart < word.length) {
      const part = word.slice(pStart);
      addFastAsciiToken(out, part);
      addFastCamelParts(out, part);
    }
  }
}

function tokenize(text) {
  const s = String(text || '');
  let hasNonAscii = false;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) { hasNonAscii = true; break; }
  }
  const out = new Set();
  if (!hasNonAscii) {
    tokenizeFastAscii(s, out);
    return [...out];
  }
  const raw = s.normalize('NFKC');
  const add = (word) => {
    const w = String(word || '').toLowerCase().replace(/^[._-]+|[._-]+$/g, '');
    if (w.length < 2 || w.length > 80) return;
    out.add(w);
    const folded = foldVietnamese(w);
    if (folded !== w) out.add(folded);
  };
  for (const match of raw.matchAll(/[\p{L}\p{N}_$./\\-]+/gu)) {
    const word = match[0];
    add(word);
    for (const part of word.split(/[./\\_-]+/)) {
      add(part);
      for (const camel of splitCamel(part)) add(camel);
    }
  }
  return [...out];
}

function tokenizeIntoTfMap(text, tfMap) {
  const s = String(text || '');
  let hasNonAscii = false;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) { hasNonAscii = true; break; }
  }
  if (!hasNonAscii) {
    const seen = new Set();
    tokenizeFastAscii(s, seen);
    for (const tok of seen) tfMap.set(tok, (tfMap.get(tok) || 0) + 1);
    return;
  }
  const toks = tokenize(s);
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    tfMap.set(tok, (tfMap.get(tok) || 0) + 1);
  }
}

function queryTerms(query, strategy) {
  const base = tokenize(query);
  if (strategy === 'lexical') return base.map((term) => ({ term, weight: 1, source: 'query' }));
  const weights = new Map();
  for (const term of base) weights.set(term, 1);
  for (const term of base) {
    for (const syn of SYNONYMS[term] || []) {
      if (!weights.has(syn)) weights.set(syn, 0.45);
    }
  }
  return [...weights].map(([term, weight]) => ({ term, weight, source: weight === 1 ? 'query' : 'expansion' }));
}

function symbolAt(text) {
  SYMBOL_RE.lastIndex = 0;
  const m = SYMBOL_RE.exec(text);
  return m ? m[1] : '';
}

function chunkFile(rel, text) {
  const lines = String(text).split('\n');
  const chunks = [];
  const size = 40;
  const overlap = 8;
  for (let start = 0; start < lines.length; start += size - overlap) {
    const end = Math.min(lines.length, start + size);
    const body = lines.slice(start, end).join('\n');
    if (!body.trim()) {
      if (end >= lines.length) break;
      continue;
    }
    chunks.push({
      from: start + 1,
      to: end,
      text: body,
      symbol: symbolAt(body),
      digest: fastHash64(body),
    });
    if (end >= lines.length) break;
  }
  return chunks;
}

const WALK_CACHE = new Map();
const MAX_WALK_CACHE = 32;

function invalidateWalkCache(root) {
  if (!root) {
    WALK_CACHE.clear();
    return;
  }
  const canon = canonicalRoot(root);
  for (const key of WALK_CACHE.keys()) {
    if (key.startsWith(canon + '|')) WALK_CACHE.delete(key);
  }
}

function refreshWalkCacheForModifiedDir(root, relPaths) {
  const canon = canonicalRoot(root);
  const touchedDirs = new Set();
  for (const raw of relPaths) {
    const rel = toPosix(String(raw || '')).replace(/^\.\//, '');
    if (!rel) continue;
    touchedDirs.add(pathKey(path.dirname(path.join(canon, rel))));
  }
  if (!touchedDirs.size) return;
  for (const [key, cached] of WALK_CACHE) {
    if (!key.startsWith(canon + '|')) continue;
    let invalidate = false;
    for (let i = 0; i < cached.dirs.length; i++) {
      const d = cached.dirs[i];
      if (touchedDirs.has(pathKey(d.abs))) {
        let count = -1;
        try { count = fs.readdirSync(d.abs).length; } catch {}
        if (d.entryCount != null && count !== d.entryCount) {
          invalidate = true;
          break;
        }
        const sig = statNsSig(d.abs);
        if (sig !== null) d.sig = sig;
        else { invalidate = true; break; }
      }
    }
    if (invalidate) WALK_CACHE.delete(key);
  }
}

function statNsSig(p) {
  try {
    const st = fs.statSync(p, { bigint: true, throwIfNoEntry: false });
    if (!st) return null;
    return String(st.mtimeNs) + ':' + String(st.ctimeNs);
  } catch {
    return null;
  }
}

function isWalkCacheFresh(cached) {
  if (!cached) return false;
  for (let i = 0; i < cached.dirs.length; i++) {
    const d = cached.dirs[i];
    if (statNsSig(d.abs) !== d.sig) return false;
  }
  for (let i = 0; i < cached.ignoreFiles.length; i++) {
    const f = cached.ignoreFiles[i];
    if (statNsSig(f.abs) !== f.sig) return false;
  }
  return true;
}

function walk(root, scope, depthLimit = 12) {
  root = canonicalRoot(root);
  const maxWalkFiles = getMaxWalkFiles();
  const scopeList = Array.isArray(scope) && scope.length ? scope : ['.'];
  const walkKey = root + '|' + JSON.stringify(scopeList.map((s) => pathKey(s))) + '|' + depthLimit + '|' + maxWalkFiles;
  const cachedWalk = WALK_CACHE.get(walkKey);
  if (isWalkCacheFresh(cachedWalk)) {
    return cachedWalk.files;
  }

  const matcher = ignore.getIgnoreMatcher(root);
  const files = [];
  const seen = new Set();
  const dirSigs = [];
  const ignoreWatched = new Set();
  const gitRoot = ignore.findGitRoot(root);
  for (const baseDir of (gitRoot && gitRoot !== root ? [root, gitRoot] : [root])) {
    for (const ignName of ['.gitignore', '.cursorignore']) {
      ignoreWatched.add(path.join(baseDir, ignName));
    }
  }
  const roots = [];
  for (const s of scopeList) {
    const abs = path.resolve(root, String(s || '.'));
    if (!isInside(root, abs)) continue;
    let real;
    try { real = nativeRealpath(abs); } catch { continue; }
    if (!isInside(root, real)) continue;
    roots.push(real);
  }
  const visit = (dir, depth) => {
    if (depth > depthLimit || files.length >= maxWalkFiles) return;
    if (dir !== root) matcher.loadDir(dir);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (dirSigs.length <= MAX_WALK_DIR_SIGS) {
      const sig = statNsSig(dir);
      if (sig !== null) dirSigs.push({ abs: dir, sig, entryCount: entries.length });
    }
    entries.sort((a, b) => {
      const ra = a.isDirectory() ? dirPriorityRank(a.name) : 1;
      const rb = b.isDirectory() ? dirPriorityRank(b.name) : 1;
      if (ra !== rb) return ra - rb;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    for (const entry of entries) {
      if (files.length >= maxWalkFiles) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const relDir = toPosix(path.relative(root, full));
        if (!matcher.hasNegations() && matcher.ignores(relDir, true)) continue;
        visit(full, depth + 1);
      } else if (entry.isFile()) {
        // Directory recursion never follows symlinks and the root itself was
        // realpath-resolved, so a regular file here cannot escape the root.
        // Avoid realpathSync per file: it dominates walk time on large trees.
        const rel = toPosix(path.relative(root, full));
        if (SKIP_RE.test(rel) || matcher.ignores(rel, false)) continue;
        if (!isIndexableFileName(entry.name)) continue;
        const key = pathKey(rel);
        if (seen.has(key)) continue;
        seen.add(key);
        files.push({ rel, abs: full });
      }
    }
  };
  for (const r of roots) {
    try {
      const st = fs.statSync(r, { throwIfNoEntry: false });
      if (!st) continue;
      const relRoot = toPosix(path.relative(root, r));
      if (st.isFile()) {
        if (hasSkippedSegment(relRoot, false)) continue;
        const parentDir = path.dirname(r);
        const parentSig = statNsSig(parentDir);
        let parentCount = null;
        try { parentCount = fs.readdirSync(parentDir).length; } catch {}
        if (parentSig !== null) dirSigs.push({ abs: parentDir, sig: parentSig, entryCount: parentCount });
        const rootKey = pathKey(relRoot);
        if (
          !seen.has(rootKey) &&
          !SKIP_RE.test(relRoot) &&
          isIndexableFileName(path.basename(r)) &&
          !matcher.ignores(relRoot, false) &&
          isInside(root, r)
        ) {
          seen.add(rootKey);
          files.push({ rel: relRoot, abs: r });
        }
      } else if (st.isDirectory()) {
        if (hasSkippedSegment(relRoot, true)) continue;
        visit(r, 0);
      }
    } catch {}
  }
  if (typeof matcher.watchedFiles === 'function') {
    for (const wf of matcher.watchedFiles()) ignoreWatched.add(wf);
  }
  const ignoreFileSigs = [];
  for (const p of ignoreWatched) {
    ignoreFileSigs.push({ abs: p, sig: statNsSig(p) });
  }
  if (dirSigs.length > 0 && dirSigs.length <= MAX_WALK_DIR_SIGS && files.length <= maxWalkFiles) {
    if (WALK_CACHE.size >= MAX_WALK_CACHE) {
      const oldest = WALK_CACHE.keys().next().value;
      WALK_CACHE.delete(oldest);
    }
    WALK_CACHE.set(walkKey, { dirs: dirSigs, ignoreFiles: ignoreFileSigs, files });
  }
  return files;
}

const MAX_TEXT_BYTES = 512 * 1024;

function readText(abs) {
  const buf = readBuffer(abs);
  return buf == null ? null : buf.toString('utf8');
}

function readBuffer(abs) {
  let st;
  try { st = fs.statSync(abs); } catch { return null; }
  if (!st.isFile() || st.size > MAX_TEXT_BYTES) return null;
  let buf;
  try { buf = fs.readFileSync(abs); } catch { return null; }
  if (buf.length > MAX_TEXT_BYTES) return null;
  if (buf.includes(0)) return null;
  return buf;
}

function cachePath(root) {
  return path.join(root, ...CACHE_DIR, CACHE_FILE);
}

function loadCache(root) {
  try {
    const data = JSON.parse(fs.readFileSync(cachePath(root), 'utf8'));
    if (data && data.version === VERSION && sameWorkspacePath(data.workspace, root) && data.files && typeof data.files === 'object' && !Array.isArray(data.files)) return data;
  } catch {}
  return { version: VERSION, workspace: root, files: {} };
}

function saveCache(root, cache) {
  const file = cachePath(root);
  const tmp = file + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2, 8);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

/* ---------------------------------------------------- trigram instant grep */

const TRIGRAM_VERSION = 2;
const TRIGRAM_FILE = 'trigram-v2.json';
const BLOOM_BYTES = 512;
const BLOOM_BITS = BLOOM_BYTES * 8;
const BLOOM_MASK = BLOOM_BITS - 1;
const BLOOM_K = 6;
const BLOOM_MAX_FILE = 128 * 1024;
let trigramRuntime = null;

function trigramPath(root) {
  return path.join(canonicalRoot(root), ...CACHE_DIR, TRIGRAM_FILE);
}

function resetTrigramCache() {
  trigramRuntime = null;
}

function triHash(a, b, c) {
  let h = 0x811c9dc5;
  h = Math.imul(h ^ a, 0x01000193);
  h = Math.imul(h ^ b, 0x01000193);
  h = Math.imul(h ^ c, 0x01000193);
  return h >>> 0;
}

/*
 * Bloom filter over byte trigrams (ASCII-folded). No false negatives, so the
 * confirmation scan stays authoritative; a larger index only means extra files
 * are scanned. This replaces the old file -> trigram-array + postings JSON,
 * which grew to roughly the source size and cost 40ms+ to parse.
 */
function bloomBytesForBuffer(buf) {
  const bytes = Buffer.alloc(BLOOM_BYTES);
  const len = buf.length;
  if (len < 3) return bytes;
  let b0 = buf[0]; if (b0 >= 65 && b0 <= 90) b0 |= 32;
  let b1 = buf[1]; if (b1 >= 65 && b1 <= 90) b1 |= 32;
  for (let i = 2; i < len; i++) {
    let b2 = buf[i];
    if (b2 >= 65 && b2 <= 90) b2 |= 32;
    const h = triHash(b0, b1, b2);
    const h2 = ((h >>> 16) ^ h) | 1;
    for (let k = 0; k < BLOOM_K; k++) {
      const bit = (h + Math.imul(k, h2)) & BLOOM_MASK;
      bytes[bit >> 3] |= 1 << (bit & 7);
    }
    b0 = b1;
    b1 = b2;
  }
  return bytes;
}

function bloomForBuffer(buf) {
  return bloomBytesForBuffer(buf).toString('base64');
}

function bloomHas(bytes, h) {
  const h2 = ((h >>> 16) ^ h) | 1;
  for (let k = 0; k < BLOOM_K; k++) {
    const bit = (h + Math.imul(k, h2)) & BLOOM_MASK;
    if (!(bytes[bit >> 3] & (1 << (bit & 7)))) return false;
  }
  return true;
}

function decodedBloom(entry) {
  if (entry._bloom) return entry._bloom;
  const bytes = Buffer.from(entry.bloom || '', 'base64');
  Object.defineProperty(entry, '_bloom', { value: bytes, enumerable: false, configurable: true });
  return bytes;
}

const TRIGRAM_MAGIC = 'HCT3';

function parseBinaryTrigram(buf, expectedRoot) {
  if (!buf || buf.length < 13) return null;
  if (buf.subarray(0, 4).toString('ascii') !== TRIGRAM_MAGIC) return null;
  let off = 4;
  const flags = buf.readUInt8(off); off += 1;
  const rootLen = buf.readUInt32BE(off); off += 4;
  if (off + rootLen + 4 > buf.length) return null;
  const workspace = buf.subarray(off, off + rootLen).toString('utf8'); off += rootLen;
  if (!sameWorkspacePath(workspace, expectedRoot)) return null;
  const count = buf.readUInt32BE(off); off += 4;
  if (count > 200000) return null;
  const files = {};
  for (let i = 0; i < count; i++) {
    if (off + 2 > buf.length) return null;
    const relLen = buf.readUInt16BE(off); off += 2;
    if (off + relLen + 14 > buf.length) return null;
    const rel = buf.subarray(off, off + relLen).toString('utf8'); off += relLen;
    const mtimeMs = buf.readDoubleBE(off); off += 8;
    const size = buf.readUInt32BE(off); off += 4;
    const bloomLen = buf.readUInt16BE(off); off += 2;
    if (bloomLen !== 0 && bloomLen !== BLOOM_BYTES) return null;
    if (off + bloomLen > buf.length) return null;
    const entry = {
      mtimeMs,
      size,
      tooBig: bloomLen === 0,
      bloom: bloomLen === 0 ? '' : undefined,
    };
    if (bloomLen > 0) {
      const slice = buf.subarray(off, off + bloomLen);
      Object.defineProperty(entry, '_bloom', { value: slice, enumerable: false, configurable: true });
    }
    off += bloomLen;
    files[rel] = entry;
  }
  if (off !== buf.length) return null;
  return {
    version: TRIGRAM_VERSION,
    workspace,
    files,
    complete: (flags & 1) === 1,
    builtAt: Date.now(),
  };
}

function serializeBinaryTrigram(index) {
  const workspaceBuf = Buffer.from(String(index.workspace || ''), 'utf8');
  const entries = Object.entries(index.files || {});
  let totalBytes = 4 + 1 + 4 + workspaceBuf.length + 4;
  const encoded = new Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const [rel, entry] = entries[i];
    const relBuf = Buffer.from(rel, 'utf8');
    const isTooBig = !!entry.tooBig || entry.bloom === '';
    const bloomBuf = isTooBig ? null : decodedBloom(entry);
    const bloomLen = (bloomBuf && bloomBuf.length) ? bloomBuf.length : 0;
    totalBytes += 2 + relBuf.length + 8 + 4 + 2 + bloomLen;
    encoded[i] = { relBuf, entry, bloomBuf, bloomLen };
  }
  const out = Buffer.allocUnsafe(totalBytes);
  let off = 0;
  out.write(TRIGRAM_MAGIC, off, 'ascii'); off += 4;
  out.writeUInt8(index.complete ? 1 : 0, off); off += 1;
  out.writeUInt32BE(workspaceBuf.length, off); off += 4;
  workspaceBuf.copy(out, off); off += workspaceBuf.length;
  out.writeUInt32BE(encoded.length, off); off += 4;
  for (let i = 0; i < encoded.length; i++) {
    const item = encoded[i];
    out.writeUInt16BE(item.relBuf.length, off); off += 2;
    item.relBuf.copy(out, off); off += item.relBuf.length;
    out.writeDoubleBE(Number(item.entry.mtimeMs) || 0, off); off += 8;
    out.writeUInt32BE(Number(item.entry.size) || 0, off); off += 4;
    out.writeUInt16BE(item.bloomLen, off); off += 2;
    if (item.bloomLen > 0) {
      item.bloomBuf.copy(out, off);
      off += item.bloomLen;
    }
  }
  return out;
}

function loadTrigram(root) {
  const canon = canonicalRoot(root);
  if (trigramRuntime && trigramRuntime.workspace === canon) return trigramRuntime;
  try {
    const raw = fs.readFileSync(trigramPath(canon));
    const bin = parseBinaryTrigram(raw, canon);
    if (bin) {
      trigramRuntime = bin;
      return bin;
    }
    const data = JSON.parse(raw.toString('utf8'));
    if (data && data.version === TRIGRAM_VERSION && sameWorkspacePath(data.workspace, canon) && data.files && typeof data.files === 'object' && !Array.isArray(data.files)) {
      trigramRuntime = data;
      return data;
    }
  } catch {}
  trigramRuntime = {
    version: TRIGRAM_VERSION,
    workspace: canon,
    files: {},
    complete: false,
    builtAt: 0,
  };
  return trigramRuntime;
}

function saveTrigram(root, index) {
  const file = trigramPath(root);
  const tmp = file + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2, 8);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, serializeBinaryTrigram(index), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function buildKeyLookup(filesMap) {
  if (process.platform !== 'darwin' || !filesMap) return null;
  const map = new Map();
  for (const k of Object.keys(filesMap)) {
    const pk = pathKey(k);
    let list = map.get(pk);
    if (!list) { list = []; map.set(pk, list); }
    list.push(k);
  }
  return map;
}

function ensureTrigramIndex(root, options = {}) {
  root = canonicalRoot(root);
  const started = Date.now();
  const maxMs = Math.max(50, Number(options.maxMs) || 3000);
  const index = loadTrigram(root);
  const keyMap = buildKeyLookup(index.files);
  const files = walk(root, ['.']);
  const seen = new Set();
  let updated = 0;
  let complete = true;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (Date.now() - started > maxMs) { complete = false; break; }
    const st = fs.statSync(file.abs, { throwIfNoEntry: false });
    if (!st) continue;
    if (keyMap) {
      const aliases = keyMap.get(pathKey(file.rel));
      if (aliases) {
        for (const oldKey of aliases) {
          if (oldKey !== file.rel) { delete index.files[oldKey]; updated++; }
        }
      }
    }
    const prev = index.files[file.rel];
    seen.add(file.rel);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && (prev.tooBig || prev._bloom || typeof prev.bloom === 'string')) continue;
    const buf = readBuffer(file.abs);
    if (buf == null) {
      if (prev) { delete index.files[file.rel]; updated++; }
      continue;
    }
    const tooBig = buf.length > BLOOM_MAX_FILE;
    const entry = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      tooBig,
      bloom: tooBig ? '' : undefined,
    };
    if (!tooBig) {
      Object.defineProperty(entry, '_bloom', { value: bloomBytesForBuffer(buf), enumerable: false, configurable: true });
    }
    index.files[file.rel] = entry;
    updated++;
  }
  if (complete) {
    for (const rel of Object.keys(index.files)) {
      if (!seen.has(rel)) { delete index.files[rel]; updated++; }
    }
  }
  const firstPersist = !index.builtAt;
  index.complete = complete;
  index.builtAt = index.builtAt || Date.now();
  if (updated || firstPersist) saveTrigram(root, index);
  return {
    index,
    complete,
    files: Object.keys(index.files).length,
    updated,
    durationMs: Date.now() - started,
  };
}

function trigramCandidates(index, query, limitFiles = 2000) {
  const q = asciiFoldBuffer(Buffer.from(String(query || ''), 'utf8'));
  if (q.length < 3) return null;
  const hashes = [];
  const seen = new Set();
  for (let i = 0; i + 2 < q.length; i++) {
    const h = triHash(q[i], q[i + 1], q[i + 2]);
    if (seen.has(h)) continue;
    seen.add(h);
    hashes.push(h);
  }
  if (!hashes.length) return null;

  // Precompute (byteOffset, bitMask) pairs once per query for zero-shift tight scanning
  const checks = new Int32Array(hashes.length * BLOOM_K * 2);
  let cIdx = 0;
  for (let i = 0; i < hashes.length; i++) {
    const h = hashes[i];
    const h2 = ((h >>> 16) ^ h) | 1;
    for (let k = 0; k < BLOOM_K; k++) {
      const bit = (h + Math.imul(k, h2)) & BLOOM_MASK;
      checks[cIdx++] = bit >> 3;
      checks[cIdx++] = 1 << (bit & 7);
    }
  }
  const checkLen = checks.length;
  const out = [];
  const filesMap = index.files;
  for (const rel of Object.keys(filesMap)) {
    const entry = filesMap[rel];
    if (entry.tooBig || entry.bloom === '') { out.push(rel); continue; }
    if (entry.bloom == null && !entry._bloom) { out.push(rel); continue; }
    const bloom = entry._bloom || decodedBloom(entry);
    if (!bloom || bloom.length !== BLOOM_BYTES) { out.push(rel); continue; }
    let match = true;
    for (let c = 0; c < checkLen; c += 2) {
      if ((bloom[checks[c]] & checks[c + 1]) === 0) { match = false; break; }
    }
    if (match) out.push(rel);
    if (out.length > limitFiles) return null;
  }
  return out;
}


/*
 * Surgically update just the modified/created/deleted files in the persistent
 * trigram index + warm BM25 cache, avoiding expensive full-repo rebuilds after
 * single-file edits.
 */
function updateTrigramFiles(root, relPaths = []) {
  root = canonicalRoot(root);
  const list = Array.isArray(relPaths) ? relPaths : [relPaths];
  if (!list.length) return;
  const index = loadTrigram(root);
  const keyMap = buildKeyLookup(index.files);
  const matcher = ignore.getIgnoreMatcher(root);
  let updated = 0;
  let treeChanged = false;
  for (const raw of list) {
    const rel = toPosix(String(raw || '')).replace(/^\.\//, '');
    if (!rel) continue;
    const pk = pathKey(rel);
    const matchingKeys = keyMap
      ? (keyMap.get(pk) || [])
      : (Object.prototype.hasOwnProperty.call(index.files, rel) ? [rel] : []);
    const abs = path.resolve(root, rel);
    const hadAny = matchingKeys.length > 0;
    if (!isInside(root, abs)) {
      for (const mk of matchingKeys) { delete index.files[mk]; updated++; treeChanged = true; }
      continue;
    }
    const lst = fs.lstatSync(abs, { throwIfNoEntry: false });
    let diskRel = rel;
    let diskAbs = abs;
    if (lst && lst.isFile() && process.platform === 'darwin') {
      try {
        const real = nativeRealpath(abs);
        if (!isInside(root, real)) {
          for (const mk of matchingKeys) { delete index.files[mk]; updated++; treeChanged = true; }
          continue;
        }
        diskAbs = real;
        diskRel = toPosix(path.relative(root, real));
      } catch {}
    }
    if (
      !lst ||
      !lst.isFile() ||
      hasSkippedSegment(diskRel, false) ||
      SKIP_RE.test(diskRel) ||
      !isIndexableFileName(diskRel) ||
      matcher.ignores(diskRel, false)
    ) {
      for (const mk of matchingKeys) { delete index.files[mk]; updated++; treeChanged = true; }
      continue;
    }
    const buf = readBuffer(diskAbs);
    if (buf == null) {
      for (const mk of matchingKeys) { delete index.files[mk]; updated++; treeChanged = true; }
      continue;
    }
    for (const mk of matchingKeys) {
      if (mk !== diskRel) { delete index.files[mk]; treeChanged = true; }
    }
    if (!hadAny) treeChanged = true;
    const tooBig = buf.length > BLOOM_MAX_FILE;
    const entry = {
      mtimeMs: lst.mtimeMs,
      size: lst.size,
      tooBig,
      bloom: tooBig ? '' : undefined,
    };
    if (!tooBig) {
      Object.defineProperty(entry, '_bloom', { value: bloomBytesForBuffer(buf), enumerable: false, configurable: true });
    }
    index.files[diskRel] = entry;
    if (keyMap) keyMap.set(pk, [diskRel]);
    updated++;
  }
  if (treeChanged) invalidateWalkCache(root);
  else refreshWalkCacheForModifiedDir(root, list);
  if (updated) saveTrigram(root, index);
  // Also invalidate warm BM25 inverted index for those specific files
  const mem = BM25_RUNTIME.get(root);
  if (mem) {
    const memMap = buildKeyLookup(mem.cache.files);
    for (const raw of list) {
      const rel = toPosix(String(raw || '')).replace(/^\.\//, '');
      if (!rel) continue;
      if (memMap) {
        for (const mk of (memMap.get(pathKey(rel)) || [])) delete mem.cache.files[mk];
      } else {
        delete mem.cache.files[rel];
      }
    }
    mem.inverted = null;
  }
}

/*
 * Extract guaranteed required ASCII literal substrings (len >= 3) from a regex
 * so we can Bloom-trigram prefilter regex searches (Zoekt-style).
 * Conservative: never returns a literal that might be optional or part of an
 * alternation, so there are zero false negatives.
 */
function extractRegexLiterals(source) {
  const s = String(source || '');
  if (!s || s.length > 300) return [];
  // Bail out on top-level alternation `|` outside groups/classes for strict soundness
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') { depth++; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
    if (ch === '|' && depth === 0) return [];
  }

  const literals = [];
  let cur = '';
  depth = 0;
  inClass = false;
  const flush = () => {
    if (cur.length >= 3 && isAsciiText(cur)) literals.push(cur);
    cur = '';
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inClass) {
      if (ch === '\\') { i++; continue; }
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') { flush(); inClass = true; continue; }
    if (ch === '(') { flush(); depth++; continue; }
    if (ch === ')') { flush(); depth = Math.max(0, depth - 1); continue; }
    if (depth > 0) {
      if (ch === '\\') i++;
      continue;
    }
    if (ch === '\\') {
      const next = s[i + 1];
      if (!next) { flush(); break; }
      // Multi-char regex escapes (\xHH, \uHHHH, \u{...}, \cX, \k<...>, \p{...}, \P{...})
      if (next === 'x' && /^[0-9a-fA-F]{2}/.test(s.slice(i + 2))) {
        flush(); i += 3; continue;
      }
      if (next === 'u') {
        flush();
        if (s[i + 2] === '{') {
          const endBrace = s.indexOf('}', i + 3);
          i = endBrace > 0 ? endBrace : i + 1;
        } else if (/^[0-9a-fA-F]{4}/.test(s.slice(i + 2))) {
          i += 5;
        } else {
          i += 1;
        }
        continue;
      }
      if ((next === 'p' || next === 'P') && s[i + 2] === '{') {
        flush();
        const endBrace = s.indexOf('}', i + 3);
        i = endBrace > 0 ? endBrace : i + 1;
        continue;
      }
      if (next === 'k' && s[i + 2] === '<') {
        flush();
        const endAngle = s.indexOf('>', i + 3);
        i = endAngle > 0 ? endAngle : i + 1;
        continue;
      }
      if (next === 'c' && i + 2 < s.length && /[A-Za-z]/.test(s[i + 2])) {
        flush(); i += 2; continue;
      }
      // Escaped regex metacharacters are guaranteed literals; shorthand classes are not
      if (/[.*+?^${}()|[\]\\/-]/.test(next)) {
        const after = s[i + 2];
        if (after === '?' || after === '*' || (after === '{' && /^\{0(?:\}|,)/.test(s.slice(i + 2)))) {
          flush();
        } else {
          cur += next;
        }
      } else {
        flush();
      }
      i++;
      continue;
    }
    if (ch === '{') {
      const qm = /^\{(\d+)(?:,(\d*))?\}/.exec(s.slice(i));
      if (qm) {
        if (Number(qm[1]) === 0 && cur.length > 0) cur = cur.slice(0, -1);
        flush();
        i += qm[0].length - 1;
        continue;
      }
      flush();
      continue;
    }
    if (/[.^$*+?}|]/.test(ch)) {
      if ((ch === '?' || ch === '*') && cur.length > 0) {
        // The last char of `cur` was optional; drop it before flushing
        cur = cur.slice(0, -1);
      }
      flush();
      continue;
    }
    cur += ch;
  }
  flush();
  return literals.sort((a, b) => b.length - a.length).slice(0, 3);
}

// Warm in-memory BM25 inverted index cache keyed by canonical root
const BM25_RUNTIME = new Map();

function getWarmCache(root) {
  const mem = BM25_RUNTIME.get(root);
  if (mem) return mem.cache;
  const disk = loadCache(root);
  if (BM25_RUNTIME.size > 8) {
    const oldest = BM25_RUNTIME.keys().next().value;
    BM25_RUNTIME.delete(oldest);
  }
  BM25_RUNTIME.set(root, { cache: disk, inverted: null, scopeKey: '' });
  return disk;
}

function buildCache(root, scope, options = {}) {
  const started = Date.now();
  const deadline = started + (options.buildTimeoutMs || 5000);
  const cache = getWarmCache(root);
  const mem = BM25_RUNTIME.get(root);
  const scopeList = Array.isArray(scope) && scope.length ? scope : ['.'];
  const scopeKey = JSON.stringify(scopeList);
  const isFullScope = scopeList.length === 1 && (scopeList[0] === '.' || scopeList[0] === '' || scopeList[0] === './');
  const files = walk(root, scopeList);

  // Fast incremental check: only mutate/clone cache when a file actually changed
  let changed = 0;
  let timedOut = false;
  const changedEntries = new Map();
  const seen = new Set();
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if ((i & 63) === 0 && Date.now() > deadline) { timedOut = true; break; }
    const st = fs.statSync(file.abs, { throwIfNoEntry: false });
    if (!st) continue;
    const prev = cache.files[file.rel];
    seen.add(file.rel);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && Array.isArray(prev.chunks)) {
      continue;
    }
    const text = readText(file.abs);
    if (text == null) continue;
    changed++;
    changedEntries.set(file.rel, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      digest: fastHash64(text),
      chunks: chunkFile(file.rel, text),
    });
  }
  if (!isFullScope) {
    // Scoped search: return only files in scope without clobbering the full-repo disk cache!
    const scopedFiles = {};
    for (const rel of seen) {
      const entry = changedEntries.get(rel) || cache.files[rel];
      if (entry) scopedFiles[rel] = entry;
    }
    if (changed > 0) {
      for (const [rel, val] of changedEntries) cache.files[rel] = val;
      if (mem) mem.inverted = null;
    }
    return { version: VERSION, workspace: root, files: scopedFiles, builtAt: Date.now(), changed };
  }
  const cacheKeys = Object.keys(cache.files);
  const removed = [];
  if (!timedOut) {
    for (let i = 0; i < cacheKeys.length; i++) {
      if (!seen.has(cacheKeys[i])) { changed++; removed.push(cacheKeys[i]); }
    }
  }
  if (changed === 0 && mem && mem.cache === cache && cache.builtAt) {
    cache.changed = 0;
    if (mem.scopeKey !== scopeKey) {
      mem.scopeKey = scopeKey;
      mem.inverted = null;
    }
    if (!fs.existsSync(cachePath(root))) saveCache(root, cache);
    return cache;
  }
  const next = timedOut ? {} : { ...cache.files };
  if (timedOut) {
    for (const rel of seen) next[rel] = changedEntries.get(rel) || cache.files[rel];
  } else {
    for (const rel of removed) delete next[rel];
    for (const [rel, val] of changedEntries) next[rel] = val;
  }
  const result = { version: VERSION, workspace: root, files: next, builtAt: Date.now(), changed };
  if (changed || !mem || mem.scopeKey !== scopeKey) {
    BM25_RUNTIME.set(root, { cache: result, inverted: null, scopeKey });
  }
  if (changed || !fs.existsSync(cachePath(root))) saveCache(root, result);
  return result;
}

function buildInvertedIndex(chunksMap) {
  const docs = [];
  const postings = new Map(); // term -> Array<{ docIdx, tf }>
  const symIndex = new Map(); // symLower -> Array<docIdx>
  const fileEntries = [];     // { relLower, docIndices }
  let totalLen = 0;
  for (const rel of Object.keys(chunksMap)) {
    const relLower = rel.toLowerCase();
    const relTokens = tokenize(rel);
    const fileEntry = chunksMap[rel];
    const docIndices = [];
    for (const chunk of fileEntry.chunks) {
      let tfMap = chunk._tf;
      let docLen = chunk._len;
      if (!tfMap) {
        tfMap = new Map();
        tokenizeIntoTfMap(chunk.text, tfMap);
        for (let i = 0; i < relTokens.length; i++) {
          const tok = relTokens[i];
          tfMap.set(tok, (tfMap.get(tok) || 0) + 1);
        }
        docLen = 0;
        for (const c of tfMap.values()) docLen += c;
        if (!docLen) docLen = 1;
        Object.defineProperty(chunk, '_tf', { value: tfMap, enumerable: false, configurable: true });
        Object.defineProperty(chunk, '_len', { value: docLen, enumerable: false, configurable: true });
      }
      const docIdx = docs.length;
      const symLower = (chunk.symbol || '').toLowerCase();
      docs.push({ rel, relLower, symLower, chunk, length: docLen });
      docIndices.push(docIdx);
      if (symLower) {
        let sl = symIndex.get(symLower);
        if (!sl) { sl = []; symIndex.set(symLower, sl); }
        sl.push(docIdx);
      }
      totalLen += docLen;
      for (const [tok, tf] of tfMap) {
        let list = postings.get(tok);
        if (!list) { list = []; postings.set(tok, list); }
        list.push({ docIdx, tf });
      }
    }
    if (docIndices.length) fileEntries.push({ relLower, docIndices });
  }
  return {
    docs,
    postings,
    symIndex,
    fileEntries,
    avg: docs.length ? totalLen / docs.length : 1,
  };
}

function bm25(chunks, query, strategy, root) {
  const terms = queryTerms(query, strategy);
  let inv = null;
  if (root) {
    const mem = BM25_RUNTIME.get(root);
    if (mem && mem.inverted && mem.cache.files === chunks) {
      inv = mem.inverted;
    } else {
      inv = buildInvertedIndex(chunks);
      if (mem && mem.cache.files === chunks) mem.inverted = inv;
    }
  } else {
    inv = buildInvertedIndex(chunks);
  }
  const { docs, postings, symIndex, fileEntries, avg } = inv;
  const totalDocs = docs.length;
  if (!totalDocs) return [];

  const k1 = 1.2;
  const b = 0.75;
  const scores = new Map(); // docIdx -> { score, matched: [] }
  const ensure = (docIdx) => {
    let entry = scores.get(docIdx);
    if (!entry) { entry = { score: 0, matched: [] }; scores.set(docIdx, entry); }
    return entry;
  };

  // O(sum(|posting(term)|)) inverted posting-list lookup
  for (const t of terms) {
    const list = postings.get(t.term);
    if (list && list.length) {
      const n = list.length;
      const idf = Math.log(1 + (totalDocs - n + 0.5) / (n + 0.5));
      const idfW = t.weight * idf;
      for (let i = 0; i < list.length; i++) {
        const { docIdx, tf } = list[i];
        const doc = docs[docIdx];
        const entry = ensure(docIdx);
        entry.score += idfW * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * doc.length / avg));
        entry.matched.push(t.term);
      }
    }
    // O(1) exact symbol boost via symIndex
    const symHits = symIndex.get(t.term);
    if (symHits) {
      for (let i = 0; i < symHits.length; i++) {
        const entry = ensure(symHits[i]);
        entry.score += 6 * t.weight;
        entry.matched.push('symbol:' + t.term);
      }
    }
  }

  // File-level path boost (1 check per file instead of per chunk)
  for (let i = 0; i < fileEntries.length; i++) {
    const fe = fileEntries[i];
    let boost = 0;
    const pMatches = [];
    for (const t of terms) {
      if (fe.relLower.includes(t.term)) {
        boost += 3.5 * t.weight;
        pMatches.push('path:' + t.term);
      }
    }
    if (boost > 0) {
      for (const docIdx of fe.docIndices) {
        const entry = ensure(docIdx);
        entry.score += boost;
        for (const m of pMatches) entry.matched.push(m);
      }
    }
  }

  // Exact phrase bonus only on already-scored candidate docs
  const phrase = String(query).toLowerCase().trim();
  const hits = [];
  for (const [docIdx, entry] of scores) {
    if (entry.score <= 0) continue;
    const doc = docs[docIdx];
    let finalScore = entry.score;
    if (phrase && doc.chunk.text.toLowerCase().includes(phrase)) finalScore += 5;
    hits.push({
      path: doc.rel,
      from: doc.chunk.from,
      to: doc.chunk.to,
      symbol: doc.chunk.symbol,
      score: Number(finalScore.toFixed(3)),
      reason: [...new Set(entry.matched)].slice(0, 6).join(', '),
      snippet: excerpt(doc.chunk.text, terms),
    });
  }
  return hits;
}

function excerpt(text, terms) {
  const lines = String(text).split('\n');
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i].toLowerCase();
    let score = 0;
    for (const t of terms) if (lower.includes(t.term)) score += t.weight;
    if (score > bestScore) { bestScore = score; best = i; }
  }
  const start = Math.max(0, best - 4);
  return lines.slice(start, start + 15).join('\n');
}

function dedupe(hits) {
  const out = [];
  for (const hit of hits.sort((a, b) => b.score - a.score)) {
    const overlap = out.some((h) => h.path === hit.path
      && Math.min(h.to, hit.to) - Math.max(h.from, hit.from) >= 2);
    if (!overlap) out.push(hit);
  }
  return out;
}

function patternLimit(args) {
  return Math.max(1, Math.min(20, Number(args.limit) || 5));
}

function rgAvailable() {
  if (rgAvailable.cached != null) return rgAvailable.cached;
  try {
    const r = spawnSync('rg', ['--version'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    rgAvailable.cached = r.status === 0;
  } catch {
    rgAvailable.cached = false;
  }
  return rgAvailable.cached;
}

function makeMatcher(args) {
  const query = String(args.query || '');
  const caseSensitive = args.caseSensitive === true;
  if (args.match === 'regex') {
    let re;
    try {
      re = new RegExp(query, caseSensitive ? '' : 'i');
    } catch (e) {
      return { error: 'invalid regex: ' + e.message };
    }
    return {
      test: (line) => re.test(line),
      re,
      query,
      match: 'regex',
      caseSensitive,
      flags: caseSensitive ? [] : ['-i'],
      rg: ['-e', query],
    };
  }
  return {
    test: (line) => caseSensitive ? line.includes(query) : line.toLowerCase().includes(query.toLowerCase()),
    re: null,
    query,
    match: 'literal',
    caseSensitive,
    flags: caseSensitive ? [] : ['-i'],
    rg: ['-F', '-e', query],
  };
}

function hitFromLine(rel, lines, index, matchIndex, column, reason) {
  const from = Math.max(0, index - 1);
  const snippet = lines.slice(from, Math.min(lines.length, index + 2)).join('\n');
  return {
    path: rel,
    from: index + 1,
    to: index + 1,
    line: index + 1,
    column: column + 1,
    symbol: '',
    score: 10,
    reason,
    snippet,
    matchIndex,
  };
}

const NL_BYTE = 0x0a;

function isAsciiText(text) {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7f) return false;
  return true;
}

function hasNonAsciiBytes(buf) {
  for (let i = 0; i < buf.length; i++) if (buf[i] >= 0x80) return true;
  return false;
}

/*
 * Byte-level ASCII case folding with zero-allocation fast path when no A-Z
 * bytes exist in the buffer.
 */
function asciiFoldBuffer(buf) {
  let hasUpper = false;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b >= 65 && b <= 90) { hasUpper = true; break; }
  }
  if (!hasUpper) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    out[i] = (b >= 65 && b <= 90) ? (b | 32) : b;
  }
  return out;
}

function bufferLineBounds(buf, idx) {
  const lineStart = idx === 0 ? 0 : buf.lastIndexOf(NL_BYTE, idx - 1) + 1;
  const nl = buf.indexOf(NL_BYTE, idx);
  const lineEnd = nl === -1 ? buf.length : nl;
  return { lineStart, lineEnd };
}

function byteColumn(buf, lineStart, idx) {
  const prefix = buf.subarray(lineStart, idx);
  const col = hasNonAsciiBytes(prefix) ? prefix.toString('utf8').length : prefix.length;
  return col + 1;
}

function bufferSnippet(buf, lineStart, lineEnd, maxLen = 1200) {
  const start = lineStart < 2 ? 0 : buf.lastIndexOf(NL_BYTE, lineStart - 2) + 1;
  let end = lineEnd;
  if (end < buf.length) {
    const nextNl = buf.indexOf(NL_BYTE, end + 1);
    end = nextNl === -1 ? buf.length : nextNl;
  }
  return buf.subarray(start, end).toString('utf8').slice(0, maxLen);
}

function countOccurrences(hay, needle, start, end) {
  let count = 0;
  let at = start;
  const step = needle.length || 1;
  while (at < end) {
    at = hay.indexOf(needle, at);
    if (at === -1 || at >= end) break;
    count++;
    at += step;
  }
  return count;
}

/*
 * One file, one query, one pass. `displayBuf` keeps original bytes for text;
 * `hay` may be ASCII-folded (same length, same offsets) for case-insensitive.
 */
function scanLiteralBuffer(displayBuf, hay, needle, rel, limit, lineSnippet = false) {
  const hits = [];
  let truncated = false;
  let lineNo = 1;
  let lastNl = -1;
  let nlScan = 0;
  let from = 0;
  while (from <= hay.length) {
    const idx = hay.indexOf(needle, from);
    if (idx === -1) break;
    while (true) {
      const nl = hay.indexOf(NL_BYTE, nlScan);
      if (nl === -1 || nl >= idx) break;
      lineNo++;
      lastNl = nl;
      nlScan = nl + 1;
    }
    if (hits.length >= limit) { truncated = true; break; }
    const { lineStart, lineEnd } = bufferLineBounds(displayBuf, idx);
    const lineText = displayBuf.subarray(lineStart, lineEnd).toString('utf8');
    hits.push({
      path: rel,
      from: lineNo,
      to: lineNo,
      line: lineNo,
      column: byteColumn(displayBuf, lineStart, idx),
      symbol: '',
      score: 10,
      reason: lineSnippet ? 'literal match (grouped)' : 'literal match',
      snippet: lineSnippet ? lineText.trim().slice(0, 1200) : bufferSnippet(displayBuf, lineStart, lineEnd),
      matchText: lineText.trim().slice(0, 300),
      matchCount: countOccurrences(hay, needle, lineStart, lineEnd) || 1,
      matchIndex: idx,
    });
    // Match rg/legacy behavior: one hit per line, count all occurrences in it.
    from = lineEnd < hay.length ? lineEnd + 1 : hay.length + 1;
  }
  return { hits, truncated };
}

function nodeLiteralScanFast(root, args, allowed, signal) {
  const query = String(args.query || '');
  const caseSensitive = args.caseSensitive === true;
  const limit = patternLimit(args);
  const fold = !caseSensitive && /[A-Za-z]/.test(query);
  const needle = fold ? Buffer.from(query.toLowerCase(), 'utf8') : Buffer.from(query, 'utf8');
  const hits = [];
  let scanned = 0;
  let truncated = false;
  const deadline = Date.now() + Math.max(1000, Number(args.timeoutMs) || 10000);
  for (const rel of allowed) {
    if (signal && signal.aborted) return { ok: false, code: 'cancelled', error: 'cancelled' };
    if ((scanned & 31) === 0 && Date.now() > deadline) return { ok: false, code: 'timeout', error: 'search timed out' };
    if (hits.length >= limit) {
      // One more match anywhere means the result is truncated; no need to
      // build another hit object.
      let bufProbe;
      try { bufProbe = readBuffer(path.join(root, rel)); } catch { continue; }
      if (bufProbe == null) continue;
      scanned++;
      const hayProbe = fold ? asciiFoldBuffer(bufProbe) : bufProbe;
      if (hayProbe.indexOf(needle) !== -1) { truncated = true; break; }
      continue;
    }
    let buf;
    try { buf = readBuffer(path.join(root, rel)); } catch { continue; }
    if (buf == null) continue;
    scanned++;
    const hay = fold ? asciiFoldBuffer(buf) : buf;
    const result = scanLiteralBuffer(buf, hay, needle, rel, limit - hits.length);
    for (const hit of result.hits) hits.push(hit);
    if (result.truncated) { truncated = true; break; }
  }
  return {
    ok: true,
    data: {
      query,
      match: 'literal',
      backend: 'node',
      hits,
      truncated,
      scanned,
    },
  };
}

function nodeRegexScan(root, args, allowed, signal) {
  const source = String(args.query || '');
  const caseSensitive = args.caseSensitive === true;
  const flags = 'gm' + (caseSensitive ? '' : 'i');
  let re;
  let countRe;
  try {
    re = new RegExp(source, flags);
    countRe = new RegExp(source, 'g' + (caseSensitive ? '' : 'i'));
  } catch (e) {
    return { ok: false, code: 'invalid_args', error: 'invalid regex: ' + e.message };
  }
  const limit = patternLimit(args);
  const hits = [];
  let scanned = 0;
  let truncated = false;
  const deadline = Date.now() + Math.max(1000, Number(args.timeoutMs) || 10000);
  for (const rel of allowed) {
    if (signal && signal.aborted) return { ok: false, code: 'cancelled', error: 'cancelled' };
    if ((scanned & 15) === 0 && Date.now() > deadline) return { ok: false, code: 'timeout', error: 'search timed out' };
    let buf;
    try { buf = readBuffer(path.join(root, rel)); } catch { continue; }
    if (buf == null) continue;
    scanned++;
    const text = buf.toString('utf8');
    let lineNo = 1;
    let lastNl = -1;
    let nlScan = 0;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m[0].indexOf('\n') !== -1) {
        // The legacy scanner matched line-by-line; never match across lines.
        re.lastIndex = m.index + 1;
        continue;
      }
      while (true) {
        const nl = text.indexOf('\n', nlScan);
        if (nl === -1 || nl >= m.index) break;
        lineNo++;
        lastNl = nl;
        nlScan = nl + 1;
      }
      if (hits.length >= limit) { truncated = true; break; }
      const lineStart = lastNl + 1;
      const lineNl = text.indexOf('\n', m.index);
      const lineEnd = lineNl === -1 ? text.length : lineNl;
      const line = text.slice(lineStart, lineEnd);
      // Legacy matched a line including its trailing CR, so `$` sat after it.
      const column = m.index - lastNl + (m[0].length === 0 && text.charCodeAt(m.index) === 0x0d ? 1 : 0);
      const start = lineStart < 2 ? 0 : text.lastIndexOf('\n', lineStart - 2) + 1;
      let end = lineEnd;
      if (end < text.length) {
        const nextNl = text.indexOf('\n', end + 1);
        end = nextNl === -1 ? text.length : nextNl;
      }
      countRe.lastIndex = 0;
      let count = 0;
      let cm;
      while ((cm = countRe.exec(line))) {
        count++;
        if (cm[0].length === 0) countRe.lastIndex++;
      }
      hits.push({
        path: rel,
        from: lineNo,
        to: lineNo,
        line: lineNo,
        column,
        symbol: '',
        score: 10,
        reason: 'regex match',
        snippet: text.slice(start, end).slice(0, 1200),
        matchText: line.trim().slice(0, 300),
        matchCount: count || 1,
        matchIndex: m.index,
      });
      // One hit per line, like rg/legacy; continue at the next line start.
      re.lastIndex = lineEnd < text.length ? lineEnd + 1 : text.length + 1;
    }
    if (truncated) break;
  }
  return {
    ok: true,
    data: {
      query: source,
      match: 'regex',
      backend: 'node',
      hits,
      truncated,
      scanned,
    },
  };
}

// Exact legacy semantics for Unicode case-insensitive and multiline literals.
function nodePatternScanLegacy(root, args, allowed, signal) {
  const matcher = makeMatcher(args);
  if (matcher.error) return { ok: false, code: 'invalid_args', error: matcher.error };
  const limit = patternLimit(args);
  const hits = [];
  let scanned = 0;
  let truncated = false;
  const deadline = Date.now() + Math.max(1000, Number(args.timeoutMs) || 10000);
  for (const rel of allowed) {
    if (signal && signal.aborted) return { ok: false, code: 'cancelled', error: 'cancelled' };
    if ((scanned & 15) === 0 && Date.now() > deadline) return { ok: false, code: 'timeout', error: 'search timed out' };
    let text;
    try { text = readText(path.join(root, rel)); } catch { continue; }
    if (text == null) continue;
    scanned++;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let idx = -1;
      if (args.match === 'regex') {
        const m = line.match(matcher.re);
        idx = m ? m.index : -1;
      } else {
        idx = matcher.caseSensitive === true ? line.indexOf(args.query) : line.toLowerCase().indexOf(String(args.query).toLowerCase());
      }
      if (idx < 0) continue;
      hits.push(hitFromLine(rel, lines, i, idx, idx, args.match === 'regex' ? 'regex match' : 'literal match'));
      if (hits.length > limit) { truncated = true; break; }
    }
    if (hits.length > limit) break;
  }
  return {
    ok: true,
    data: {
      query: String(args.query),
      match: args.match,
      backend: 'node',
      hits: hydrateHits(root, hits.slice(0, limit), args),
      truncated: truncated || hits.length > limit,
      scanned,
    },
  };
}

function nodePatternScan(root, args, allowed, signal) {
  if (args.match === 'regex') return nodeRegexScan(root, args, allowed, signal);
  const query = String(args.query || '');
  if (query.includes('\n') || query.includes('\r')) {
    return nodePatternScanLegacy(root, args, allowed, signal);
  }
  if (args.caseSensitive !== true && !isAsciiText(query)) {
    return nodePatternScanLegacy(root, args, allowed, signal);
  }
  return nodeLiteralScanFast(root, args, allowed, signal);
}

function buildAllowedLookup(allowed) {
  if (process.platform !== 'darwin' || !allowed) return null;
  const map = new Map();
  for (const r of allowed) map.set(pathKey(r), r);
  return map;
}

function resolveAllowedRel(allowed, lookupMap, rel) {
  if (allowed.has(rel)) return rel;
  if (lookupMap) return lookupMap.get(pathKey(rel)) || null;
  return null;
}

function parseRgOutput(stdout, allowed, limit) {
  const hits = [];
  let truncated = false;
  const lookupMap = buildAllowedLookup(allowed);
  for (const raw of String(stdout || '').split('\n')) {
    if (!raw) continue;
    let m = raw.match(/^(.*?):(\d+):(\d+):(.*)$/);
    let rel;
    let line;
    let col;
    if (m) {
      rel = m[1]; line = Number(m[2]); col = Number(m[3]);
    } else {
      m = raw.match(/^(.*?):(\d+):(.*)$/);
      if (!m) continue;
      rel = m[1]; line = Number(m[2]); col = 1;
    }
    rel = rel.replace(/^\.\//, '').split(path.sep).join('/');
    const canonicalRel = resolveAllowedRel(allowed, lookupMap, rel);
    if (!canonicalRel) continue;
    hits.push({ path: canonicalRel, from: line, to: line, line, column: col, symbol: '', score: 10, snippet: '', reason: 'pattern match', matchIndex: 0 });
    if (hits.length > limit) { truncated = true; break; }
  }
  return { hits: hits.slice(0, limit), truncated };
}

function utf8ByteColToUtf16Col(line, byteCol1) {
  if (!line || byteCol1 <= 1) return 1;
  if (isAsciiText(line)) return Math.min(byteCol1, line.length + 1);
  let bytes = 0;
  const target = byteCol1 - 1;
  let i = 0;
  while (i < line.length && bytes < target) {
    const cp = line.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    const bLen = cp <= 0x7f ? 1 : (cp <= 0x7ff ? 2 : (cp <= 0xffff ? 3 : 4));
    bytes += bLen;
    i += step;
  }
  return i + 1;
}

function hydrateHits(root, hits, args) {
  const cache = new Map();
  const valid = [];
  for (const hit of hits) {
    let lines;
    if (cache.has(hit.path)) {
      lines = cache.get(hit.path);
    } else {
      let text = null;
      try { text = readText(path.join(root, hit.path)); } catch {}
      lines = text == null ? null : text.split('\n');
      cache.set(hit.path, lines);
    }
    if (!lines) continue;
    const idx = hit.line - 1;
    const line = lines[idx] || '';
    hit.column = utf8ByteColToUtf16Col(line, hit.column);
    const from = Math.max(0, idx - 1);
    hit.snippet = lines.slice(from, Math.min(lines.length, idx + 2)).join('\n').slice(0, 1200);
    hit.matchText = line.trim().slice(0, 300);
    let count = 0;
    if (args.match === 'regex') {
      try {
        const re = new RegExp(args.query, 'g' + (args.caseSensitive === true ? '' : 'i'));
        count = [...line.matchAll(re)].length;
      } catch {}
    } else {
      const hay = args.caseSensitive === true ? line : line.toLowerCase();
      const needle = args.caseSensitive === true ? args.query : String(args.query).toLowerCase();
      let at = 0;
      while (needle && (at = hay.indexOf(needle, at)) >= 0) { count++; at += Math.max(1, needle.length); }
    }
    hit.matchCount = count || 1;
    valid.push(hit);
  }
  return valid;
}

function relativeScopes(root, scope) {
  const list = Array.isArray(scope) && scope.length ? scope : ['.'];
  const out = [];
  for (const s of list) {
    const abs = path.resolve(root, String(s || '.'));
    const rel = toPosix(path.relative(root, abs));
    if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('../')) continue;
    out.push(rel === '.' ? '' : pathKey(rel));
  }
  return out;
}

function inScope(rel, scopes) {
  const key = pathKey(rel);
  return scopes.some((s) => s === '' || key === s || key.startsWith(s + '/'));
}

function preparePattern(root, args) {
  let candidates = null;
  let indexMeta = null;
  const queryText = String(args.query || '');
  // Unicode case-insensitive matching needs JS lowercasing, but the bloom is
  // ASCII-folded; skip the index so it can never hide such a match.
  const indexableQuery = args.caseSensitive === true || isAsciiText(queryText);
  if (args.match === 'literal' && queryText.length >= 3 && args.instant !== false && indexableQuery) {
    try {
      const built = ensureTrigramIndex(root, { maxMs: Number(args.indexMaxMs) || 3000 });
      if (built.complete) {
        const found = trigramCandidates(built.index, args.query);
        if (found !== null) {
          // ensureTrigramIndex just refreshed the index from walk(), so every
          // candidate already passed ignore/extension/secret/existence checks.
          // Scope is the only remaining filter; skip the full tree walk.
          const scopes = relativeScopes(root, args.scope);
          candidates = found.filter((rel) => inScope(rel, scopes));
          indexMeta = {
            used: true,
            files: built.files,
            updated: built.updated,
            candidates: candidates.length,
            durationMs: built.durationMs,
          };
          return { allowed: new Set(candidates), candidates, indexMeta };
        }
      } else {
        indexMeta = {
          used: false,
          fallback: 'index incomplete',
          files: built.files,
          updated: built.updated,
        };
      }
    } catch (e) {
      indexMeta = { used: false, fallback: e.message };
    }
  } else if (args.match === 'regex' && args.instant !== false && indexableQuery) {
    // Zoekt-style regex literal extraction: intersect Bloom candidates across
    // guaranteed literals so regex scans skip non-matching files with zero false negatives.
    const literals = extractRegexLiterals(queryText);
    if (literals.length) {
      try {
        const built = ensureTrigramIndex(root, { maxMs: Number(args.indexMaxMs) || 3000 });
        if (built.complete) {
          let intersected = null;
          for (const lit of literals) {
            const found = trigramCandidates(built.index, lit);
            if (found === null) { intersected = null; break; }
            if (intersected === null) intersected = new Set(found);
            else {
              const nextSet = new Set();
              for (const rel of found) if (intersected.has(rel)) nextSet.add(rel);
              intersected = nextSet;
            }
          }
          if (intersected !== null) {
            const scopes = relativeScopes(root, args.scope);
            candidates = [...intersected].filter((rel) => inScope(rel, scopes));
            // Keep indexMeta.used = false for regex parity while exposing regexPrefilter metrics
            indexMeta = {
              used: false,
              regexPrefilter: true,
              literals,
              files: built.files,
              candidates: candidates.length,
              durationMs: built.durationMs,
            };
            return { allowed: new Set(candidates), candidates, indexMeta };
          }
        }
      } catch {}
    }
  }
  const allowedFiles = walk(root, args.scope || ['.']);
  const allowed = new Set(allowedFiles.map((f) => f.rel));
  return { allowed, candidates, indexMeta };
}

function searchPatternSync(root, args) {
  const { allowed, candidates, indexMeta } = preparePattern(root, args);
  const scanSet = candidates !== null ? new Set(candidates) : allowed;
  if (candidates !== null && candidates.length === 0) {
    return {
      ok: true,
      data: {
        query: String(args.query), match: args.match, backend: 'index',
        hits: [], truncated: false, scanned: 0, index: indexMeta,
      },
    };
  }
  if (args.backend === 'node' || !rgAvailable()) {
    const result = nodePatternScan(root, args, scanSet, null);
    if (result.ok) result.data.index = indexMeta;
    return result;
  }
  const matcher = makeMatcher(args);
  if (matcher.error) return { ok: false, code: 'invalid_args', error: matcher.error };
  const limit = patternLimit(args);
  const targets = (candidates !== null && candidates.length <= RG_MAX_TARGETS) ? candidates : ['.'];
  const rgArgs = ['-n', '--column', '--no-heading', '--color', 'never', '--no-messages', '-H', ...matcher.flags, ...matcher.rg, '--', ...targets];
  const started = Date.now();
  const r = spawnSync('rg', rgArgs, {
    cwd: root,
    encoding: 'utf8',
    timeout: Math.max(1000, Number(args.timeoutMs) || 10000),
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error && r.error.code === 'ETIMEDOUT') {
    return { ok: false, code: 'timeout', error: 'search timed out' };
  }
  if (r.error) {
    const result = nodePatternScan(root, args, scanSet, null);
    if (result.ok) result.data.index = indexMeta;
    return result;
  }
  if (r.status != null && ![0, 1].includes(r.status)) {
    return { ok: false, code: 'tool_error', error: 'rg failed: ' + String(r.stderr || '').slice(0, 500) };
  }
  const parsed = parseRgOutput(r.stdout, allowed, limit);
  return {
    ok: true,
    data: {
      query: String(args.query),
      match: args.match,
      backend: 'rg',
      hits: hydrateHits(root, parsed.hits, args),
      truncated: parsed.truncated,
      scanned: scanSet.size,
      index: indexMeta,
      durationMs: Date.now() - started,
    },
  };
}

async function searchPatternAsync(root, args, opts = {}) {
  root = canonicalRoot(root);
  const query = String((args && args.query) || '').trim().slice(0, 500);
  if (!query) return { ok: false, code: 'invalid_args', error: 'query is required' };
  args = { ...args, query };
  const { allowed, candidates, indexMeta } = preparePattern(root, args);
  const scanSet = candidates !== null ? new Set(candidates) : allowed;
  if (candidates !== null && candidates.length === 0) {
    return {
      ok: true,
      data: {
        query: String(args.query), match: args.match, backend: 'index',
        hits: [], truncated: false, scanned: 0, index: indexMeta,
      },
    };
  }
  if (args.backend === 'node' || !rgAvailable()) {
    const result = nodePatternScan(root, args, scanSet, opts.signal);
    if (result.ok) result.data.index = indexMeta;
    return result;
  }
  const matcher = makeMatcher(args);
  if (matcher.error) return { ok: false, code: 'invalid_args', error: matcher.error };
  const limit = patternLimit(args);
  const targets = (candidates !== null && candidates.length <= RG_MAX_TARGETS) ? candidates : ['.'];
  const rgArgs = ['-n', '--column', '--no-heading', '--color', 'never', '--no-messages', '-H', ...matcher.flags, ...matcher.rg, '--', ...targets];
  return await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let timer = null;
    const onAbort = () => {
      try { if (child) child.kill('SIGKILL'); } catch {}
      finish({ ok: false, code: 'cancelled', error: 'cancelled' });
    };
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (opts.signal) {
        try { opts.signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve(value);
    };
    let child;
    try {
      child = spawn('rg', rgArgs, {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
        signal: opts.signal,
      });
    } catch (e) {
      const fallback = nodePatternScan(root, args, scanSet, opts.signal);
      if (fallback.ok) fallback.data.index = indexMeta;
      finish(fallback);
      return;
    }
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, code: 'timeout', error: 'search timed out' });
    }, Math.max(1000, Number(opts.timeoutMs || args.timeoutMs) || 10000));
    if (typeof timer.unref === 'function') timer.unref();
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (b) => { if (stdout.length <= 8 * 1024 * 1024) stdout += b.toString('utf8'); else { try { child.kill('SIGKILL'); } catch {} } });
    child.stderr.on('data', (b) => { if (stderr.length < 64 * 1024) stderr += b.toString('utf8'); });
    child.on('error', (e) => {
      if (opts.signal && opts.signal.aborted) finish({ ok: false, code: 'cancelled', error: 'cancelled' });
      else {
        const fallback = nodePatternScan(root, args, scanSet, opts.signal);
        if (fallback.ok) fallback.data.index = indexMeta;
        finish(fallback);
      }
    });
    child.on('close', (code) => {
      if (opts.signal && opts.signal.aborted) {
        finish({ ok: false, code: 'cancelled', error: 'cancelled' });
        return;
      }
      if (code != null && ![0, 1].includes(code)) {
        finish({ ok: false, code: 'tool_error', error: 'rg failed: ' + stderr.slice(0, 500) });
        return;
      }
      const parsed = parseRgOutput(stdout, allowed, limit);
      finish({
        ok: true,
        data: {
          query: String(args.query),
          match: args.match,
          backend: 'rg',
          hits: hydrateHits(root, parsed.hits, args),
          truncated: parsed.truncated,
          scanned: scanSet.size,
          index: indexMeta,
        },
      });
    });
  });
}

async function searchPatternGroupAsync(root, args, opts = {}) {
  root = canonicalRoot(root);
  const queries = Array.isArray(args.queries)
    ? args.queries.filter((q) => q && q.query && q.id != null && !PROTO_KEYS.has(String(q.id)))
    : [];
  if (!queries.length) return { ok: true, data: { groups: {}, scans: 0, backend: 'none' } };
  const limit = Math.max(1, Math.min(20, Number(args.limit) || 5));
  const caseSensitive = args.caseSensitive === true;
  const groups = {};
  for (const q of queries) groups[String(q.id)] = { hits: [], truncated: false };

  // Trigram union prefilter for grouped literal queries: skips 95%+ of non-matching files!
  let allowed = null;
  let candidateList = null;
  const allIndexable = args.instant !== false && queries.every((q) => {
    const s = String(q.query || '');
    return s.length >= 3 && (caseSensitive || isAsciiText(s)) && !s.includes('\n') && !s.includes('\r');
  });
  if (allIndexable) {
    try {
      const built = ensureTrigramIndex(root, { maxMs: Number(args.indexMaxMs) || 3000 });
      if (built.complete) {
        const union = new Set();
        let ok = true;
        for (const q of queries) {
          const found = trigramCandidates(built.index, q.query);
          if (found === null) { ok = false; break; }
          for (const rel of found) union.add(rel);
        }
        if (ok) {
          const scopes = relativeScopes(root, args.scope);
          candidateList = [...union].filter((rel) => inScope(rel, scopes));
          allowed = new Set(candidateList);
        }
      }
    } catch {}
  }
  if (!allowed) {
    const allowedFiles = walk(root, args.scope || ['.']);
    allowed = new Set(allowedFiles.map((f) => f.rel));
  }
  if (candidateList !== null && candidateList.length === 0) {
    return { ok: true, data: { groups, scans: 1, backend: 'index', scanned: 0 } };
  }
  let backend = 'node';
  let scanned = 0;

  const assign = (rel, lineNo, col, line, subset = queries) => {
    const hay = caseSensitive ? line : line.toLowerCase();
    for (const q of subset) {
      const needle = caseSensitive ? String(q.query) : String(q.query).toLowerCase();
      if (!hay.includes(needle)) continue;
      if (groups[q.id].hits.length >= limit) {
        groups[q.id].truncated = true;
        continue;
      }
      const idx = hay.indexOf(needle);
      let count = 0;
      let at = 0;
      while (needle && (at = hay.indexOf(needle, at)) >= 0) { count++; at += Math.max(1, needle.length); }
      groups[q.id].hits.push({
        path: rel, from: lineNo, to: lineNo, line: lineNo, column: idx + 1,
        symbol: '', score: 10, reason: 'literal match (grouped)', snippet: line.trim().slice(0, 1200),
        matchText: line.trim().slice(0, 300), matchCount: count || 1,
      });
    }
  };

  if (args.backend !== 'node' && rgAvailable()) {
    backend = 'rg';
    const rgArgs = ['-n', '--column', '--no-heading', '--color', 'never', '--no-messages', '-H', '-F'];
    if (!caseSensitive) rgArgs.push('-i');
    for (const q of queries) rgArgs.push('-e', String(q.query));
    if (candidateList !== null && candidateList.length <= RG_MAX_TARGETS) rgArgs.push('--', ...candidateList);
    else rgArgs.push('--', '.');
    let rgErr = null;
    const stdout = await new Promise((resolve, reject) => {
      let out = '';
      let child;
      let settled = false;
      let timer = null;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (opts.signal) { try { opts.signal.removeEventListener('abort', onAbort); } catch {} }
        fn(val);
      };
      const onAbort = () => {
        try { if (child) child.kill('SIGKILL'); } catch {}
        const err = new Error('cancelled');
        err.code = 'cancelled';
        done(reject, err);
      };
      try {
        child = spawn('rg', rgArgs, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], signal: opts.signal });
      } catch (e) {
        done(reject, e);
        return;
      }
      timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        const err = new Error('timeout');
        err.code = 'timeout';
        done(reject, err);
      }, Math.max(1000, Number(opts.timeoutMs) || 10000));
      if (typeof timer.unref === 'function') timer.unref();
      if (opts.signal) {
        if (opts.signal.aborted) { onAbort(); return; }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      child.stdout.on('data', (b) => {
        if (out.length <= 8 * 1024 * 1024) out += b.toString('utf8');
        else { try { child.kill('SIGKILL'); } catch {} }
      });
      child.on('error', (e) => done(reject, e));
      child.on('close', (code) => {
        if (code != null && ![0, 1].includes(code)) done(reject, new Error('rg failed'));
        else done(resolve, out);
      });
    }).catch((e) => { rgErr = e; return null; });
    if (rgErr && (rgErr.code === 'cancelled' || (opts.signal && opts.signal.aborted))) {
      return { ok: false, code: 'cancelled', error: 'cancelled' };
    }
    if (rgErr && rgErr.code === 'timeout') {
      return { ok: false, code: 'timeout', error: 'search timed out' };
    }
    if (stdout != null) {
      const lookupMap = buildAllowedLookup(allowed);
      for (const raw of stdout.split('\n')) {
        if (!raw) continue;
        let m = raw.match(/^(.*?):(\d+):(\d+):(.*)$/);
        let rel, lineNo, col, line;
        if (m) { rel = m[1]; lineNo = Number(m[2]); col = Number(m[3]); line = m[4]; }
        else {
          m = raw.match(/^(.*?):(\d+):(.*)$/);
          if (!m) continue;
          rel = m[1]; lineNo = Number(m[2]); col = 1; line = m[3];
        }
        rel = rel.replace(/^\.\//, '').split(path.sep).join('/');
        const canonicalRel = resolveAllowedRel(allowed, lookupMap, rel);
        if (!canonicalRel) continue;
        assign(canonicalRel, lineNo, col, line);
      }
      scanned = allowed.size;
      return { ok: true, data: { groups, scans: 1, backend, scanned } };
    }
    backend = 'node';
  }

  const fastQueries = [];
  const slowQueries = [];
  for (const q of queries) {
    const query = String(q.query);
    const ascii = isAsciiText(query) && !query.includes('\n') && !query.includes('\r');
    if (caseSensitive || ascii) {
      const fold = !caseSensitive && /[A-Za-z]/.test(query);
      fastQueries.push({
        id: q.id,
        needle: fold ? Buffer.from(query.toLowerCase(), 'utf8') : Buffer.from(query, 'utf8'),
        fold,
      });
    } else {
      slowQueries.push(q);
    }
  }

  for (const rel of allowed) {
    if (opts.signal && opts.signal.aborted) return { ok: false, code: 'cancelled', error: 'cancelled' };
    if (queries.every((q) => groups[String(q.id)].hits.length >= limit && groups[String(q.id)].truncated)) break;
    let buf;
    try { buf = readBuffer(path.join(root, rel)); } catch { continue; }
    if (buf == null || !buf.length) continue;
    scanned++;
    let folded = null;
    for (const fq of fastQueries) {
      const group = groups[String(fq.id)];
      if (group.hits.length >= limit && group.truncated) continue;
      const hay = fq.fold ? (folded || (folded = asciiFoldBuffer(buf))) : buf;
      const result = scanLiteralBuffer(buf, hay, fq.needle, rel, limit - group.hits.length, true);
      for (const hit of result.hits) group.hits.push(hit);
      if (result.truncated) group.truncated = true;
    }
    if (slowQueries.length) {
      const lines = buf.toString('utf8').split('\n');
      for (let i = 0; i < lines.length; i++) assign(rel, i + 1, 1, lines[i], slowQueries);
    }
  }
  return { ok: true, data: { groups, scans: 1, backend, scanned } };
}

let semanticMod = null;
function getSemanticIndex() {
  if (semanticMod === false) return null;
  if (semanticMod) return semanticMod;
  try { semanticMod = require('./semantic-index'); return semanticMod; } catch { semanticMod = false; return null; }
}

function search(root, args = {}) {
  root = canonicalRoot(root);
  const query = String(args.query || '').trim().slice(0, 500);
  if (!query) return { ok: false, code: 'invalid_args', error: 'query is required' };
  if (args.match === 'literal' || args.match === 'regex') {
    return searchPatternSync(root, { ...args, query });
  }
  const strategy = ['auto', 'lexical', 'hybrid', 'semantic'].includes(args.strategy) ? args.strategy : 'auto';
  const limit = Math.max(1, Math.min(10, Number(args.limit) || 5));
  const scope = Array.isArray(args.scope) ? args.scope : (args.scope ? [args.scope] : ['.']);
  const started = Date.now();
  const cache = buildCache(root, scope, { buildTimeoutMs: Number(args.buildTimeoutMs) || 5000 });
  const terms = queryTerms(query, 'lexical');
  const exact = [];
  const mem = BM25_RUNTIME.get(root);
  if (mem && mem.inverted && mem.cache.files === cache.files) {
    const feList = mem.inverted.fileEntries;
    const docs = mem.inverted.docs;
    for (let i = 0; i < feList.length; i++) {
      const fe = feList[i];
      if (terms.some((t) => fe.relLower.includes(t.term)) && fe.docIndices.length) {
        const doc = docs[fe.docIndices[0]];
        exact.push({
          path: doc.rel, from: doc.chunk.from, to: doc.chunk.to, symbol: doc.chunk.symbol,
          score: 9, reason: 'exact path', snippet: excerpt(doc.chunk.text, terms),
        });
      }
    }
  } else {
    for (const rel of Object.keys(cache.files)) {
      const lower = rel.toLowerCase();
      if (terms.some((t) => lower.includes(t.term))) {
        for (const chunk of cache.files[rel].chunks.slice(0, 1)) {
          exact.push({
            path: rel, from: chunk.from, to: chunk.to, symbol: chunk.symbol,
            score: 9, reason: 'exact path', snippet: excerpt(chunk.text, terms),
          });
        }
      }
    }
  }
  const mode = strategy === 'auto' && exact.length ? 'lexical' : strategy;
  let hits;
  if (mode === 'semantic') {
    const sem = getSemanticIndex();
    const semHits = sem ? sem.semanticSearch(cache.files, query, root, { limit }) : [];
    hits = dedupe([...exact, ...semHits]).slice(0, limit);
  } else {
    const bmHits = dedupe([...exact, ...bm25(cache.files, query, mode === 'auto' ? 'hybrid' : mode, root)]);
    const topScore = bmHits[0] ? bmHits[0].score : 0;
    if (mode === 'hybrid' && (bmHits.length < Math.min(limit, 3) || topScore < 2.5)) {
      const sem = getSemanticIndex();
      if (sem) {
        const semHits = sem.semanticSearch(cache.files, query, root, { limit: limit * 2 });
        if (semHits.length) {
          hits = sem.fuseRRF([bmHits, semHits], { limit });
        } else {
          hits = bmHits.slice(0, limit);
        }
      } else {
        hits = bmHits.slice(0, limit);
      }
    } else {
      hits = bmHits.slice(0, limit);
    }
  }
  return {
    ok: true,
    data: {
      query,
      strategy: mode,
      hits,
      index: {
        files: Object.keys(cache.files).length,
        changed: cache.changed,
        builtAt: cache.builtAt,
        durationMs: Date.now() - started,
      },
    },
  };
}

function lineHash2(line) {
  let h = 0x811c9dc5;
  const s = String(line || '').trim();
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  }
  return ((h >>> 0) & 0xff).toString(16).padStart(2, '0');
}

function read(root, args = {}) {
  root = canonicalRoot(root);
  const rel = String(args.path || '').replace(/^\.\//, '');
  if (!rel) return { ok: false, code: 'invalid_args', error: 'path is required' };
  const abs = path.resolve(root, rel);
  if (!isInside(root, abs)) return { ok: false, code: 'out_of_scope', error: 'path is outside workspace' };
  let real;
  try { real = nativeRealpath(abs); } catch { return { ok: false, code: 'not_found', error: 'file not found' }; }
  if (!isInside(root, real)) return { ok: false, code: 'out_of_scope', error: 'symlink escapes workspace' };
  const normReqRel = toPosix(path.relative(root, abs));
  const realRel = toPosix(path.relative(root, real));
  const matcher = ignore.getIgnoreMatcher(root);
  if (
    SKIP_RE.test(normReqRel) || SKIP_RE.test(realRel) ||
    READ_BLOCKED_RE.test(normReqRel) || READ_BLOCKED_RE.test(realRel) ||
    matcher.isCursorIgnored(normReqRel, false) || matcher.isCursorIgnored(realRel, false)
  ) {
    return { ok: false, code: 'policy_denied', error: 'blocked by .cursorignore / secret filter: ' + realRel };
  }
  const text = readText(real);
  if (text == null) return { ok: false, code: 'tool_error', error: 'not a readable text file' };
  const digest = 'sha256:' + sha256(text);
  if (args.expectedDigest && String(args.expectedDigest) !== digest) {
    return { ok: false, code: 'stale_revision', error: 'digest mismatch', data: { digest } };
  }
  const lines = text.split('\n');
  const totalLines = lines.length;
  let rawFrom = args.from !== undefined && args.from !== null && args.from !== '' ? Math.trunc(Number(args.from)) : 1;
  let rawTo = args.to !== undefined && args.to !== null && args.to !== '' ? Math.trunc(Number(args.to)) : totalLines;
  if (!Number.isFinite(rawFrom) || rawFrom < 1) rawFrom = 1;
  if (!Number.isFinite(rawTo) || rawTo < 1) rawTo = totalLines;
  if (args.from !== undefined && args.to !== undefined && rawTo < rawFrom) {
    [rawFrom, rawTo] = [rawTo, rawFrom];
  }
  const maxLines = Math.max(20, Math.min(800, Number(args.maxLines) || 400));
  if (rawFrom > totalLines) {
    return {
      ok: true,
      data: {
        path: toPosix(path.relative(root, real)),
        from: rawFrom,
        to: rawFrom - 1,
        totalLines,
        digest,
        text: '',
        truncated: false,
      },
    };
  }
  const from = Math.max(1, rawFrom);
  let to = Math.min(totalLines, rawTo);
  if (to < from) to = from;
  const truncated = to - from + 1 > maxLines;
  if (truncated) to = from + maxLines - 1;
  const slice = lines.slice(from - 1, to);
  let body;
  if (args.hashlines === true) {
    body = slice.map((line, i) => (from + i) + ':' + lineHash2(line) + '|' + line).join('\n');
  } else if (args.numbered === true) {
    body = slice.map((line, i) => (from + i) + '|' + line).join('\n');
  } else {
    body = slice.join('\n');
  }
  return {
    ok: true,
    data: {
      path: toPosix(path.relative(root, real)),
      from,
      to,
      totalLines: lines.length,
      digest,
      text: body,
      truncated,
    },
  };
}

function list(root, args = {}) {
  const scope = Array.isArray(args.scope) ? args.scope : (args.scope ? [args.scope] : ['.']);
  const limit = Math.max(1, Math.min(500, Number(args.limit) || 120));
  const depth = Math.max(0, Math.min(12, Number(args.depth) || 4));
  const files = walk(root, scope, depth).slice(0, limit).map((f) => f.rel);
  return { ok: true, data: { files, truncated: files.length >= limit } };
}

module.exports = {
  VERSION,
  tokenize,
  queryTerms,
  splitCamel,
  sha256,
  lineHash2,
  extractRegexLiterals,
  search,
  searchPatternAsync,
  searchPatternGroupAsync,
  ensureTrigramIndex,
  trigramCandidates,
  updateTrigramFiles,
  read,
  list,
  walk,
  invalidateWalkCache,
  cachePath,
  trigramPath,
  resetTrigramCache,
  pathKey,
};
