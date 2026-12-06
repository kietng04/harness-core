'use strict';

/*
 * Local typed repo tools. Everything runs in-process against the workspace;
 * no shell, no network. Read tools are cheap; apply_patch validates every
 * change before writing and keeps a local journal.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const search = require('./repo-search');
const ignore = require('./ignore');
const policy = require('./policy');
const hierarchy = require('./call-hierarchy');
const workspaceExec = require('./workspace-exec');
const codeIntel = require('./code-intel');
const patchEngine = require('./patch-engine');
const lspClient = require('./lsp-client');

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function canonicalRoot(root) {
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
}

function insidePath(root, rel) {
  root = canonicalRoot(root);
  const abs = path.resolve(root, String(rel || ''));
  if (!isInside(root, abs)) return null;
  return abs;
}

function readText(abs) {
  const text = fs.readFileSync(abs, 'utf8');
  if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('file too large');
  return text;
}

function mapRepo(workspace, args = {}) {
  const scope = args.scope || ['.'];
  const depth = Number(args.depth) || 5;
  const limit = Math.max(1, Math.min(400, Number(args.limit) || 160));
  const graph = codeIntel.buildWorkspaceGraph(search, workspace, scope, depth);
  const allFiles = graph.files.map((f) => f.rel);
  const files = allFiles.slice(0, limit);
  const configs = files.filter((f) => /(^|\/)(package\.json|pnpm-lock\.yaml|yarn\.lock|package-lock\.json|Cargo\.toml|go\.mod|pyproject\.toml|requirements\.txt|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|Makefile|Dockerfile|tsconfig\.json|\.github\/workflows\/)/i.test(f));
  const entrypoints = files.filter((f) => /(^|\/)(index|main|app|server|cli|agent|tui)\.(js|mjs|cjs|ts|tsx|py|go|rs|java|kt)$/i.test(f));

  // PageRank dependency centrality ranking (with optional query personalization)
  const queryTokens = args.query ? search.tokenize(String(args.query)) : [];
  const pr = codeIntel.rankFilesPageRank(graph, queryTokens);
  const rankedPaths = [...pr.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.min(30, limit));

  const rankedFiles = [];
  const symbols = [];
  for (const [rel, score] of rankedPaths) {
    const intel = graph.fileIntel.get(rel);
    const syms = intel ? intel.symbols.slice(0, 10) : [];
    rankedFiles.push({
      path: rel,
      rank: Number((score * 100).toFixed(2)),
      language: intel ? intel.lang : 'other',
      symbols: syms.map((s) => s.name + ':' + s.line),
    });
    for (const s of syms) {
      if (symbols.length < 100) {
        symbols.push({ name: s.name, kind: s.kind, path: rel, line: s.line });
      }
    }
  }
  if (!symbols.length) {
    for (const rel of files.slice(0, 80)) {
      const intel = graph.fileIntel.get(rel);
      if (!intel) continue;
      for (const s of intel.symbols) {
        symbols.push({ name: s.name, kind: s.kind, path: rel, line: s.line });
        if (symbols.length >= 80) break;
      }
      if (symbols.length >= 80) break;
    }
  }
  return {
    ok: true,
    data: {
      files,
      configs,
      entrypoints,
      symbols,
      rankedFiles,
      truncated: allFiles.length > limit,
    },
  };
}

function outlineRepo(workspace, args = {}) {
  return codeIntel.fileOutline(workspace, args.path);
}

function symbolRepo(workspace, args = {}) {
  const name = String(args.name || '').trim();
  if (!name) return { ok: false, code: 'invalid_args', error: 'name is required' };
  const limit = Math.max(1, Math.min(30, Number(args.limit) || 12));
  const scope = args.scope || ['.'];

  // O(1) warm lookup if codeIntel symbolMap was already built (e.g. via repo.map/graph)
  if (!args.scope || (Array.isArray(scope) && scope.length === 1 && scope[0] === '.')) {
    const warmHits = codeIntel.peekSymbol(workspace, name);
    if (warmHits && warmHits.length) {
      const quickHits = [];
      const lineCache = new Map();
      for (const s of warmHits.slice(0, limit)) {
        let lines = lineCache.get(s.path);
        if (!lines) {
          try { lines = readText(s.abs).split('\n'); } catch { lines = []; }
          lineCache.set(s.path, lines);
        }
        const snippet = lines.length
          ? lines.slice(Math.max(0, s.line - 1), s.line + 3).join('\n')
          : s.signature;
        quickHits.push({
          path: s.path,
          from: s.line,
          to: s.endLine || s.line,
          symbol: s.symbol,
          kind: s.kind,
          snippet,
          reason: 'symbol definition (' + s.lang + ')',
        });
      }
      return { ok: true, data: { name, hits: quickHits } };
    }
  }

  const allFiles = codeIntel.cachedWalk(search, workspace, scope, 12);

  // Trigram prefilter for O(candidates) instead of O(all files)
  let files = allFiles;
  if (allFiles.length > 25 && name.length >= 3) {
    try {
      const built = search.ensureTrigramIndex(workspace, { maxMs: 1500 });
      if (built.complete) {
        const cand = search.trigramCandidates(built.index, name);
        if (cand !== null) {
          const candSet = new Set(cand);
          files = allFiles.filter((f) => candSet.has(f.rel));
        }
      }
    } catch {}
  }

  const hits = [];
  const nameLower = name.toLowerCase();
  const re = new RegExp('\\b(?:function|class|interface|type|enum|struct|trait|record|def|fn|func|const|let|var|export)\\b[^\\n]{0,80}\\b'
    + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b');

  for (const file of files) {
    const intel = codeIntel.getFileIntel(workspace, file.rel, file.abs);
    if (intel) {
      for (const s of intel.symbols) {
        if (s.name !== name && s.name.toLowerCase() !== nameLower) continue;
        let snippet = s.signature;
        try {
          const lines = readText(file.abs).split('\n');
          snippet = lines.slice(Math.max(0, s.line - 1), s.line + 3).join('\n');
        } catch {}
        hits.push({
          path: file.rel,
          from: s.line,
          to: s.endLine || s.line,
          symbol: s.name,
          kind: s.kind,
          snippet,
          reason: 'symbol definition (' + intel.lang + ')',
        });
        if (hits.length >= limit) break;
      }
    }
    if (hits.length >= limit) break;
    // Fallback regex check for languages/patterns not caught by structured extractor
    if (!hits.some((h) => h.path === file.rel)) {
      let text;
      try { text = readText(file.abs); } catch { continue; }
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        hits.push({
          path: file.rel,
          from: i + 1,
          to: i + 1,
          symbol: name,
          snippet: lines.slice(i, i + 4).join('\n'),
          reason: 'symbol definition',
        });
        if (hits.length >= limit) break;
      }
    }
    if (hits.length >= limit) break;
  }
  return { ok: true, data: { name, hits } };
}

function referencesRepo(workspace, args = {}) {
  const name = String(args.symbol || args.name || '').trim();
  if (!name) return { ok: false, code: 'invalid_args', error: 'symbol is required' };
  const limit = Math.max(1, Math.min(40, Number(args.limit) || 12));
  const re = new RegExp('\\b' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b');
  const allFiles = codeIntel.cachedWalk(search, workspace, args.scope || ['.'], 12);

  let files = allFiles;
  if (allFiles.length > 25 && name.length >= 3) {
    try {
      const built = search.ensureTrigramIndex(workspace, { maxMs: 1500 });
      if (built.complete) {
        const cand = search.trigramCandidates(built.index, name);
        if (cand !== null) {
          const candSet = new Set(cand);
          files = allFiles.filter((f) => candSet.has(f.rel));
        }
      }
    } catch {}
  }

  const hits = [];
  for (const file of files) {
    let text;
    try { text = readText(file.abs); } catch { continue; }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      hits.push({
        path: file.rel,
        from: i + 1,
        to: i + 1,
        snippet: lines.slice(Math.max(0, i - 1), i + 2).join('\n'),
        reason: 'reference',
      });
      if (hits.length >= limit) break;
    }
    if (hits.length >= limit) break;
  }
  return { ok: true, data: { symbol: name, hits } };
}

function graphRepo(workspace, args = {}) {
  const graph = codeIntel.buildWorkspaceGraph(search, workspace, args.scope || ['.'], Number(args.depth) || 8);
  return {
    ok: true,
    data: {
      nodes: graph.nodes.slice(0, 1000),
      edges: graph.edges.slice(0, 5000),
      unresolved: graph.unresolved.slice(0, 200),
      truncated: graph.nodes.length > 1000 || graph.edges.length >= 5000,
    },
  };
}

function impactRepo(workspace, args = {}) {
  const changed = Array.isArray(args.paths) ? args.paths.map(String) : [String(args.path || '')].filter(Boolean);
  if (!changed.length) return { ok: false, code: 'invalid_args', error: 'path or paths[] is required' };
  const graph = graphRepo(workspace, { depth: 12 });
  if (!graph.ok) return graph;
  const reverse = new Map();
  for (const edge of graph.data.edges) {
    if (!reverse.has(edge.to)) reverse.set(edge.to, []);
    reverse.get(edge.to).push(edge.from);
  }
  const affected = new Set();
  const maxDepth = Math.max(1, Math.min(5, Number(args.depth) || 2));
  const queue = changed.map((p) => ({ path: p.replace(/^\.\//, ''), depth: 0 }));
  while (queue.length) {
    const cur = queue.shift();
    if (cur.depth > maxDepth) continue;
    for (const from of reverse.get(cur.path) || []) {
      if (affected.has(from)) continue;
      affected.add(from);
      queue.push({ path: from, depth: cur.depth + 1 });
    }
  }
  return {
    ok: true,
    data: {
      changed,
      affected: [...affected].slice(0, 100),
      edges: graph.data.edges.filter((e) => changed.includes(e.from) || affected.has(e.from)).slice(0, 200),
      advisory: true,
    },
  };
}

function testsRepo(workspace, args = {}) {
  const changed = Array.isArray(args.paths) ? args.paths.map(String) : [String(args.path || '')].filter(Boolean);
  if (!changed.length) return { ok: false, code: 'invalid_args', error: 'path or paths[] is required' };
  const tokens = new Set();
  for (const rel of changed) {
    const base = path.basename(rel).replace(/\.[^.]+$/, '');
    for (const t of base.split(/[^A-Za-z0-9]+/)) if (t.length > 2) tokens.add(t.toLowerCase());
    for (const part of base.split(/(?=[A-Z])/)) if (part.length > 2) tokens.add(part.toLowerCase());
  }
  const suggestions = [];
  for (const file of codeIntel.cachedWalk(search, workspace, args.scope || ['.'], 12)) {
    if (!/(^|\/)(__tests__|test|tests|spec)(\/|\.)|\.(test|spec)\.|Test\.(java|kt|cs|go|py)$/i.test(file.rel)) continue;
    const lower = file.rel.toLowerCase();
    const matched = [...tokens].filter((t) => lower.includes(t));
    if (matched.length) {
      suggestions.push({ path: file.rel, score: matched.length, reason: 'name overlap: ' + matched.join(', ') });
    }
  }
  suggestions.sort((a, b) => b.score - a.score);
  return { ok: true, data: { changed, suggestions: suggestions.slice(0, 10), advisory: true } };
}

function backendUnavailable(tool) {
  return {
    ok: false,
    code: 'policy_unavailable',
    error: tool + ' needs HARNESS_EXECUTION_BACKEND with an approved execution backend',
  };
}

function diagnosticsRepo(workspace, args = {}) {
  if (!process.env.HARNESS_EXECUTION_BACKEND) return backendUnavailable('workspace.diagnostics');
  return { ok: false, code: 'policy_unavailable', error: 'diagnostics adapter is not configured for this backend' };
}

function testRepo(workspace, args = {}) {
  if (!process.env.HARNESS_EXECUTION_BACKEND) return backendUnavailable('workspace.test');
  return { ok: false, code: 'policy_unavailable', error: 'test recipe runner is not configured for this backend' };
}

function nearestExistingDir(root, abs) {
  let cur = path.dirname(abs);
  while (true) {
    if (fs.existsSync(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur || !isInside(root, parent)) return root;
    cur = parent;
  }
}

function validateChanges(workspace, changes, opts = {}) {
  if (!Array.isArray(changes) || !changes.length) {
    return { ok: false, code: 'invalid_args', error: 'changes[] is required' };
  }
  if (changes.length > 20) return { ok: false, code: 'invalid_args', error: 'max 20 changes' };
  const matcher = ignore.getIgnoreMatcher(workspace);
  const planMode = opts.mode === 'plan' || opts.planMode === true;
  const knownDigests = opts.knownDigests || null;

  // Group by file first. Multiple edits in one request share one base image
  // and produce one before/after journal pair, as the plan requires.
  const groups = new Map();
  for (const change of changes) {
    const rel = String(change.path || '').replace(/^\.\//, '');
    if (!groups.has(rel)) groups.set(rel, []);
    groups.get(rel).push(change);
  }

  const prepared = [];
  for (const [rel, fileChanges] of groups) {
    const abs = insidePath(workspace, rel);
    if (!abs) return { ok: false, code: 'out_of_scope', error: 'path outside workspace: ' + rel };
    if (ignore.isProtectedPath(rel, { planMode }) || matcher.isCursorIgnored(rel)) {
      return { ok: false, code: 'out_of_scope', error: 'refusing protected path: ' + rel };
    }
    if (planMode && !ignore.isPlanWritablePath(rel)) {
      return { ok: false, code: 'policy_denied', error: 'plan mode forbids editing ' + rel + ' (only plan markdown files)' };
    }
    const exists = fs.existsSync(abs);
    if (exists) {
      let real;
      try { real = fs.realpathSync(abs); } catch { real = abs; }
      if (!isInside(workspace, real)) {
        return { ok: false, code: 'out_of_scope', error: 'symlink escapes workspace: ' + rel };
      }
      const realRel = toPosix(path.relative(workspace, real));
      if (ignore.isProtectedPath(realRel, { planMode }) || matcher.isCursorIgnored(realRel)) {
        return { ok: false, code: 'out_of_scope', error: 'refusing protected symlink target: ' + realRel };
      }
    } else {
      let realParent;
      try { realParent = fs.realpathSync(nearestExistingDir(workspace, abs)); } catch { realParent = workspace; }
      if (!isInside(workspace, realParent)) {
        return { ok: false, code: 'out_of_scope', error: 'parent symlink escapes workspace: ' + rel };
      }
    }

    const create = !exists && fileChanges.some((c) => c.create === true || (planMode && ignore.isPlanWritablePath(rel) && c.find == null));
    if (create) {
      if (fileChanges.length > 1) {
        return { ok: false, code: 'invalid_args', error: 'create supports one change per file: ' + rel };
      }
      const change = fileChanges[0];
      const next = String(change.text == null ? (change.replace == null ? '' : change.replace) : change.text);
      prepared.push({
        rel, abs, created: true, before: null, after: next,
        digest: 'sha256:new', nextDigest: 'sha256:' + sha256(next),
      });
      continue;
    }

    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch (e) {
      return { ok: false, code: 'not_found', error: 'cannot read ' + rel + ': ' + e.message };
    }
    const digest = 'sha256:' + sha256(text);
    for (const change of fileChanges) {
      const expected = change.expectedDigest || (knownDigests && knownDigests[rel]);
      if (expected && String(expected) !== digest) {
        return {
          ok: false, code: 'stale_revision',
          error: 'file changed externally since last read for ' + rel + '; re-read with repo.read before patching',
          data: { path: rel, digest, expectedDigest: String(expected) },
        };
      }
    }

    const rangeChanges = [];
    const symbolChanges = [];
    const findChanges = [];
    const strategies = [];
    const baseLines = text.split('\n');
    for (const change of fileChanges) {
      if (change.symbol != null) {
        symbolChanges.push(change);
      } else if (change.find != null) {
        findChanges.push(change);
      } else {
        const from = Math.max(1, Number(change.from) || 1);
        const to = Math.min(baseLines.length, Number(change.to) || from);
        if (to < from) return { ok: false, code: 'tool_error', error: 'invalid range for ' + rel };
        // Optional hashline anchor verification (from repo.read {hashlines:true})
        if (change.startHash) {
          const actualStart = search.lineHash2(baseLines[from - 1]);
          if (actualStart !== String(change.startHash)) {
            return {
              ok: false, code: 'stale_revision',
              error: 'startHash mismatch at line ' + from + ' of ' + rel + ' (expected ' + change.startHash + ', got ' + actualStart + ')',
              data: { path: rel, line: from, actualHash: actualStart, digest },
            };
          }
        }
        if (change.endHash) {
          const actualEnd = search.lineHash2(baseLines[to - 1]);
          if (actualEnd !== String(change.endHash)) {
            return {
              ok: false, code: 'stale_revision',
              error: 'endHash mismatch at line ' + to + ' of ' + rel + ' (expected ' + change.endHash + ', got ' + actualEnd + ')',
              data: { path: rel, line: to, actualHash: actualEnd, digest },
            };
          }
        }
        rangeChanges.push({ from, to, text: String(change.text == null ? (change.replace == null ? '' : change.replace) : change.text) });
      }
    }

    rangeChanges.sort((a, b) => b.from - a.from);
    for (let i = 1; i < rangeChanges.length; i++) {
      if (rangeChanges[i].to >= rangeChanges[i - 1].from) {
        return { ok: false, code: 'tool_error', error: 'overlapping range edits in ' + rel };
      }
    }
    let current = text;
    for (const range of rangeChanges) {
      const lines = current.split('\n');
      const replacement = range.text.split('\n');
      current = [...lines.slice(0, range.from - 1), ...replacement, ...lines.slice(range.to)].join('\n');
      strategies.push('range');
    }

    for (const change of symbolChanges) {
      const applied = patchEngine.applySymbolReplace(
        rel,
        current,
        change.symbol,
        change.text != null ? change.text : change.replace,
        { kind: change.kind, line: change.line }
      );
      if (!applied.ok) {
        return {
          ok: false,
          code: applied.code || 'tool_error',
          error: applied.error + ' in ' + rel,
          data: {
            path: rel,
            digest,
            ...(applied.availableSymbols ? { availableSymbols: applied.availableSymbols } : {}),
            ...(applied.matches ? { matches: applied.matches } : {}),
          },
        };
      }
      current = applied.content;
      strategies.push(applied.strategy);
    }

    for (const change of findChanges) {
      const applied = patchEngine.applyFindReplace(current, change.find, change.replace, {
        all: change.all === true,
        strict: change.strict === true,
      });
      if (!applied.ok) {
        return {
          ok: false,
          code: applied.code || 'tool_error',
          error: applied.error + ' in ' + rel,
          data: {
            path: rel,
            digest,
            ...(applied.hints && applied.hints.length ? { closestMatches: applied.hints } : {}),
          },
        };
      }
      current = applied.content;
      strategies.push(applied.strategy);
    }

    prepared.push({
      rel, abs, created: false, before: text, after: current,
      digest, nextDigest: 'sha256:' + sha256(current),
      matchStrategy: strategies.length === 1 ? strategies[0] : [...new Set(strategies)].join('+'),
    });
  }
  return { ok: true, prepared };
}

function applyUnifiedDiff(workspace, args = {}, actionId, opts = {}) {
  workspace = canonicalRoot(workspace);
  const diff = String(args.diff || '');
  if (!diff.trim()) return { ok: false, code: 'invalid_args', error: 'diff is required' };
  if (Buffer.byteLength(diff) > 2 * 1024 * 1024) {
    return { ok: false, code: 'invalid_args', error: 'diff is too large (max 2 MB)' };
  }
  if (/^GIT binary patch/m.test(diff)) {
    return { ok: false, code: 'invalid_args', error: 'binary diffs are not supported' };
  }
  const matcher = ignore.getIgnoreMatcher(workspace);
  const paths = new Set();
  const resolveRealContainment = (absTarget) => {
    // Check existing file OR nearest existing ancestor directory for symlink escape
    let probe = absTarget;
    while (true) {
      if (fs.existsSync(probe)) {
        try {
          const real = fs.realpathSync(probe);
          if (!isInside(workspace, real)) return { ok: false, realRel: '' };
          const tail = path.relative(probe, absTarget);
          const effectiveAbs = tail ? path.join(real, tail) : real;
          return { ok: isInside(workspace, effectiveAbs), realRel: toPosix(path.relative(workspace, effectiveAbs)) };
        } catch {
          return { ok: false, realRel: '' };
        }
      }
      const parent = path.dirname(probe);
      if (parent === probe) return { ok: false, realRel: '' };
      probe = parent;
    }
  };
  const validateDiffTarget = (rawRel) => {
    const rel = toPosix(String(rawRel || '')).split('\t')[0].trim().replace(/^"|"$/g, '').replace(/^[ab]\//, '').replace(/^\.\//, '');
    if (!rel || rel === '/dev/null') return { ok: true, skip: true };
    const abs = insidePath(workspace, rel);
    if (!abs) {
      return { ok: false, code: 'out_of_scope', error: 'diff path escapes workspace: ' + rel };
    }
    const realCheck = resolveRealContainment(abs);
    if (!realCheck.ok) {
      return { ok: false, code: 'out_of_scope', error: 'diff symlink path escapes workspace: ' + rel };
    }
    const realRel = realCheck.realRel || rel;
    if (ignore.isProtectedPath(rel, { planMode: opts.planMode }) || ignore.isProtectedPath(realRel, { planMode: opts.planMode })) {
      return { ok: false, code: 'policy_denied', error: 'protected path cannot be modified via diff: ' + rel };
    }
    if (
      matcher.isCursorIgnored(rel, false) || matcher.isCursorIgnored(realRel, false) ||
      policy.SECRET_RE.test(rel) || policy.SECRET_RE.test(realRel)
    ) {
      return { ok: false, code: 'policy_denied', error: 'ignored or secret path cannot be modified via diff: ' + rel };
    }
    if (typeof opts.decide === 'function') {
      const dec = opts.decide('repo.apply_patch', { path: realRel });
      if (dec && dec.decision !== 'allow') {
        return { ok: false, code: dec.code || 'policy_denied', error: dec.reason || 'policy denied: ' + rel };
      }
    }
    return { ok: true, rel, abs };
  };

  // Validate BOTH raw diff headers (including unprefixed & quoted paths) and parsed file specs
  const parsedPreview = patchEngine.parseUnifiedDiff(diff);
  for (const spec of parsedPreview) {
    for (const candidate of [spec.path, spec.oldPath, spec.newPath]) {
      const check = validateDiffTarget(candidate);
      if (!check.ok) return check;
      if (!check.skip) paths.add(check.rel);
    }
  }
  const diffLines = diff.split(/\r?\n/);
  for (let li = 0; li < diffLines.length; li++) {
    const line = diffLines[li];
    const m = /^(?:\+\+\+ b\/|--- a\/)(.+)$/.exec(line);
    if (!m) continue;
    const check = validateDiffTarget(m[1]);
    if (!check.ok) return check;
    if (!check.skip) paths.add(check.rel);
  }
  if (!paths.size) return { ok: false, code: 'invalid_args', error: 'diff has no file headers' };
  const journalDir = path.join(workspace, '.harness', 'journal');
  const tmpDir = path.join(workspace, '.harness', 'tmp');
  fs.mkdirSync(journalDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  const patchFile = path.join(tmpDir, 'unified-' + String(actionId || Date.now()) + '.patch');
  fs.writeFileSync(patchFile, diff.endsWith('\n') ? diff : diff + '\n');
  const before = new Map();
  for (const rel of paths) {
    const abs = path.resolve(workspace, rel);
    try {
      const text = fs.readFileSync(abs, 'utf8');
      before.set(rel, { exists: true, text, digest: 'sha256:' + sha256(text) });
    } catch {
      before.set(rel, { exists: false, text: null, digest: 'missing' });
    }
  }
  const runGit = (gitArgs) => execFileSync('git', gitArgs, {
    cwd: workspace,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: 15000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  let applyMode = 'git';
  let fuzzyPrepared = null;
  try {
    runGit(['apply', '--check', '--whitespace=nowarn', patchFile]);
  } catch (gitErr) {
    // Self-healing fallback 1: git apply --recount --ignore-whitespace
    let recountOk = false;
    try {
      runGit(['apply', '--check', '--recount', '--ignore-whitespace', '--whitespace=nowarn', patchFile]);
      applyMode = 'git-recount';
      recountOk = true;
    } catch {}
    if (!recountOk) {
      // Self-healing fallback 2: pure-JS fuzzy hunk locator (re-uses validated parsedPreview)
      const parsedFiles = parsedPreview;
      if (!parsedFiles.length) {
        try { fs.rmSync(patchFile, { force: true }); } catch {}
        return { ok: false, code: 'patch_conflict', error: 'unified diff does not apply: ' + String(gitErr.stderr || gitErr.message || gitErr).trim().slice(-3000) };
      }
      const nextFiles = [];
      for (const spec of parsedFiles) {
        const check = validateDiffTarget(spec.path);
        if (!check.ok || check.skip) {
          try { fs.rmSync(patchFile, { force: true }); } catch {}
          return check.ok ? { ok: false, code: 'invalid_args', error: 'invalid diff target' } : check;
        }
        paths.add(check.rel);
        const prev = before.get(check.rel) || { exists: false, text: null, digest: 'missing' };
        if (!spec.created && !prev.exists) {
          try { fs.rmSync(patchFile, { force: true }); } catch {}
          return { ok: false, code: 'patch_conflict', error: 'target file missing for diff: ' + check.rel };
        }
        const applied = patchEngine.applyHunksToContent(prev.text || '', spec);
        if (!applied.ok) {
          try { fs.rmSync(patchFile, { force: true }); } catch {}
          return {
            ok: false,
            code: 'patch_conflict',
            error: 'unified diff does not apply (' + applied.error + ')',
            data: applied.hints && applied.hints.length ? { closestMatches: applied.hints } : undefined,
          };
        }
        nextFiles.push({ rel: check.rel, abs: check.abs, created: spec.created, deleted: spec.deleted, after: applied.content, strategy: applied.strategy });
      }
      applyMode = 'fuzzy-hunk';
      fuzzyPrepared = nextFiles;
    }
  }
  if (args.dryRun === true) {
    try { fs.rmSync(patchFile, { force: true }); } catch {}
    return { ok: true, data: { dryRun: true, format: 'unified', applyMode, files: [...paths] } };
  }
  const journalFile = path.join(journalDir, 'patch-' + String(actionId || Date.now()) + '.json');
  const journal = {
    version: 1,
    actionId: actionId || null,
    at: new Date().toISOString(),
    workspace,
    format: 'unified',
    applyMode,
    changes: [],
    status: 'prepared',
  };
  try {
    if (applyMode === 'git') {
      runGit(['apply', '--whitespace=nowarn', patchFile]);
    } else if (applyMode === 'git-recount') {
      runGit(['apply', '--recount', '--ignore-whitespace', '--whitespace=nowarn', patchFile]);
    } else if (fuzzyPrepared) {
      for (const item of fuzzyPrepared) {
        if (item.deleted) {
          fs.rmSync(item.abs, { force: true });
        } else {
          fs.mkdirSync(path.dirname(item.abs), { recursive: true });
          const mode = !item.created && fs.existsSync(item.abs) ? fs.statSync(item.abs).mode : 0o644;
          const tmp = item.abs + '.harness-tmp-' + process.pid;
          fs.writeFileSync(tmp, item.after, { mode });
          fs.renameSync(tmp, item.abs);
        }
      }
    }
  } catch (e) {
    journal.status = 'failed';
    journal.error = String(e.message || e);
    fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2));
    return { ok: false, code: 'tool_error', error: 'unified diff failed after check: ' + journal.error, data: { journal: toPosix(path.relative(workspace, journalFile)) } };
  }
  const written = [];
  const syntaxErrors = [];
  for (const rel of paths) {
    const abs = path.resolve(workspace, rel);
    const prev = before.get(rel);
    let afterText = null;
    try { afterText = fs.readFileSync(abs, 'utf8'); } catch {}
    const created = !prev.exists && afterText != null;
    const deleted = prev.exists && afterText == null;
    if (afterText != null && args.syntaxCheck !== false) {
      const syn = patchEngine.quickSyntaxCheck(rel, afterText, abs);
      if (!syn.ok && syn.errors) syntaxErrors.push(...syn.errors.map((err) => ({ path: rel, ...err })));
    }
    journal.changes.push({
      path: rel,
      created,
      deleted,
      beforeDigest: prev.digest,
      afterDigest: afterText == null ? 'missing' : 'sha256:' + sha256(afterText),
      beforeText: prev.text,
    });
    written.push({ path: rel, created, deleted, beforeDigest: prev.digest, afterDigest: afterText == null ? 'missing' : 'sha256:' + sha256(afterText) });
  }
  journal.status = 'applied';
  journal.written = written;
  fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2));
  try { fs.rmSync(search.cachePath(workspace), { force: true }); } catch {}
  search.updateTrigramFiles(workspace, [...paths]);
  codeIntel.invalidateFiles(workspace, [...paths]);
  workspaceExec.clearExecCache();
  try { fs.rmSync(patchFile, { force: true }); } catch {}
  return {
    ok: true,
    data: {
      format: 'unified',
      applyMode,
      journal: toPosix(path.relative(workspace, journalFile)),
      changes: written,
      ...(syntaxErrors.length ? { syntaxErrors } : {}),
    },
  };
}

async function fixVerifyAsync(workspace, args = {}, opts = {}) {
  const hasDiff = typeof args.diff === 'string' && args.diff.trim();
  const hasChanges = Array.isArray(args.changes) && args.changes.length;
  if (!hasDiff && !hasChanges) {
    return { ok: false, code: 'invalid_args', error: 'changes[] or diff is required' };
  }
  const applied = applyPatch(workspace, args, opts.actionId, { ...opts, mode: opts.mode || 'yolo' });
  if (!applied.ok) return { ...applied, data: { ...(applied.data || {}), stage: 'apply' } };
  const changed = (applied.data && applied.data.changes) || [];
  const paths = changed.map((c) => typeof c === 'string' ? c : c.path).filter(Boolean);
  const out = {
    stage: 'applied',
    status: 'applied',
    patch: applied.data,
    diagnostics: null,
    test: null,
    changed: paths,
  };

  if (args.diagnostics !== false) {
    const diag = await workspaceExec.runDiagnostics(workspace, {
      module: args.diagnosticsModule || args.module || '',
      path: paths[0] || args.path || '',
      paths,
      command: args.diagnosticsCommand || '',
      timeoutMs: args.timeoutMs,
      maxBytes: args.maxBytes,
    });
    out.diagnostics = diag.ok ? diag.data : { status: 'unavailable', error: diag.error, code: diag.code };
    if (diag.ok && diag.data.status === 'errors') {
      out.status = 'diagnostics_failed';
      out.stage = 'diagnostics';
      return { ok: true, data: out };
    }
  }

  if (args.test !== false) {
    const test = await workspaceExec.runTest(workspace, {
      module: args.testModule || args.module || '',
      path: paths[0] || args.path || '',
      paths,
      command: args.testCommand || '',
      timeoutMs: args.testTimeoutMs || args.timeoutMs,
      maxBytes: args.maxBytes,
    });
    out.test = test.ok ? test.data : { status: 'unavailable', error: test.error, code: test.code };
    out.stage = 'test';
    if (test.ok && test.data.status === 'passed') out.status = 'passed';
    else if (test.ok && test.data.status === 'failed') out.status = 'test_failed';
    else if (!test.ok) out.status = 'test_unavailable';
  } else {
    out.status = 'applied';
  }
  return { ok: true, data: out };
}

function applyPatch(workspace, args = {}, actionId, opts = {}) {
  workspace = canonicalRoot(workspace);
  if (args && (args.diff || args.format === 'unified')) {
    return applyUnifiedDiff(workspace, args, actionId, opts);
  }
  const checked = validateChanges(workspace, args.changes, opts);
  if (!checked.ok) return checked;
  if (args.dryRun === true) {
    return {
      ok: true,
      data: {
        dryRun: true,
        changes: checked.prepared.map((p) => ({
          path: p.rel,
          created: !!p.created,
          beforeDigest: p.digest,
          afterDigest: p.nextDigest,
          matchStrategy: p.matchStrategy || 'create',
          preview: patchEngine.compactPreviewDiff(p.rel, p.before, p.after),
        })),
      },
    };
  }
  const journalDir = path.join(workspace, '.harness', 'journal');
  fs.mkdirSync(journalDir, { recursive: true });
  const journalFile = path.join(journalDir, 'patch-' + String(actionId || Date.now()) + '.json');
  const journal = {
    version: 1,
    actionId: actionId || null,
    at: new Date().toISOString(),
    workspace,
    changes: checked.prepared.map((p) => ({
      path: p.rel,
      created: !!p.created,
      beforeDigest: p.digest,
      afterDigest: p.nextDigest,
      beforeText: p.before,
    })),
    status: 'prepared',
  };
  fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2));

  const written = [];
  const syntaxErrors = [];
  try {
    for (const item of checked.prepared) {
      let fileMode = 0o644;
      if (!item.created) {
        fileMode = fs.statSync(item.abs).mode;
      } else {
        fs.mkdirSync(path.dirname(item.abs), { recursive: true });
      }
      const tmp = item.abs + '.harness-tmp-' + process.pid;
      fs.writeFileSync(tmp, item.after, { mode: fileMode });
      fs.renameSync(tmp, item.abs);
      if (args.syntaxCheck !== false) {
        const syn = patchEngine.quickSyntaxCheck(item.rel, item.after, item.abs);
        if (!syn.ok && syn.errors) syntaxErrors.push(...syn.errors.map((err) => ({ path: item.rel, ...err })));
      }
      written.push({
        path: item.rel,
        created: !!item.created,
        beforeDigest: item.digest,
        afterDigest: item.nextDigest,
        ...(item.matchStrategy && item.matchStrategy !== 'exact' ? { matchStrategy: item.matchStrategy } : {}),
      });
    }
    journal.status = 'applied';
    journal.written = written;
    fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2));
  } catch (e) {
    journal.status = 'partial';
    journal.error = e.message;
    journal.written = written;
    fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2));
    try { fs.rmSync(search.cachePath(workspace), { force: true }); } catch {}
    search.updateTrigramFiles(workspace, written.map((w) => w.path));
    codeIntel.invalidateFiles(workspace, written.map((w) => w.path));
    return {
      ok: false,
      code: 'tool_error',
      error: 'patch failed after ' + written.length + ' file(s): ' + e.message,
      data: { journal: toPosix(path.relative(workspace, journalFile)), written },
    };
  }
  try { fs.rmSync(search.cachePath(workspace), { force: true }); } catch {}
  search.updateTrigramFiles(workspace, written.map((w) => w.path));
  codeIntel.invalidateFiles(workspace, written.map((w) => w.path));
  workspaceExec.clearExecCache();
  return {
    ok: true,
    data: {
      journal: toPosix(path.relative(workspace, journalFile)),
      changes: written,
      ...(syntaxErrors.length ? { syntaxErrors } : {}),
    },
  };
}

/*
 * Multi-File Atomic Transaction:
 *   Phase 1: Validate all changes + syntax-check EVERY file in RAM BEFORE writing 1 byte.
 *   Phase 2: Atomically commit temp files + journal.
 *   Phase 3: Optional LSP diagnostics + verifyCommand, auto-rolling back ALL files on failure.
 */
