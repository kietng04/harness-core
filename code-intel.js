'use strict';

/*
 * Multi-language Code Intelligence Engine (zero external dependencies).
 *
 * Provides:
 *   - Incremental per-workspace Symbol Table & Import Graph cache (mtime/size keyed)
 *   - Multi-language symbol + import extraction: JS/TS/JSX/TSX, Java/Kotlin,
 *     Python, Go, Rust, C/C++, Svelte/Vue
 *   - Iterative PageRank dependency ranking for ultra-high-signal repo maps
 *   - Fast structured file outline (`repo.outline`) with exact line ranges
 *   - Shared workspace walk cache so compound tools (repo.locate, repo.explore)
 *     never walk or re-read the repo 4 times in a single call.
 */

const fs = require('fs');
const path = require('path');

const CACHE_TTL_MS = 1200;
const MAX_WORKSPACES = 16;
const MAX_PARSE_BYTES = 512 * 1024;

// workspaceRoot -> { files: Map<rel, Entry>, graphAt, walkCache, ... }
const WORKSPACE_CACHE = new Map();

function canonicalRoot(root) {
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
}

function toPosix(p) {
  return String(p || '').split(path.sep).join('/');
}

function detectLanguage(rel) {
  const ext = path.extname(rel).toLowerCase();
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.jsx') return 'js';
  if (ext === '.ts' || ext === '.tsx') return 'ts';
  if (ext === '.java') return 'java';
  if (ext === '.kt' || ext === '.kts') return 'kotlin';
  if (ext === '.py') return 'python';
  if (ext === '.go') return 'go';
  if (ext === '.rs') return 'rust';
  if (ext === '.c' || ext === '.h' || ext === '.cc' || ext === '.cpp' || ext === '.hpp') return 'cpp';
  if (ext === '.svelte' || ext === '.vue') return 'sfc';
  if (ext === '.rb') return 'ruby';
  if (ext === '.php') return 'php';
  if (ext === '.cs') return 'csharp';
  if (ext === '.swift') return 'swift';
  return 'other';
}

const CONTROL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'try', 'finally',
  'throw', 'new', 'typeof', 'instanceof', 'delete', 'void', 'await', 'yield',
  'super', 'this', 'constructor', 'import', 'export', 'require', 'from', 'as',
  'default', 'case', 'break', 'continue', 'do', 'with', 'debugger', 'in', 'of',
  'synchronized', 'assert', 'package', 'extends', 'implements', 'throws',
]);

/*
 * Fast brace-block end-line finder for C-like languages (JS/TS/Java/Go/Rust/C++).
 */
function findBraceEnd(lines, startIdx, maxSpan = 400) {
  let depth = 0;
  let opened = false;
  const limit = Math.min(lines.length - 1, startIdx + maxSpan);
  for (let i = startIdx; i <= limit; i++) {
    const raw = lines[i];
    let inStr = '';
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j];
      if (inStr) {
        if (ch === '\\') { j++; continue; }
        if (ch === inStr) inStr = '';
        continue;
      }
      if (ch === '/' && raw[j + 1] === '/') break;
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
      if (ch === '{') { depth++; opened = true; }
      else if (ch === '}') {
        depth--;
        if (opened && depth <= 0) return i + 1;
      }
    }
    if (!opened && i - startIdx >= 3) return startIdx + 1;
  }
  return opened ? Math.min(lines.length, startIdx + 1 + maxSpan) : startIdx + 1;
}

/*
 * Fast indentation-based end-line finder for Python.
 */
function findIndentEnd(lines, startIdx, maxSpan = 300) {
  const baseIndent = (lines[startIdx] || '').match(/^(\s*)/)[1].length;
  const limit = Math.min(lines.length - 1, startIdx + maxSpan);
  let lastNonEmpty = startIdx;
  for (let i = startIdx + 1; i <= limit; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) return lastNonEmpty + 1;
    lastNonEmpty = i;
  }
  return lastNonEmpty + 1;
}

