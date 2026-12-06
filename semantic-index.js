'use strict';

/*
 * Hybrid Semantic + Sparse TF-IDF + Engineering Concept Graph + RRF Search
 *
 * Bridges the lexical gap when a query asks conceptually (or in Vietnamese/English
 * domain phrasing) without sharing exact identifier spellings with the code:
 *   1. Bidirectional Engineering Concept Graph (auth, retry/idempotency, locking,
 *      caching, patching/rollback, streaming/SSE, database/tx, Vietnamese hints)
 *   2. Character 4-gram + Subword Sparse TF-IDF Cosine Vectorizer (in-memory cached)
 *   3. Optional SHA-256 content-addressed Dense Embedding adapter (`HARNESS_EMBED_URL`)
 *   4. Reciprocal Rank Fusion (`fuseRRF`) over lexical BM25F + semantic lists
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_EMBED_CACHE_ENTRIES = 5000;

const CONCEPT_GROUPS = [
  ['auth', 'authentication', 'login', 'signin', 'jwt', 'bearer', 'token', 'oauth', 'session', 'credential', 'permission', 'rbac', 'acl', 'xacthuc', 'dangnhap'],
  ['retry', 'backoff', 'jitter', 'idempotent', 'idempotency', 'dedup', 'deduplicate', 'double', 'twice', 'pay', 'paying', 'payment', 'billing', 'charge', 'duplicate', 'attempt', 'rate', 'limit', 'throttle', '429', 'circuit', 'breaker', 'thulai'],
  ['lock', 'mutex', 'semaphore', 'atomic', 'race', 'concurrent', 'concurrency', 'thread', 'deadlock', 'sync', 'synchronize', 'khoa', 'dongbo'],
  ['cache', 'memo', 'memoize', 'ttl', 'evict', 'lru', 'stale', 'invalidate', 'warm', 'snapshot', 'bonhodem', 'dem'],
  ['patch', 'diff', 'hunk', 'merge', 'rollback', 'revert', 'transaction', 'restore', 'checkpoint', 'khoiphuc', 'sua'],
  ['stream', 'sse', 'socket', 'pipe', 'chunk', 'buffer', 'flush', 'drain', 'backpressure', 'stdio', 'luong'],
  ['parse', 'tokenize', 'lex', 'ast', 'syntax', 'grammar', 'outline', 'symbol', 'definition', 'phantichtuphap'],
  ['error', 'exception', 'stack', 'trace', 'crash', 'fail', 'failure', 'fault', 'panic', 'timeout', 'abort', 'loi'],
  ['database', 'sql', 'query', 'migration', 'schema', 'index', 'cursor', 'commit', 'pool', 'cosodulieu'],
  ['test', 'spec', 'assert', 'expect', 'mock', 'stub', 'fixture', 'verify', 'coverage', 'kiemthu'],
  ['encrypt', 'decrypt', 'hash', 'sha256', 'hmac', 'sign', 'signature', 'salt', 'cipher', 'secret', 'mahoa'],
  ['route', 'router', 'endpoint', 'controller', 'middleware', 'handler', 'request', 'response', 'webhook', 'http'],
  ['sandbox', 'seatbelt', 'bwrap', 'bubblewrap', 'chroot', 'container', 'docker', 'isolate', 'isolation', 'jail', 'seccomp', 'namespace', 'cachly'],
  ['queue', 'worker', 'job', 'task', 'schedule', 'cron', 'delay', 'async', 'background', 'dispatch', 'hangdoi'],
  ['dag', 'graph', 'node', 'edge', 'topo', 'topological', 'dependency', 'cycle', 'pagerank', 'dothi'],
  ['search', 'grep', 'ripgrep', 'trigram', 'bm25', 'tfidf', 'vector', 'embedding', 'semantic', 'rank', 'fuzzy', 'timkiem'],
  ['lsp', 'language', 'server', 'diagnostic', 'hover', 'definition', 'reference', 'completion', 'typecheck', 'compiler', 'lint'],
  ['git', 'branch', 'commit', 'worktree', 'stash', 'cherry', 'rebase', 'blame', 'checkout', 'clone'],
  ['file', 'filesystem', 'path', 'symlink', 'realpath', 'traversal', 'directory', 'glob', 'ignore', 'chmod', 'tep'],
  ['config', 'env', 'setting', 'option', 'flag', 'cli', 'argument', 'profile', 'cauhinh'],
  ['log', 'logger', 'audit', 'metric', 'telemetry', 'monitor', 'health', 'status', 'nhatky'],
  ['serialize', 'json', 'yaml', 'toml', 'xml', 'protobuf', 'encode', 'decode', 'marshal', 'unmarshal'],
  ['memory', 'heap', 'oom', 'leak', 'gc', 'cap', 'quota', 'budget', 'truncate', 'trim', 'compact', 'bonho'],
  ['process', 'spawn', 'exec', 'child', 'subagent', 'daemon', 'pid', 'signal', 'kill', 'sigterm', 'sigkill', 'shell', 'bash', 'tientrinh'],
  ['ui', 'tui', 'terminal', 'render', 'screen', 'pane', 'layout', 'prompt', 'input', 'keyboard', 'giaodien'],
  ['browser', 'cdp', 'playwright', 'page', 'tab', 'dom', 'cookie', 'chrome', 'edge', 'trinhduyet'],
  ['notify', 'event', 'emit', 'listener', 'subscribe', 'publish', 'hook', 'trigger', 'callback', 'thongbao'],
  ['sort', 'filter', 'paginate', 'offset', 'batch', 'group', 'aggregate', 'sapxep'],
];

function foldBasic(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

const CONCEPT_MAP = new Map();
for (let g = 0; g < CONCEPT_GROUPS.length; g++) {
  const group = CONCEPT_GROUPS[g].map((t) => foldBasic(t)).filter(Boolean);
  for (const term of group) {
    if (!CONCEPT_MAP.has(term)) CONCEPT_MAP.set(term, new Set());
    const bag = CONCEPT_MAP.get(term);
    for (const peer of group) {
      if (peer !== term) bag.add(peer);
    }
  }
}

function extractSubwords(text) {
  const norm = foldBasic(text);
  const words = norm.match(/[a-z0-9_]+/g) || [];
  const counts = new Map();
  const inc = (k, w = 1) => {
    if (!k || k.length < 2) return;
    counts.set(k, (counts.get(k) || 0) + w);
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    inc(w, 1.5);
    // Split snake_case & camel fragments (raw already lowercase after foldBasic, use original too)
    for (const part of w.split('_')) {
      if (part.length >= 2 && part !== w) inc(part, 1.2);
      if (part.length >= 5) {
        for (let j = 0; j + 4 <= part.length; j++) {
          inc('#' + part.slice(j, j + 4), 0.35);
        }
      }
    }
  }
  // CamelCase preservation from original text before lowercasing
  const camelMatches = String(text || '').match(/[A-Za-z][a-z0-9]+|[A-Z]+(?=[A-Z][a-z]|\b)/g) || [];
  for (let i = 0; i < camelMatches.length; i++) {
    const c = camelMatches[i].toLowerCase();
    if (c.length >= 2) inc(c, 1.0);
  }
  return counts;
}

function expandConcepts(termsMap, cooccurMap) {
  const expanded = new Map();
  for (const [term, w] of termsMap) {
    expanded.set(term, Math.max(expanded.get(term) || 0, w));
    const peers = CONCEPT_MAP.get(term);
    if (peers) {
      for (const peer of peers) {
        const boost = w * 0.65;
        if (boost > (expanded.get(peer) || 0)) expanded.set(peer, boost);
      }
    }
    if (cooccurMap) {
      const learned = cooccurMap.get(term);
      if (learned) {
        for (let i = 0; i < learned.length; i++) {
          const [peer, relW] = learned[i];
          const boost = w * 0.45 * relW;
          if (boost > (expanded.get(peer) || 0)) expanded.set(peer, boost);
        }
      }
    }
  }
  return expanded;
}

function buildCooccurrence(docs, df, N) {
  // Corpus-level statistical PMI co-occurrence expansion for repo-specific vocabulary.
  // Capped to top-20 informative terms per chunk so build stays O(N) & sub-millisecond.
  const cooccur = new Map();
  if (N < 2) return cooccur;
  const maxDf = Math.max(2, Math.floor(N * 0.65));
  const pairCounts = new Map(); // "a\0b" -> count
  const maxPairs = 80000;
  for (let i = 0; i < docs.length; i++) {
    const raw = docs[i].rawVec;
    const terms = [];
    for (const term of raw.keys()) {
      if (term.startsWith('#') || term.length < 3) continue;
      const d = df.get(term) || 0;
      if (d >= 1 && d <= maxDf) terms.push({ term, d });
    }
    if (terms.length < 2) continue;
    terms.sort((a, b) => a.d - b.d);
    const top = terms.slice(0, 18);
    for (let a = 0; a < top.length; a++) {
      for (let b = a + 1; b < top.length; b++) {
        const ta = top[a].term;
        const tb = top[b].term;
        const key = ta < tb ? (ta + '\0' + tb) : (tb + '\0' + ta);
        const cur = pairCounts.get(key);
        if (cur !== undefined) {
          pairCounts.set(key, cur + 1);
        } else if (pairCounts.size < maxPairs) {
          pairCounts.set(key, 1);
        }
      }
    }
  }
  const minCo = N >= 6 ? 2 : 1;
  const perTerm = new Map();
  for (const [key, cnt] of pairCounts) {
    if (cnt < minCo) continue;
    const sep = key.indexOf('\0');
    const a = key.slice(0, sep);
    const b = key.slice(sep + 1);
    const dfa = df.get(a) || 1;
    const dfb = df.get(b) || 1;
    const pmi = Math.log((cnt * N) / (dfa * dfb));
    if (pmi <= 0.25) continue;
    const normW = Math.min(1, pmi / 4);
    let la = perTerm.get(a);
    if (!la) { la = []; perTerm.set(a, la); }
    la.push([b, normW]);
    let lb = perTerm.get(b);
    if (!lb) { lb = []; perTerm.set(b, lb); }
    lb.push([a, normW]);
  }
  for (const [term, list] of perTerm) {
    list.sort((x, y) => y[1] - x[1]);
    cooccur.set(term, list.slice(0, 6));
  }
  return cooccur;
}

const SEMANTIC_RUNTIME = new Map(); // root -> { docsCount, df, docs: [{ rel, chunk, vec, norm }] }

function buildSemanticVectors(chunksMap, root) {
  const key = root ? path.resolve(root) : '';
  const files = Object.keys(chunksMap || {});
  let totalChunks = 0;
  for (let i = 0; i < files.length; i++) totalChunks += (chunksMap[files[i]].chunks || []).length;

  const cached = key ? SEMANTIC_RUNTIME.get(key) : null;
  if (cached && cached.chunksMap === chunksMap && cached.totalChunks === totalChunks) {
    return cached;
  }

  const df = new Map();
  const docs = [];
  for (let i = 0; i < files.length; i++) {
    const rel = files[i];
    const chunks = (chunksMap[rel] && chunksMap[rel].chunks) || [];
    for (let j = 0; j < chunks.length; j++) {
      const chunk = chunks[j];
      let vec = chunk._semVec;
      if (!vec) {
        vec = extractSubwords(rel + '\n' + chunk.text);
        Object.defineProperty(chunk, '_semVec', { value: vec, enumerable: false, configurable: true });
      }
      for (const term of vec.keys()) {
        df.set(term, (df.get(term) || 0) + 1);
      }
      docs.push({ rel, chunk, rawVec: vec });
    }
  }

  const N = Math.max(1, docs.length);
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    const weighted = new Map();
    let normSq = 0;
    for (const [term, tf] of d.rawVec) {
      const idf = Math.log(1 + (N / ((df.get(term) || 1) + 0.5)));
      const w = (1 + Math.log(tf)) * idf;
      weighted.set(term, w);
      normSq += w * w;
    }
    d.vec = weighted;
    d.norm = Math.sqrt(normSq) || 1;
  }

  const cooccur = buildCooccurrence(docs, df, N);
  const index = { chunksMap, totalChunks, N, df, docs, cooccur };
  if (key) {
    if (SEMANTIC_RUNTIME.size > 8) SEMANTIC_RUNTIME.delete(SEMANTIC_RUNTIME.keys().next().value);
    SEMANTIC_RUNTIME.set(key, index);
  }
  return index;
}

function semanticSearch(chunksMap, query, root, opts = {}) {
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || 8));
  const index = buildSemanticVectors(chunksMap, root);
  if (!index.docs.length) return [];

  const baseTerms = extractSubwords(query);
  const qTerms = expandConcepts(baseTerms, index.cooccur);
  if (!qTerms.size) return [];

  const qVec = new Map();
  let qNormSq = 0;
  for (const [term, rawW] of qTerms) {
    const idf = Math.log(1 + (index.N / ((index.df.get(term) || 1) + 0.5)));
    const w = rawW * idf;
    qVec.set(term, w);
    qNormSq += w * w;
  }
  const qNorm = Math.sqrt(qNormSq) || 1;

  const hits = [];
  for (let i = 0; i < index.docs.length; i++) {
    const d = index.docs[i];
    let dot = 0;
    const matchedConcepts = [];
    for (const [term, qw] of qVec) {
      const dw = d.vec.get(term);
      if (dw) {
        dot += qw * dw;
        if (!term.startsWith('#') && matchedConcepts.length < 5) {
          matchedConcepts.push(baseTerms.has(term) ? term : ('~' + term));
        }
      }
    }
    if (dot <= 0) continue;
    const cosine = dot / (qNorm * d.norm);
    const score = Number((cosine * 10).toFixed(3));
    if (score < 0.05) continue;
    const lines = String(d.chunk.text || '').split('\n');
    hits.push({
      path: d.rel,
      from: d.chunk.from,
      to: d.chunk.to,
      symbol: d.chunk.symbol || '',
      score,
      reason: 'semantic (' + (matchedConcepts.join(', ') || '4gram') + ')',
      snippet: lines.slice(0, 14).join('\n'),
    });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

/*
 * Reciprocal Rank Fusion over multiple ranked hit lists (`k = 60`).
 */