async function applyTransactionAsync(workspace, args = {}, actionId, opts = {}) {
  workspace = canonicalRoot(workspace);
  const checked = validateChanges(workspace, args.changes, opts);
  if (!checked.ok) {
    return { ...checked, code: checked.code === 'tool_error' ? 'transaction_aborted' : checked.code };
  }
  const syntaxErrors = [];
  if (args.syntaxCheck !== false) {
    for (const item of checked.prepared) {
      const syn = patchEngine.quickSyntaxCheck(item.rel, item.after, null);
      if (!syn.ok && syn.errors) {
        syntaxErrors.push(...syn.errors.map((err) => ({ path: item.rel, ...err })));
      }
    }
    if (syntaxErrors.length && args.allowSyntaxErrors !== true) {
      return {
        ok: false,
        code: 'transaction_aborted',
        error: 'transaction aborted before disk write due to ' + syntaxErrors.length + ' syntax error(s)',
        data: { syntaxErrors, abortedZeroWrite: true },
      };
    }
  }
  if (args.dryRun === true) {
    return applyPatch(workspace, { ...args, syntaxCheck: false }, actionId, opts);
  }
  const applied = applyPatch(workspace, { ...args, syntaxCheck: false }, actionId, opts);
  if (!applied.ok) return applied;

  const paths = (applied.data && applied.data.changes || []).map((c) => c.path).filter(Boolean);
  let lspDiags = null;
  if (args.lspDiagnostics === true || process.env.HARNESS_LSP === '1') {
    lspDiags = await lspClient.diagnosticsForFiles(workspace, paths, opts).catch(() => null);
  }

  let verifyResult = null;
  if (args.verifyCommand) {
    const vRes = await workspaceExec.runTest(workspace, {
      command: String(args.verifyCommand),
      timeoutMs: args.timeoutMs || 60000,
      sandboxMode: opts.sandboxMode,
      noNetwork: opts.noNetwork,
      harnessHome: opts.harnessHome,
    });
    verifyResult = vRes.ok ? vRes.data : { status: 'error', error: vRes.error, code: vRes.code };
    const failed = !vRes.ok || (verifyResult && verifyResult.status !== 'passed');
    if (failed && args.rollbackOnVerifyFail !== false) {
      const rb = rollback(workspace, { journal: applied.data.journal }, String(actionId || Date.now()) + '-txrb');
      return {
        ok: false,
        code: 'transaction_rolled_back',
        error: 'verification failed; transaction atomically rolled back all ' + paths.length + ' file(s)',
        data: {
          rolledBack: !!(rb && rb.ok),
          rollbackJournal: rb && rb.ok ? rb.data.journal : null,
          files: paths,
          verify: verifyResult,
          ...(lspDiags && lspDiags.length ? { lspDiagnostics: lspDiags } : {}),
        },
      };
    }
  }

  return {
    ok: true,
    data: {
      transaction: true,
      ...applied.data,
      ...(lspDiags ? { lspDiagnostics: lspDiags } : {}),
      ...(verifyResult ? { verify: verifyResult } : {}),
    },
  };
}