/*
 * Multi-language symbol + import extractor.
 * Returns { lang, symbols: [{name, kind, line, endLine, exported, signature}], imports: [spec], packageName }.
 */
function extractFileIntel(rel, text) {
  const lang = detectLanguage(rel);
  const symbols = [];
  const imports = [];
  let packageName = '';
  const rawText = String(text || '');
  const lines = rawText.split('\n');
  const seenSym = new Set();

  const pushSym = (name, kind, lineIdx, opts = {}) => {
    if (!name || CONTROL_KEYWORDS.has(name)) return;
    const key = name + ':' + (lineIdx + 1);
    if (seenSym.has(key)) return;
    seenSym.add(key);
    const sig = String(lines[lineIdx] || '').trim().slice(0, 140);
    symbols.push({
      name,
      kind,
      line: lineIdx + 1,
      endLine: opts.endLine || (lineIdx + 1),
      exported: !!opts.exported,
      signature: sig,
    });
  };

  if (lang === 'js' || lang === 'ts' || lang === 'sfc') {
    let inBlockComment = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (inBlockComment) {
        if (trimmed.includes('*/')) inBlockComment = false;
        continue;
      }
      if (trimmed.startsWith('/*')) {
        if (!trimmed.includes('*/')) inBlockComment = true;
        continue;
      }
      if (trimmed.startsWith('//')) continue;

      // Imports & requires
      for (const m of line.matchAll(/(?:require\s*\(\s*|from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)) {
        imports.push(m[1]);
      }

      const exported = /^\s*export\b/.test(line);
      let m;
      // function / class / interface / type / enum declarations
      m = /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (m) {
        const kind = m[1].startsWith('function') ? 'function' : m[1];
        pushSym(m[2], kind, i, { exported, endLine: findBraceEnd(lines, i) });
        continue;
      }
      // const/let/var foo = (...) => / function / class / real constant (skip bare require() aliases)
      m = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.+)/.exec(line);
      if (m) {
        const rhs = m[2].trim();
        if (/^require\s*\(/.test(rhs)) continue;
        const isFn = /^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|^(?:async\s+)?function\b/.test(rhs);
        const isCls = /^class\b/.test(rhs);
        const kind = isFn ? 'function' : (isCls ? 'class' : 'const');
        // Include top-level consts (indent === 0) or exported/function/class bindings
        const indent = line.length - line.trimStart().length;
        if (indent === 0 || exported || isFn || isCls) {
          pushSym(m[1], kind, i, {
            exported,
            endLine: (isFn || isCls) ? findBraceEnd(lines, i) : i + 1,
          });
        }
        continue;
      }
      // Class method declarations: `  async handleRequest(req, res) {`
      m = /^\s{1,8}(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{/.exec(line);
      if (m && !CONTROL_KEYWORDS.has(m[1])) {
        pushSym(m[1], 'method', i, { exported: false, endLine: findBraceEnd(lines, i) });
        continue;
      }
      // CommonJS exports.foo = ...
      m = /^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/.exec(line);
      if (m) {
        pushSym(m[1], 'export', i, { exported: true, endLine: findBraceEnd(lines, i) });
      }
    }
  } else if (lang === 'java' || lang === 'kotlin') {
    let inBlockComment = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (inBlockComment) {
        if (trimmed.includes('*/')) inBlockComment = false;
        continue;
      }
      if (trimmed.startsWith('/*')) {
        if (!trimmed.includes('*/')) inBlockComment = true;
        continue;
      }
      if (trimmed.startsWith('//') || trimmed.startsWith('@')) continue;

      let m = /^\s*package\s+([\w.]+)/.exec(line);
      if (m) { packageName = m[1]; continue; }
      m = /^\s*import\s+(?:static\s+)?([\w.*]+)/.exec(line);
      if (m) { imports.push(m[1]); continue; }

      const exported = /\bpublic\b/.test(line) || (lang === 'kotlin' && !/\bprivate\b/.test(line));
      m = /\b(class|interface|enum|record|object|data\s+class)\s+([A-Za-z_][\w$]*)/.exec(line);
      if (m) {
        pushSym(m[2], m[1].replace(/\s+/g, '_'), i, { exported, endLine: findBraceEnd(lines, i) });
        continue;
      }
      if (lang === 'kotlin') {
        m = /\bfun\s+(?:<[^>]+>\s+)?(?:[A-Za-z_][\w$.]*\.)?([A-Za-z_][\w$]*)\s*\(/.exec(line);
        if (m) {
          pushSym(m[1], 'method', i, { exported, endLine: findBraceEnd(lines, i) });
          continue;
        }
      } else {
        // Java method: modifiers + returnType + name(args)
        m = /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|native|default|strictfp)\s+)*(?:<[^>]+>\s+)?(?:[\w$.<>[\]?,\s]+?)\s+([a-zA-Z_][\w$]*)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{/.exec(line);
        if (m && !CONTROL_KEYWORDS.has(m[1])) {
          pushSym(m[1], 'method', i, { exported, endLine: findBraceEnd(lines, i) });
        }
      }
    }
  } else if (lang === 'python') {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      let m = /^\s*from\s+([\w.]+)\s+import\s+(.+)/.exec(line);
      if (m) { imports.push(m[1]); continue; }
      m = /^\s*import\s+([\w.,\s]+)/.exec(line);
      if (m) {
        for (const part of m[1].split(',')) {
          const mod = part.trim().split(/\s+as\s+/)[0].trim();
          if (mod) imports.push(mod);
        }
        continue;
      }
      m = /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_][\w]*)/.exec(line);
      if (m) {
        const indent = m[1].length;
        const kind = m[2] === 'class' ? 'class' : (indent > 0 ? 'method' : 'function');
        pushSym(m[3], kind, i, {
          exported: !m[3].startsWith('_'),
          endLine: findIndentEnd(lines, i),
        });
      }
    }
  } else if (lang === 'go') {
    let inImportBlock = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//')) continue;
      if (/^package\s+([\w]+)/.test(trimmed)) {
        packageName = trimmed.split(/\s+/)[1] || '';
        continue;
      }
      if (/^import\s*\(/.test(trimmed)) { inImportBlock = true; continue; }
      if (inImportBlock) {
        if (trimmed === ')') { inImportBlock = false; continue; }
        const im = /"([^"]+)"/.exec(trimmed);
        if (im) imports.push(im[1]);
        continue;
      }
      let m = /^import\s+(?:[\w._]+\s+)?"([^"]+)"/.exec(trimmed);
      if (m) { imports.push(m[1]); continue; }
      m = /^func\s+(?:\([^)]*\)\s+)?([A-Za-z_][\w]*)\s*(?:\[[^\]]*\])?\(/.exec(trimmed);
      if (m) {
        const isMethod = /^func\s+\(/.test(trimmed);
        pushSym(m[1], isMethod ? 'method' : 'function', i, {
          exported: /^[A-Z]/.test(m[1]),
          endLine: findBraceEnd(lines, i),
        });
        continue;
      }
      m = /^type\s+([A-Za-z_][\w]*)\s+(struct|interface|[\w*[\]]+)/.exec(trimmed);
      if (m) {
        pushSym(m[1], m[2] === 'struct' || m[2] === 'interface' ? m[2] : 'type', i, {
          exported: /^[A-Z]/.test(m[1]),
          endLine: trimmed.includes('{') ? findBraceEnd(lines, i) : i + 1,
        });
      }
    }
  } else if (lang === 'rust') {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//')) continue;
      let m = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/.exec(line);
      if (m) { imports.push(m[1].trim()); continue; }
      m = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][\w]*)\s*;/.exec(line);
      if (m) { imports.push('./' + m[1]); continue; }
      const exported = /^\s*pub\b/.test(line);
      m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(fn|struct|enum|trait|type|mod)\s+([A-Za-z_][\w]*)/.exec(line);
      if (m) {
        pushSym(m[2], m[1] === 'fn' ? 'function' : m[1], i, {
          exported,
          endLine: trimmed.includes('{') ? findBraceEnd(lines, i) : i + 1,
        });
      }
    }
  } else if (lang === 'cpp' || lang === 'csharp' || lang === 'swift' || lang === 'ruby' || lang === 'php') {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') && !trimmed.startsWith('#include')) continue;
      let m = /^\s*#include\s+["<]([^">]+)[">]/.exec(line);
      if (m) { imports.push(m[1]); continue; }
      m = /\b(class|struct|interface|enum|def|function)\s+([A-Za-z_][\w$]*)/.exec(line);
      if (m && !CONTROL_KEYWORDS.has(m[2])) {
        pushSym(m[2], m[1] === 'def' ? 'function' : m[1], i, {
          exported: !/\bprivate\b/.test(line),
          endLine: trimmed.includes('{') ? findBraceEnd(lines, i) : i + 1,
        });
      }
    }
  }

  return { lang, symbols, imports, packageName, lineCount: lines.length };
}