function fuseRRF(rankedLists, opts = {}) {
  const k = Number(opts.k) || 60;
  const limit = Math.max(1, Math.min(20, Number(opts.limit) || 5));
  const merged = new Map();
  for (let listIdx = 0; listIdx < rankedLists.length; listIdx++) {
    const list = rankedLists[listIdx] || [];
    const weight = listIdx === 0 ? 1.15 : 1.0;
    for (let rank = 0; rank < list.length; rank++) {
      const hit = list[rank];
      const key = hit.path + ':' + hit.from + '-' + hit.to;
      const rrfScore = weight / (k + rank + 1);
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, { ...hit, score: Number((rrfScore * 100).toFixed(3)), _rrf: rrfScore });
      } else {
        prev._rrf += rrfScore;
        prev.score = Number((prev._rrf * 100).toFixed(3));
        if (!prev.reason.includes('rrf')) prev.reason += ' + rrf';
      }
    }
  }
  const out = [...merged.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  for (const item of out) delete item._rrf;
  return out;
}

/*
 * Optional Dense Embeddings Adapter + SHA-256 Binary Vector Cache.
 * Activated only when HARNESS_EMBED_URL (or opts.url) is configured.
 */
async function embedTexts(texts, opts = {}) {
  const url = opts.url || process.env.HARNESS_EMBED_URL || '';
  if (!url || !Array.isArray(texts) || !texts.length) return null;
  const model = opts.model || process.env.HARNESS_EMBED_MODEL || 'text-embedding-3-small';
  const apiKey = opts.apiKey || process.env.HARNESS_EMBED_KEY || process.env.OPENAI_API_KEY || '';
  const root = opts.root ? path.resolve(opts.root) : null;
  const cacheFile = root ? path.join(root, '.harness', 'index', 'embed-v1.json') : null;
  let diskCache = {};
  if (cacheFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) diskCache = parsed;
    } catch { diskCache = {}; }
  }
  const hashes = texts.map((t) => crypto.createHash('sha256').update(model + ':' + String(t)).digest('hex'));
  const missingIdx = [];
  for (let i = 0; i < hashes.length; i++) {
    if (!Array.isArray(diskCache[hashes[i]])) missingIdx.push(i);
  }
  if (missingIdx.length) {
    const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || 10000);
    let res;
    try {
      const fetchOpts = {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}),
        },
        body: JSON.stringify({ model, input: missingIdx.map((i) => String(texts[i])) }),
      };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        fetchOpts.signal = AbortSignal.timeout(timeoutMs);
      }
      res = await fetch(url, fetchOpts);
    } catch {
      return null;
    }
    if (!res || !res.ok) return null;
    let json;
    try { json = await res.json(); } catch { return null; }
    const rows = Array.isArray(json.data) ? json.data : (Array.isArray(json.embeddings) ? json.embeddings.map((e, i) => ({ index: i, embedding: e })) : []);
    for (let j = 0; j < rows.length; j++) {
      const idx = missingIdx[j];
      const vec = rows[j].embedding || rows[j];
      if (Array.isArray(vec)) diskCache[hashes[idx]] = vec;
    }
    const keys = Object.keys(diskCache);
    if (keys.length > MAX_EMBED_CACHE_ENTRIES) {
      const drop = keys.length - MAX_EMBED_CACHE_ENTRIES;
      for (let i = 0; i < drop; i++) delete diskCache[keys[i]];
    }
    if (cacheFile) {
      const tmpFile = cacheFile + '.tmp.' + process.pid + '.' + Date.now();
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        fs.writeFileSync(tmpFile, JSON.stringify(diskCache), { mode: 0o600 });
        fs.renameSync(tmpFile, cacheFile);
      } catch {
        try { fs.unlinkSync(tmpFile); } catch {}
      }
    }
  }
  return hashes.map((h) => diskCache[h] || null);
}

module.exports = {
  CONCEPT_GROUPS,
  extractSubwords,
  expandConcepts,
  buildSemanticVectors,
  semanticSearch,
  fuseRRF,
  embedTexts,
};