function rollback(workspace, args = {}, actionId) {
  workspace = canonicalRoot(workspace);
  const rel = String(args.journal || '');
  const journalAbs = insidePath(workspace, rel);
  if (!journalAbs || !/\.harness[\/\\]journal[\/\\]/.test(toPosix(journalAbs))) {
    return { ok: false, code: 'out_of_scope', error: 'journal must live under .harness/journal' };
  }
  let journal;
  try { journal = JSON.parse(fs.readFileSync(journalAbs, 'utf8')); } catch (e) {
    return { ok: false, code: 'not_found', error: 'cannot read journal: ' + e.message };
  }
  if (!journal || !Array.isArray(journal.changes) || !journal.changes.length) {
    return { ok: false, code: 'invalid_args', error: 'journal has no changes' };
  }
  if (!['applied', 'partial'].includes(journal.status)) {
    return { ok: false, code: 'policy_denied', error: 'only applied/partial journals can roll back' };
  }
  const prepared = [];
  for (const change of journal.changes) {
    const abs = insidePath(workspace, change.path);
    if (!abs) return { ok: false, code: 'out_of_scope', error: 'path outside workspace: ' + change.path };
    if (change.deleted) {
      const exists = fs.existsSync(abs);
      if (exists) {
        return { ok: false, code: 'stale_revision', error: 'deleted file was recreated since patch: ' + change.path };
      }
      if (typeof change.beforeText !== 'string') {
        return { ok: false, code: 'tool_error', error: 'journal has no beforeText for deleted ' + change.path };
      }
      prepared.push({ abs, rel: change.path, created: false, deleted: true, beforeText: change.beforeText });
      continue;
    }
    let current;
    try { current = fs.readFileSync(abs, 'utf8'); } catch (e) {
      return { ok: false, code: 'not_found', error: 'cannot read ' + change.path + ': ' + e.message };
    }
    const digest = 'sha256:' + sha256(current);
    if (digest !== change.afterDigest) {
      return { ok: false, code: 'stale_revision', error: 'current file changed since patch: ' + change.path, data: { digest } };
    }
    if (!change.created && typeof change.beforeText !== 'string') {
      return { ok: false, code: 'tool_error', error: 'journal has no beforeText for ' + change.path };
    }
    prepared.push({ abs, rel: change.path, created: !!change.created, deleted: false, beforeText: change.beforeText });
  }
  for (const item of prepared) {
    if (item.created) {
      fs.rmSync(item.abs, { force: true });
      continue;
    }
    const tmp = item.abs + '.harness-rollback-' + process.pid;
    fs.mkdirSync(path.dirname(item.abs), { recursive: true });
    let mode = 0o644;
    try { mode = fs.statSync(item.abs).mode; } catch {}
    fs.writeFileSync(tmp, item.beforeText, { mode });
    fs.renameSync(tmp, item.abs);
  }
  const out = {
    version: 1,
    actionId: actionId || null,
    at: new Date().toISOString(),
    workspace,
    rollbackOf: journalAbs,
    status: 'applied',
    files: prepared.map((p) => p.rel),
  };
  const outFile = path.join(workspace, '.harness', 'journal', 'rollback-' + String(actionId || Date.now()) + '.json');
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
  try { fs.rmSync(search.cachePath(workspace), { force: true }); } catch {}
  search.updateTrigramFiles(workspace, out.files);
  codeIntel.invalidateFiles(workspace, out.files);
  workspaceExec.clearExecCache();
  return { ok: true, data: { journal: toPosix(path.relative(workspace, outFile)), files: out.files } };
}