function getWorkspaceCache(root) {
  root = canonicalRoot(root);
  let entry = WORKSPACE_CACHE.get(root);
  if (!entry) {
    if (WORKSPACE_CACHE.size >= MAX_WORKSPACES) {
      const oldest = WORKSPACE_CACHE.keys().next().value;
      WORKSPACE_CACHE.delete(oldest);
    }
    entry = {
      root,
      files: new Map(), // rel -> { mtimeMs, size, intel }
      symbolMap: null,  // symbolLower -> [{ path, symbol, kind, line, endLine, exported, signature }]
      graphCache: null, // { at, scopeKey, graph, stamp }
      pageRankCache: new Map(), // queryKey -> Map<path, score>
      walkCache: new Map(), // scopeKey -> { at, files }
    };
    WORKSPACE_CACHE.set(root, entry);
  }
  return entry;
}

function invalidateFiles(root, relPaths) {
  root = canonicalRoot(root);
  const entry = WORKSPACE_CACHE.get(root);
  if (!entry) return;
  if (!relPaths || !relPaths.length) {
    WORKSPACE_CACHE.delete(root);
    return;
  }
  for (const p of relPaths) {
    const rel = toPosix(String(p || '')).replace(/^\.\//, '');
    entry.files.delete(rel);
  }
  entry.symbolMap = null;
  entry.graphCache = null;
  if (entry.pageRankCache) entry.pageRankCache.clear();
  entry.walkCache.clear();
}

function cachedWalk(searchMod, root, scope, depth = 12) {
  const canon = canonicalRoot(root);
  const ws = getWorkspaceCache(canon);
  const key = JSON.stringify(scope || ['.']) + ':' + depth;
  const now = Date.now();
  const hit = ws.walkCache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.files;
  const files = searchMod.walk(canon, scope || ['.'], depth);
  if (ws.walkCache.size > 32) ws.walkCache.clear();
  ws.walkCache.set(key, { at: now, files });
  return files;
}

function getFileIntel(root, rel, absPath) {
  const canon = canonicalRoot(root);
  const ws = getWorkspaceCache(canon);
  const abs = absPath || path.join(canon, rel);
  let st;
  try { st = fs.statSync(abs); } catch {
    ws.files.delete(rel);
    return null;
  }
  if (!st.isFile() || st.size > MAX_PARSE_BYTES) return null;
  const prev = ws.files.get(rel);
  if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
    return prev.intel;
  }
  let text;
  try { text = fs.readFileSync(abs, 'utf8'); } catch { return null; }
  if (text.includes('\u0000')) return null;
  const intel = extractFileIntel(rel, text);
  ws.files.set(rel, { mtimeMs: st.mtimeMs, size: st.size, intel });
  ws.symbolMap = null;
  ws.graphCache = null;
  if (ws.pageRankCache) ws.pageRankCache.clear();
  return intel;
}