const SCHEMA_HINTS = {
  'repo.search': '{"query": string, "scope"?: string[], "match"?: "auto"|"literal"|"regex"|"hybrid", "limit"?: number}',
  'repo.read': '{"path": string, "from"?: number, "to"?: number, "expectedDigest"?: string}',
  'repo.list': '{"scope"?: string[], "depth"?: number, "limit"?: number}',
  'repo.map': '{"scope"?: string[], "query"?: string, "limit"?: number}',
  'repo.outline': '{"path": string}',
  'repo.symbol': '{"name": string, "scope"?: string[]}',
  'repo.references': '{"name": string, "scope"?: string[]}',
  'repo.graph': '{"scope"?: string[], "path"?: string}',
  'repo.impact': '{"path"?: string, "paths"?: string[], "scope"?: string[], "depth"?: number}',
  'repo.tests': '{"path"?: string, "paths"?: string[], "scope"?: string[]}',
  'repo.locate': '{"query"?: string, "symbol"?: string, "path"?: string, "line"?: number, "column"?: number, "stack"?: string, "scope"?: string[], "hierarchy"?: boolean}',
  'repo.explore': '{"query"?: string, "symbol"?: string, "path"?: string, "stack"?: string, "scope"?: string[], "limit"?: number}',
  'repo.diff': '{"path"?: string, "paths"?: string[], "staged"?: boolean, "base"?: string, "statOnly"?: boolean, "maxBytes"?: number}',
  'repo.apply_patch': '{"changes": [{"path": string, "find"?: string, "replace"?: string, "symbol"?: string, "from"?: number, "to"?: number, "text"?: string, "create"?: boolean, "expectedDigest"?: string}]} or {"format":"unified","diff": string}',
  'repo.apply_transaction': '{"changes": array, "verifyCommand"?: string, "rollbackOnVerifyFail"?: boolean, "lspDiagnostics"?: boolean}',
  'lsp.query': '{"action": "diagnostics"|"definition"|"references"|"hover"|"symbols"|"status", "path"?: string, "line"?: number, "column"?: number}',
  'repo.rollback': '{"journal": string}',
  'repo.fix_verify': '{"changes"?: array, "diff"?: string, "test"?: boolean, "testModule"?: string, "testCommand"?: string, "diagnostics"?: boolean, "timeoutMs"?: number}',
  'workspace.test': '{"module"?: string, "path"?: string, "command"?: string, "filter"?: string, "background"?: boolean, "timeoutMs"?: number}',
  'workspace.diagnostics': '{"module"?: string, "path"?: string, "command"?: string, "timeoutMs"?: number}',
  'workspace.job': '{"jobId"?: string, "action"?: "status"|"wait"|"list"|"cancel", "timeoutMs"?: number}',
  'agent.spawn': '{"role": "explore"|"reviewer"|"tester"|"planner", "goal": string, "budgetTurns"?: number, "timeoutMs"?: number}',
  'agent.race': '{"strategies": [{"id"?: string, "goal": string, "provider"?: string, "model"?: string}], "verifyCommand": string, "autoApply"?: boolean}',
  'plan.update': '{"steps"?: array, "add"?: array, "complete"?: string, "status"?: string, "id"?: string, "next"?: string, "evidence"?: string}',
  'checkpoint.create': '{"label"?: string, "files"?: string[]}',
  'checkpoint.restore': '{"id": string}',
  'checkpoint.list': '{}',
  'checkpoint.diff': '{"id": string}',
  'history.search': '{"query"?: string, "path"?: string, "failure"?: string, "regex"?: boolean, "limit"?: number}',
  'tool.batch': '{"actions": [{"id"?: string, "tool": string, "args"?: object}]}',
  'skill.load': '{"name": string}',
};