function getSymbolMap(searchMod, root, scope = ['.']) {
  const canon = canonicalRoot(root);
  const ws = getWorkspaceCache(canon);
  const files = cachedWalk(searchMod, canon, scope, 12);
  if (ws.symbolMap && ws.symbolMapCount === files.length) {
    return { map: ws.symbolMap, files };
  }
  const map = new Map();
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const intel = getFileIntel(canon, file.rel, file.abs);
    if (!intel || !intel.symbols.length) continue;
    for (let j = 0; j < intel.symbols.length; j++) {
      const s = intel.symbols[j];
      const key = s.name.toLowerCase();
      let list = map.get(key);
      if (!list) { list = []; map.set(key, list); }
      list.push({
        path: file.rel,
        abs: file.abs,
        lang: intel.lang,
        symbol: s.name,
        kind: s.kind,
        line: s.line,
        endLine: s.endLine || s.line,
        exported: s.exported,
        signature: s.signature,
      });
    }
  }
  ws.symbolMap = map;
  ws.symbolMapCount = files.length;
  return { map, files };
}

function lookupSymbol(searchMod, root, name, scope = ['.']) {
  const canon = canonicalRoot(root);
  const key = String(name || '').trim().toLowerCase();
  if (!key) return [];
  const { map } = getSymbolMap(searchMod, canon, scope);
  return map.get(key) || [];
}

function peekSymbol(root, name) {
  const canon = canonicalRoot(root);
  const ws = WORKSPACE_CACHE.get(canon);
  if (!ws || !ws.symbolMap) return null;
  const key = String(name || '').trim().toLowerCase();
  return key ? (ws.symbolMap.get(key) || []) : null;
}

/*
 * Resolve an import specifier across JS/TS, Java, Python, Go, Rust, C++.
 */
function resolveImportSpec(root, fromRel, spec, lang, fileSet, javaIndex) {
  if (!spec) return null;
  // Relative JS/TS/Rust/C++ imports
  if (spec.startsWith('.')) {
    const base = path.resolve(path.dirname(path.join(root, fromRel)), spec);
    const candidates = [
      base, base + '.js', base + '.mjs', base + '.cjs', base + '.ts',
      base + '.tsx', base + '.jsx', base + '.py', base + '.go', base + '.rs',
      base + '.svelte', base + '.vue', base + '.h', base + '.hpp',
      path.join(base, 'index.js'), path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'), path.join(base, 'mod.rs'),
      path.join(base, '__init__.py'),
    ];
    for (const c of candidates) {
      const rel = toPosix(path.relative(root, c));
      if (fileSet.has(rel)) return rel;
    }
    return null;
  }
  // Java / Kotlin package imports: com.google.gson.stream.JsonReader -> .../com/google/gson/stream/JsonReader.java
  if ((lang === 'java' || lang === 'kotlin') && javaIndex) {
    const clean = spec.replace(/\.\*$/, '');
    if (javaIndex.has(clean)) return javaIndex.get(clean);
    // static import: com.pkg.Class.method -> com.pkg.Class
    const lastDot = clean.lastIndexOf('.');
    if (lastDot > 0) {
      const parent = clean.slice(0, lastDot);
      if (javaIndex.has(parent)) return javaIndex.get(parent);
    }
  }
  // Python module imports: pkg.sub.mod -> pkg/sub/mod.py or src/pkg/sub/mod.py
  if (lang === 'python') {
    const relMod = spec.replace(/\./g, '/');
    for (const cand of [relMod + '.py', relMod + '/__init__.py', 'src/' + relMod + '.py', 'src/' + relMod + '/__init__.py']) {
      if (fileSet.has(cand)) return cand;
    }
  }
  // Rust crate::foo::bar
  if (lang === 'rust' && spec.startsWith('crate::')) {
    const segs = spec.replace(/^crate::/, '').split('::').filter((s) => s && !s.includes('{') && s !== '*');
    for (let len = segs.length; len >= 1; len--) {
      const p = 'src/' + segs.slice(0, len).join('/');
      if (fileSet.has(p + '.rs')) return p + '.rs';
      if (fileSet.has(p + '/mod.rs')) return p + '/mod.rs';
    }
  }
  // C/C++ local header
  if (lang === 'cpp') {
    const base = path.resolve(path.dirname(path.join(root, fromRel)), spec);
    const rel = toPosix(path.relative(root, base));
    if (fileSet.has(rel)) return rel;
    if (fileSet.has(spec)) return spec;
  }
  return null;
}