function attachSchemaHint(tool, res) {
  if (res && !res.ok && res.code === 'invalid_args' && SCHEMA_HINTS[tool] && !res.schema) {
    return { ...res, schema: SCHEMA_HINTS[tool] };
  }
  return res;
}

/**
 * Read-only structured git diff for workspace files, respecting .cursorignore
 * and secret filters.
 */
function diffRepo(workspace, args = {}) {
  workspace = canonicalRoot(workspace);
  const matcher = ignore.getIgnoreMatcher(workspace);
  const reqPaths = Array.isArray(args.paths) ? args.paths.map(String) : (args.path ? [String(args.path)] : []);
  for (const p of reqPaths) {
    const rel = String(p || '').replace(/^\.\//, '');
    const abs = insidePath(workspace, rel);
    if (!abs) return { ok: false, code: 'out_of_scope', error: 'path outside workspace: ' + rel };
    if (matcher.isCursorIgnored(rel)) return { ok: false, code: 'policy_denied', error: 'blocked by .cursorignore: ' + rel };
  }
  const base = args.base ? String(args.base).trim() : '';
  if (base && (base.startsWith('-') || !/^[A-Za-z0-9._\/~^@:]+$/.test(base))) {
    return { ok: false, code: 'invalid_args', error: 'invalid git base ref' };
  }
  const maxBytes = Math.max(1000, Math.min(48000, Number(args.maxBytes) || 24000));
  const execGit = (gitArgs) => execFileSync('git', gitArgs, {
    cwd: workspace, encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 8000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });

  try {
    execGit(['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { ok: false, code: 'tool_error', error: 'workspace is not a git repository' };
  }

  const baseArgs = ['diff', '--no-color'];
  if (args.staged) baseArgs.push('--staged');
  if (base) baseArgs.push(base);
  const statArgs = [...baseArgs, '--stat', ...(reqPaths.length ? ['--', ...reqPaths] : [])];
  const nameArgs = [...baseArgs, '--name-only', ...(reqPaths.length ? ['--', ...reqPaths] : [])];

  let stat = '';
  let files = [];
  try {
    stat = execGit(statArgs).trim();
    files = execGit(nameArgs).split('\n').map((s) => s.trim()).filter(Boolean);
  } catch (e) {
    return { ok: false, code: 'tool_error', error: 'git diff failed: ' + (e.message || e) };
  }

  const safeFiles = files.filter((f) => !matcher.isCursorIgnored(f) && !/(^|\/)(\.env|\.env\..*|.*\.pem|.*\.key)$/i.test(f));
  if (args.statOnly) {
    return { ok: true, data: { files: safeFiles, stat, diff: '', truncated: false, base: base || (args.staged ? 'STAGED' : 'WORKTREE') } };
  }

  let diff = '';
  if (safeFiles.length) {
    try {
      diff = execGit([...baseArgs, '--', ...safeFiles]);
    } catch (e) {
      return { ok: false, code: 'tool_error', error: 'git diff failed: ' + (e.message || e) };
    }
  }
  const truncated = Buffer.byteLength(diff) > maxBytes;
  if (truncated) diff = diff.slice(0, maxBytes) + '\n... (diff truncated)';
  return {
    ok: true,
    data: {
      files: safeFiles,
      stat,
      diff,
      truncated,
      base: base || (args.staged ? 'STAGED' : 'WORKTREE'),
    },
  };
}

function locateRepo(workspace, args = {}) {  const stackText = String(args.stack || '');
  let stackHits = [];
  if (stackText) {
    const re = /([^\s():]+\.(?:java|kt|kts|js|mjs|cjs|ts|tsx|jsx|py|go|rs|rb|php|cs|scala)):(\d+)(?::(\d+))?/g;
    let m;
    while ((m = re.exec(stackText)) && stackHits.length < 5) {
      stackHits.push({ path: m[1].replace(/^file:\/\//, ''), line: Number(m[2]) || null, column: Number(m[3]) || null });
    }
    if (!args.path && !args.query && !args.symbol && stackHits.length) {
      args = { ...args, path: stackHits[0].path, line: stackHits[0].line, column: stackHits[0].column };
    }
  }
  const query = String(args.query || args.symbol || '').trim();
  if (!query && !args.path) return { ok: false, code: 'invalid_args', error: 'query, symbol or path:line is required' };
  const scope = args.scope || ['.'];
  const found = query ? search.search(workspace, {
    query,
    scope,
    strategy: 'auto',
    limit: Math.max(1, Math.min(5, Number(args.limit) || 5)),
  }) : { ok: true, data: { hits: [], strategy: 'none' } };
  if (!found.ok) return found;
  const definitions = [];
  for (const hit of (found.data.hits || []).slice(0, 3)) {
    const read = search.read(workspace, {
      path: hit.path,
      from: Math.max(1, hit.from - 2),
      to: hit.to + 8,
    });
    definitions.push({
      path: hit.path,
      from: hit.from,
      to: hit.to,
      symbol: hit.symbol || '',
      reason: hit.reason,
      snippet: hit.snippet,
      digest: read.ok ? read.data.digest : null,
      text: read.ok ? read.data.text : '',
      truncated: read.ok ? read.data.truncated : false,
    });
  }
  let hierarchyData = null;
  if (args.hierarchy !== false && (args.symbol || args.path || query)) {
    hierarchyData = hierarchy.callHierarchy(workspace, {
      symbol: args.symbol || query,
      path: args.path,
      line: args.line,
      column: args.column,
      scope,
      limit: args.hierarchyLimit,
    });
    if (hierarchyData.ok && !definitions.length) {
      for (const def of hierarchyData.data.definitions || []) {
        const read = search.read(workspace, { path: def.path, from: Math.max(1, def.line - 2), to: def.line + 8 });
        definitions.push({
          path: def.path, from: def.line, to: def.line, symbol: def.symbol || hierarchyData.data.symbol,
          reason: 'symbol definition', snippet: read.ok ? read.data.text : def.text,
          digest: def.digest, text: read.ok ? read.data.text : '', truncated: false,
        });
      }
    }
  }
  const paths = [...new Set(definitions.map((d) => d.path))];
  const impact = paths.length ? impactRepo(workspace, { paths, scope: ['.'] }) : { ok: true, data: { affected: [] } };
  const tests = paths.length ? testsRepo(workspace, { paths, scope: ['.'] }) : { ok: true, data: { suggestions: [] } };
  return {
    ok: true,
    data: {
      query: query || hierarchyData?.data?.symbol || '',
      stack: stackHits,
      strategy: found.data.strategy,
      target: hierarchyData && hierarchyData.ok ? hierarchyData.data.target : null,
      definitions,
      affected: impact.ok ? impact.data.affected.slice(0, 10) : [],
      tests: tests.ok ? tests.data.suggestions.slice(0, 5) : [],
      callers: hierarchyData && hierarchyData.ok ? hierarchyData.data.callers : [],
      callees: hierarchyData && hierarchyData.ok ? hierarchyData.data.callees : [],
      unresolved: hierarchyData && hierarchyData.ok ? hierarchyData.data.unresolved : [],
      ambiguous: !!(hierarchyData && hierarchyData.ok && hierarchyData.data.ambiguous),
      coverage: hierarchyData && hierarchyData.ok ? hierarchyData.data.coverage : null,
      revision: hierarchyData && hierarchyData.ok ? hierarchyData.data.revision : null,
      truncated: definitions.some((d) => d.truncated),
      advisory: true,
    },
  };
}

function exploreRepo(workspace, args = {}) {
  const loc = locateRepo(workspace, {
    query: args.query || args.symbol || '',
    stack: args.stack || '',
    path: args.path || '',
    line: args.line,
    scope: args.scope || ['.'],
    limit: Math.max(1, Math.min(8, Number(args.limit) || 6)),
  });
  if (!loc.ok) return loc;
  const definitions = (loc.data.definitions || []).slice(0, 5).map((d) => ({
    path: d.path,
    from: d.from,
    to: d.to,
    symbol: d.symbol || '',
    snippet: String(d.text || d.snippet || '').split(/\r?\n/).slice(0, 24).join('\n').slice(0, 1600),
  }));
  return {
    ok: true,
    data: {
      query: loc.data.query,
      stack: loc.data.stack || [],
      definitions,
      callers: (loc.data.callers || []).slice(0, 8),
      callees: (loc.data.callees || []).slice(0, 8),
      affected: (loc.data.affected || []).slice(0, 10),
      tests: (loc.data.tests || []).slice(0, 8),
      ambiguous: !!loc.data.ambiguous,
      advisory: true,
    },
  };
}

function runBatch(workspace, args = {}, opts = {}) {
  const actions = Array.isArray(args.actions) ? args.actions.slice(0, 3) : [];
  if (!actions.length) return { ok: false, code: 'invalid_args', error: 'actions[] is required (max 3)' };
  const allowed = new Set(['repo.search', 'repo.read', 'repo.list', 'repo.map', 'repo.outline', 'repo.symbol', 'repo.references', 'repo.graph', 'repo.impact', 'repo.tests', 'repo.diff', 'repo.locate', 'repo.explore']);
  const results = [];
  let bytes = 0;
  for (const action of actions) {
    const name = String(action && action.tool || '');
    if (!allowed.has(name)) {
      results.push({ tool: name, ok: false, code: 'policy_denied', error: 'not allowed in batch' });
      continue;
    }
    const result = runTool(workspace, name, action.args || {}, { batch: true });
    const size = Buffer.byteLength(JSON.stringify(result));
    if (bytes + size > 60000) {
      results.push({ tool: name, ok: false, code: 'output_limit', error: 'batch output limit reached' });
      break;
    }
    bytes += size;
    results.push({ tool: name, ...result });
  }
  return { ok: true, data: { results, bytes } };
}

function runTool(workspace, name, args = {}, opts = {}) {
  let res;
  switch (name) {
    case 'repo.search': res = search.search(workspace, args); break;
    case 'repo.read': res = search.read(workspace, args); break;
    case 'repo.list': res = search.list(workspace, args); break;
    case 'repo.map': res = mapRepo(workspace, args); break;
    case 'repo.outline': res = outlineRepo(workspace, args); break;
    case 'repo.symbol': res = symbolRepo(workspace, args); break;
    case 'repo.references': res = referencesRepo(workspace, args); break;
    case 'repo.graph': res = graphRepo(workspace, args); break;
    case 'repo.impact': res = impactRepo(workspace, args); break;
    case 'repo.tests': res = testsRepo(workspace, args); break;
    case 'repo.diff': res = diffRepo(workspace, args); break;
    case 'repo.locate': res = locateRepo(workspace, args); break;
    case 'repo.explore': res = exploreRepo(workspace, args); break;
    case 'workspace.diagnostics': res = diagnosticsRepo(workspace, args); break;
    case 'workspace.test': res = testRepo(workspace, args); break;
    case 'repo.apply_patch':
      if (opts.readonly) res = { ok: false, code: 'policy_denied', error: 'read-only mode' };
      else res = applyPatch(workspace, args, opts.actionId, opts);
      break;
    case 'repo.rollback':
      if (opts.readonly) res = { ok: false, code: 'policy_denied', error: 'read-only mode' };
      else res = rollback(workspace, args, opts.actionId);
      break;
    case 'tool.batch': res = runBatch(workspace, args, opts); break;
    default:
      res = { ok: false, code: 'invalid_args', error: 'unknown tool: ' + name };
  }
  return attachSchemaHint(name, res);
}

async function runToolAsync(workspace, name, args = {}, opts = {}) {
  if (name === 'repo.apply_transaction') {
    if (opts.readonly) return attachSchemaHint(name, { ok: false, code: 'policy_denied', error: 'read-only mode' });
    return attachSchemaHint(name, await applyTransactionAsync(workspace, args, opts.actionId, opts));
  }
  if (name === 'lsp.query') return attachSchemaHint(name, await lspClient.queryLsp(workspace, args, opts));
  if (name === 'repo.apply_patch') {
    const res = runTool(workspace, name, args, opts);
    if (res.ok && !args.dryRun && (args.lspDiagnostics === true || process.env.HARNESS_LSP === '1')) {
      const paths = (res.data && res.data.changes || []).map((c) => c.path).filter(Boolean);
      const diags = await lspClient.diagnosticsForFiles(workspace, paths, opts).catch(() => []);
      if (diags.length) res.data.lspDiagnostics = diags;
    }
    return attachSchemaHint(name, res);
  }
  if (name === 'repo.fix_verify') return attachSchemaHint(name, await fixVerifyAsync(workspace, args, opts));
  if (name === 'workspace.test') {
    return attachSchemaHint(name, await workspaceExec.runTest(workspace, {
      ...args,
      ...(opts.sandboxMode ? { sandboxMode: opts.sandboxMode } : {}),
      ...(opts.noNetwork ? { noNetwork: opts.noNetwork } : {}),
      ...(opts.harnessHome ? { harnessHome: opts.harnessHome } : {}),
    }));
  }
  if (name === 'workspace.diagnostics') {
    return attachSchemaHint(name, await workspaceExec.runDiagnostics(workspace, {
      ...args,
      ...(opts.sandboxMode ? { sandboxMode: opts.sandboxMode } : {}),
      ...(opts.noNetwork ? { noNetwork: opts.noNetwork } : {}),
      ...(opts.harnessHome ? { harnessHome: opts.harnessHome } : {}),
    }));
  }
  if (name === 'tool.batch') return attachSchemaHint(name, await runBatchAsync(workspace, args, opts));
  if (name === 'repo.search' && (args.match === 'literal' || args.match === 'regex')) {
    return attachSchemaHint(name, await search.searchPatternAsync(workspace, args, opts));
  }
  if (name === 'repo.read') {
    // Keep range/digest semantics identical; the file read itself is cheap, but
    // yielding lets independent literal searches overlap with it.
    await new Promise((resolve) => setImmediate(resolve));
    if (opts.signal && opts.signal.aborted) return { ok: false, code: 'cancelled', error: 'cancelled' };
    return attachSchemaHint(name, search.read(workspace, args));
  }
  await new Promise((resolve) => setImmediate(resolve));
  if (opts.signal && opts.signal.aborted) return { ok: false, code: 'cancelled', error: 'cancelled' };
  return runTool(workspace, name, args, opts);
}

function leafStatus(result) {
  if (!result || result.ok === false) {
    if (result && result.code === 'cancelled') return 'cancelled';
    if (result && result.code === 'timeout') return 'timeout';
    return 'error';
  }
  const data = result.data || {};
  if (data.truncated) return 'truncated';
  if (Array.isArray(data.hits) && data.hits.length === 0) return 'no_hits';
  if (Array.isArray(data.results) && data.results.every((r) => r.status === 'no_hits')) return 'no_hits';
  return 'ok';
}

function normalizeBatchAction(action, index) {
  return {
    id: action && action.id != null ? String(action.id) : String(index + 1),
    tool: String(action && action.tool || ''),
    args: (action && action.args && typeof action.args === 'object' && !Array.isArray(action.args))
      ? action.args : {},
  };
}

async function runBatchAsync(workspace, args = {}, opts = {}) {
  const raw = Array.isArray(args.actions) ? args.actions : [];
  if (!raw.length) return { ok: false, code: 'invalid_args', error: 'actions[] is required (max 3)' };
  const maxActions = Math.max(1, Math.min(16, Number(args.maxActions || opts.maxActions) || 3));
  const maxConcurrency = Math.max(1, Math.min(8, Number(args.concurrency || opts.concurrency) || 2));
  const skipped = Math.max(0, raw.length - maxActions);
  const actions = raw.slice(0, maxActions).map(normalizeBatchAction);
  const allowed = new Set([
    'repo.search', 'repo.read', 'repo.list', 'repo.map', 'repo.outline', 'repo.symbol',
    'repo.references', 'repo.graph', 'repo.impact', 'repo.tests', 'repo.diff', 'repo.locate', 'repo.explore',
  ]);
  const started = Date.now();
  const results = new Array(actions.length);
  let scans = 0;

  const decide = (action) => {
    if (opts.decide) return opts.decide(action.tool, action.args);
    return { decision: 'allow', code: 'ok' };
  };

  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    if (!allowed.has(action.tool)) {
      results[i] = {
        id: action.id, tool: action.tool, ok: false,
        code: 'policy_denied', error: 'not allowed in batch: ' + action.tool, status: 'error',
      };
      continue;
    }
    const decision = decide(action);
    if (decision.decision !== 'allow') {
      results[i] = {
        id: action.id, tool: action.tool, ok: false,
        code: decision.code || 'policy_denied', error: decision.reason || 'denied', status: 'error',
      };
    }
  }

  const pending = actions.map((action, i) => ({ action, i })).filter((item) => !results[item.i]);
  const allLiteral = pending.length > 1 && pending.every(({ action }) => (
    action.tool === 'repo.search' && action.args.match === 'literal'
  ));
  const sameGroup = allLiteral && pending.every(({ action }) => (
    JSON.stringify(action.args.scope || ['.']) === JSON.stringify(pending[0].action.args.scope || ['.'])
    && (action.args.caseSensitive === true) === (pending[0].action.args.caseSensitive === true)
    && (Number(action.args.limit) || 5) === (Number(pending[0].action.args.limit) || 5)
  ));

  if (sameGroup) {
    const remaining = opts.deadline ? opts.deadline - Date.now() : null;
    if (remaining != null && remaining <= 0) {
      for (const { action, i } of pending) {
        results[i] = {
          id: action.id, tool: action.tool, ok: false,
          code: 'timeout', error: 'batch deadline exceeded', status: 'timeout',
        };
      }
      return {
        ok: true,
        data: {
          results,
          skipped,
          concurrency: 1,
          scans: 0,
          durationMs: Date.now() - started,
        },
      };
    }
    scans = 1;
    const grouped = await search.searchPatternGroupAsync(workspace, {
      queries: pending.map(({ action }) => ({ id: action.id, query: action.args.query })),
      scope: pending[0].action.args.scope || ['.'],
      caseSensitive: pending[0].action.args.caseSensitive === true,
      limit: Number(pending[0].action.args.limit) || 5,
      backend: pending[0].action.args.backend,
    }, {
      ...opts,
      timeoutMs: remaining != null ? Math.max(100, Math.min(Number(opts.timeoutMs) || 10000, remaining)) : opts.timeoutMs,
    });
    for (const { action, i } of pending) {
      if (!grouped.ok) {
        results[i] = { id: action.id, tool: action.tool, ok: false, code: grouped.code, error: grouped.error, status: leafStatus(grouped) };
        continue;
      }
      const group = grouped.data.groups[action.id] || { hits: [], truncated: false };
      results[i] = {
        id: action.id,
        tool: action.tool,
        ok: true,
        status: group.hits.length ? (group.truncated ? 'truncated' : 'ok') : 'no_hits',
        data: {
          query: action.args.query,
          match: 'literal',
          backend: grouped.data.backend,
          hits: group.hits,
          truncated: group.truncated,
          scanned: grouped.data.scanned,
          grouped: true,
        },
      };
    }
  } else {
    let cursor = 0;
    const worker = async () => {
      while (cursor < pending.length) {
        const item = pending[cursor++];
        if (opts.signal && opts.signal.aborted) {
          results[item.i] = {
            id: item.action.id, tool: item.action.tool, ok: false,
            code: 'cancelled', error: 'cancelled', status: 'cancelled',
          };
          continue;
        }
        if (opts.deadline && Date.now() > opts.deadline) {
          results[item.i] = {
            id: item.action.id, tool: item.action.tool, ok: false,
            code: 'timeout', error: 'batch deadline exceeded', status: 'timeout',
          };
          continue;
        }
        scans++;
        let result;
        try {
          const exec = opts.executor || runToolAsync;
          result = await exec(workspace, item.action.tool, item.action.args, opts);
        } catch (e) {
          result = { ok: false, code: 'tool_error', error: e.message };
        }
        results[item.i] = {
          id: item.action.id,
          tool: item.action.tool,
          ok: !!result.ok,
          status: leafStatus(result),
          ...(result.ok ? { data: result.data } : { code: result.code || 'tool_error', error: result.error }),
        };
      }
    };
    const workers = Array.from({ length: Math.min(maxConcurrency, pending.length) }, () => worker());
    await Promise.all(workers);
  }

  return {
    ok: true,
    data: {
      results,
      skipped,
      concurrency: sameGroup ? 1 : Math.min(maxConcurrency, pending.length),
      scans,
      durationMs: Date.now() - started,
    },
  };
}

module.exports = {
  runTool,
  runToolAsync,
  runBatchAsync,
  applyPatch,
  applyTransactionAsync,
  rollback,
  mapRepo,
  outlineRepo,
  symbolRepo,
  referencesRepo,
  graphRepo,
  impactRepo,
  testsRepo,
  locateRepo,
  diffRepo,
  attachSchemaHint,
  SCHEMA_HINTS,
};