/*
 * Build (or reuse cached) multi-language dependency graph + symbol map.
 */
function buildWorkspaceGraph(searchMod, root, scope = ['.'], depth = 8) {
  const canon = canonicalRoot(root);
  const ws = getWorkspaceCache(canon);
  const scopeKey = JSON.stringify(scope) + ':' + depth;
  const now = Date.now();
  if (ws.graphCache && ws.graphCache.scopeKey === scopeKey && now - ws.graphCache.at < CACHE_TTL_MS) {
    return ws.graphCache.graph;
  }

  const files = cachedWalk(searchMod, canon, scope, depth);
  const fileSet = new Set(files.map((f) => f.rel));
  const nodes = [];
  const edges = [];
  const unresolved = [];
  const fileIntel = new Map();
  const javaIndex = new Map();

  for (const file of files) {
    const intel = getFileIntel(canon, file.rel, file.abs);
    nodes.push({ path: file.rel, kind: path.extname(file.rel).slice(1) || 'file' });
    if (!intel) continue;
    fileIntel.set(file.rel, intel);
    if ((intel.lang === 'java' || intel.lang === 'kotlin') && intel.packageName) {
      const base = path.basename(file.rel, path.extname(file.rel));
      javaIndex.set(intel.packageName + '.' + base, file.rel);
    }
  }

  for (const file of files) {
    const intel = fileIntel.get(file.rel);
    if (!intel) continue;
    const seenTarget = new Set();
    for (const spec of intel.imports) {
      const to = resolveImportSpec(canon, file.rel, spec, intel.lang, fileSet, javaIndex);
      if (to && to !== file.rel) {
        if (!seenTarget.has(to)) {
          seenTarget.add(to);
          edges.push({ from: file.rel, to, kind: 'import' });
        }
      } else if (!to) {
        unresolved.push({ from: file.rel, spec });
      }
      if (edges.length >= 8000) break;
    }
    if (edges.length >= 8000) break;
  }

  const graph = { files, fileSet, nodes, edges, unresolved, fileIntel, root: canon, stamp: now };
  ws.graphCache = { at: now, scopeKey, graph, stamp: now };
  ws.pageRankCache.clear();
  // Populate warm O(1) symbolMap during graph build at zero extra I/O cost
  if (scopeKey === '["."]:8' || scopeKey === '["."]:12' || !ws.symbolMap) {
    const map = new Map();
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const intel = fileIntel.get(file.rel);
      if (!intel || !intel.symbols.length) continue;
      for (let j = 0; j < intel.symbols.length; j++) {
        const s = intel.symbols[j];
        const key = s.name.toLowerCase();
        let list = map.get(key);
        if (!list) { list = []; map.set(key, list); }
        list.push({
          path: file.rel, abs: file.abs, lang: intel.lang, symbol: s.name,
          kind: s.kind, line: s.line, endLine: s.endLine || s.line, exported: s.exported, signature: s.signature,
        });
      }
    }
    ws.symbolMap = map;
    ws.symbolMapCount = files.length;
  }
  return graph;
}

/*
 * Iterative PageRank over the file import graph.
 * Files imported by many central files rank highest — just like Aider's repo map,
 * plus optional query personalization (Personalized PageRank!).
 */
function rankFilesPageRank(graph, queryTokens = []) {
  const qTerms = (queryTokens || []).map((t) => String(t).toLowerCase()).filter((t) => t.length >= 2);
  const ws = graph.root ? WORKSPACE_CACHE.get(graph.root) : null;
  const cacheKey = String(graph.stamp || 0) + ':' + qTerms.join(',');
  if (ws && ws.pageRankCache && ws.pageRankCache.has(cacheKey)) {
    return ws.pageRankCache.get(cacheKey);
  }
  const paths = graph.nodes.map((n) => n.path);
  const n = paths.length;
  if (!n) return new Map();

  const outMap = new Map();
  const inMap = new Map();
  for (const p of paths) { outMap.set(p, []); inMap.set(p, []); }
  for (const e of graph.edges) {
    if (outMap.has(e.from) && inMap.has(e.to)) {
      outMap.get(e.from).push(e.to);
      inMap.get(e.to).push(e.from);
    }
  }

  const personal = new Map();
  let personalSum = 0;
  for (const p of paths) {
    let w = 1;
    const lower = p.toLowerCase();
    // Slight down-weight for tests/docs in structural centrality unless queried
    const isTest = /(^|\/)(__tests__|test|tests|spec)(\/|\.)|\.(test|spec)\./i.test(p);
    if (isTest && !qTerms.length) w *= 0.4;
    const intel = graph.fileIntel.get(p);
    if (intel && intel.symbols.length) w += Math.min(3, intel.symbols.length * 0.15);
    if (qTerms.length) {
      for (const qt of qTerms) {
        if (lower.includes(qt)) w += 8;
        if (intel && intel.symbols.some((s) => s.name.toLowerCase().includes(qt))) w += 10;
      }
    }
    personal.set(p, w);
    personalSum += w;
  }

  let scores = new Map();
  for (const p of paths) scores.set(p, (personal.get(p) || 1) / (personalSum || n));

  const damping = 0.85;
  for (let iter = 0; iter < 12; iter++) {
    const next = new Map();
    let dangling = 0;
    for (const p of paths) {
      if (outMap.get(p).length === 0) dangling += scores.get(p);
    }
    for (const p of paths) {
      let incoming = 0;
      for (const src of inMap.get(p)) {
        const deg = outMap.get(src).length || 1;
        incoming += scores.get(src) / deg;
      }
      const pWeight = (personal.get(p) || 1) / (personalSum || n);
      next.set(p, (1 - damping) * pWeight + damping * (incoming + dangling * pWeight));
    }
    scores = next;
  }
  if (ws && ws.pageRankCache) {
    if (ws.pageRankCache.size > 32) ws.pageRankCache.clear();
    ws.pageRankCache.set(cacheKey, scores);
  }
  return scores;
}

/*
 * Fast structured file outline (classes, methods, functions, exports, imports + line ranges).
 */
function fileOutline(workspace, rel) {
  const canon = canonicalRoot(workspace);
  const cleanRel = toPosix(String(rel || '')).replace(/^\.\//, '');
  if (!cleanRel) return { ok: false, code: 'invalid_args', error: 'path is required' };
  const abs = path.resolve(canon, cleanRel);
  const r = path.relative(canon, abs);
  if (r.startsWith('..') || path.isAbsolute(r)) {
    return { ok: false, code: 'out_of_scope', error: 'path outside workspace: ' + cleanRel };
  }
  const intel = getFileIntel(canon, cleanRel, abs);
  if (!intel) return { ok: false, code: 'not_found', error: 'cannot read or parse file: ' + cleanRel };
  return {
    ok: true,
    data: {
      path: cleanRel,
      language: intel.lang,
      lines: intel.lineCount,
      packageName: intel.packageName || undefined,
      imports: intel.imports.slice(0, 60),
      symbols: intel.symbols.slice(0, 200),
    },
  };
}

module.exports = {
  detectLanguage,
  extractFileIntel,
  getFileIntel,
  invalidateFiles,
  cachedWalk,
  buildWorkspaceGraph,
  rankFilesPageRank,
  fileOutline,
  resolveImportSpec,
  lookupSymbol,
  peekSymbol,
  getSymbolMap,
};
