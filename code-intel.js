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
const policy = require('./policy');
const ignore = require('./ignore');

const CACHE_TTL_MS = 1200;
const MAX_WORKSPACES = 16;
const MAX_PARSE_BYTES = 512 * 1024;
const MAX_UNRESOLVED = 2000;

function getMaxCachedFiles() {
  const n = Number(process.env.HARNESS_MAX_CACHED_FILES);
  return Number.isFinite(n) && n >= 100 ? Math.floor(n) : 12000;
}

function getMaxGraphFiles() {
  const n = Number(process.env.HARNESS_MAX_GRAPH_FILES);
  return Number.isFinite(n) && n >= 100 ? Math.floor(n) : 10000;
}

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
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') return 'ts';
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

const NEW_TOP_DECL_RE = /^(?:export\s+|declare\s+|abstract\s+|async\s+|function\b|class\b|const\b|let\b|var\b|interface\b|type\b|enum\b|public\b|private\b|protected\b|pub\b|fn\b|struct\b|trait\b|func\b|def\b)/;

/*
 * Fast brace-block end-line finder for C-like languages (JS/TS/Java/Go/Rust/C++).
 * Tracks multiline block comments, nested template literals, JS regex literals,
 * Rust lifetimes vs char literals, multi-line signatures, and semicolon termination.
 */
function findBraceEnd(lines, startIdx, maxSpan = 4000, lang = '') {
  let depth = 0;
  let parenDepth = 0;
  let opened = false;
  let inBlockComment = false;
  let inTemplate = false;
  const tplStack = []; // brace depth inside active ${...} template expressions
  const isJsLike = lang === 'js' || lang === 'ts' || lang === 'sfc' || !lang;
  const limit = Math.min(lines.length - 1, startIdx + maxSpan);
  for (let i = startIdx; i <= limit; i++) {
    const raw = lines[i];
    if (!opened && i > startIdx && parenDepth === 0 && !inBlockComment && !inTemplate) {
      const tr = raw.trim();
      if (tr && NEW_TOP_DECL_RE.test(tr)) {
        return i; // Previous declaration had no `{` body; do not steal next declaration's block
      }
    }
    let inStr = '';
    let prevNonWs = '';
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j];
      const next = raw[j + 1];
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; j++; }
        continue;
      }
      if (inTemplate) {
        if (ch === '\\') { j++; continue; }
        if (ch === '$' && next === '{') {
          tplStack.push(0);
          inTemplate = false;
          j++;
          prevNonWs = '{';
          continue;
        }
        if (ch === '`') { inTemplate = false; prevNonWs = '`'; }
        continue;
      }
      if (inStr) {
        if (ch === '\\') { j++; continue; }
        if (ch === inStr) { inStr = ''; prevNonWs = ch; }
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { inBlockComment = true; j++; continue; }
      // Skip JS/TS regex literals like /\{/ or /"/ so they cannot break quote/brace tracking
      if (isJsLike && ch === '/' && (!prevNonWs || '(=,[!&|?:;+*-/%^~<>{'.includes(prevNonWs))) {
        let inCls = false;
        let closedAt = -1;
        for (let k = j + 1; k < raw.length; k++) {
          const rc = raw[k];
          if (rc === '\\') { k++; continue; }
          if (rc === '[') inCls = true;
          else if (rc === ']') inCls = false;
          else if (rc === '/' && !inCls) { closedAt = k; break; }
        }
        if (closedAt > j) { j = closedAt; prevNonWs = '/'; continue; }
      }
      if (ch === '`' && (isJsLike || lang === 'go')) { inTemplate = true; continue; }
      if (ch === "'" && lang === 'rust') {
        if (next === '\\') {
          const endQ = raw.indexOf("'", j + 2);
          if (endQ > j + 1 && endQ - j <= 14) { j = endQ; prevNonWs = "'"; continue; }
        } else if (next && next !== "'" && raw[j + 2] === "'") {
          j += 2;
          prevNonWs = "'";
          continue;
        }
        prevNonWs = "'";
        continue; // Rust lifetime ('a, 'static) — not a char literal
      }
      if (ch === '"' || ch === "'") { inStr = ch; continue; }
      if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (!opened && depth === 0 && parenDepth === 0 && tplStack.length === 0 && ch === ';') {
        return i + 1;
      } else if (ch === '{') {
        if (tplStack.length > 0) tplStack[tplStack.length - 1]++;
        else { depth++; opened = true; }
      } else if (ch === '}') {
        if (tplStack.length > 0) {
          if (tplStack[tplStack.length - 1] === 0) {
            tplStack.pop();
            inTemplate = true;
          } else {
            tplStack[tplStack.length - 1]--;
          }
        } else {
          depth--;
          if (opened && depth <= 0) return i + 1;
        }
      }
      if (ch !== ' ' && ch !== '\t') prevNonWs = ch;
    }
    if (!opened) {
      const maxHeaderLines = parenDepth > 0 ? 25 : 3;
      if (i - startIdx >= maxHeaderLines) return startIdx + 1;
    }
  }
  return opened ? Math.min(lines.length, startIdx + 1 + maxSpan) : startIdx + 1;
}

/*
 * Fast indentation-based end-line finder for Python.
 * Tracks multi-line parameter brackets `(...)` and triple-quoted strings `"""`/`'''`
 * so Black/Ruff multi-line signatures and unindented docstrings never truncate endLine.
 */
function findIndentEnd(lines, startIdx, maxSpan = 4000) {
  const baseIndent = (lines[startIdx] || '').match(/^(\s*)/)[1].length;
  const limit = Math.min(lines.length - 1, startIdx + maxSpan);
  let lastNonEmpty = startIdx;
  let bracketDepth = 0;
  let inTriple = '';
  let headerClosed = false;

  const scanPythonLine = (line) => {
    let inStr = '';
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (inTriple) {
        if (ch === '\\') { j++; continue; }
        if (line.startsWith(inTriple, j)) { inTriple = ''; j += 2; }
        continue;
      }
      if (inStr) {
        if (ch === '\\') { j++; continue; }
        if (ch === inStr) inStr = '';
        continue;
      }
      if (ch === '#') break;
      if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
        inTriple = line.slice(j, j + 3);
        j += 2;
        continue;
      }
      if (ch === '"' || ch === "'") { inStr = ch; continue; }
      if (ch === '(' || ch === '[' || ch === '{') bracketDepth++;
      else if (ch === ')' || ch === ']' || ch === '}') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === ':' && bracketDepth === 0) headerClosed = true;
    }
  };

  scanPythonLine(lines[startIdx] || '');

  for (let i = startIdx + 1; i <= limit; i++) {
    const line = lines[i];
    const wasInTriple = !!inTriple;
    const wasInHeader = !headerClosed || bracketDepth > 0;
    const trimmed = line.trim();
    if (!wasInTriple && (!trimmed || trimmed.startsWith('#'))) continue;
    if (!wasInTriple && !wasInHeader) {
      const indent = line.match(/^(\s*)/)[1].length;
      if (indent <= baseIndent) return lastNonEmpty + 1;
    }
    scanPythonLine(line);
    if (trimmed) lastNonEmpty = i;
  }
  return lastNonEmpty + 1;
}

/*
 * Strip inline/multiline block comments on a single line while preserving string literals.
 */
function stripBlockCommentsLine(line, state) {
  let out = '';
  let inStr = '';
  for (let j = 0; j < line.length; j++) {
    const ch = line[j];
    const next = line[j + 1];
    if (state.inBlockComment) {
      if (ch === '*' && next === '/') { state.inBlockComment = false; j++; }
      continue;
    }
    if (inStr) {
      out += ch;
      if (ch === '\\' && j + 1 < line.length) { out += line[++j]; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') { state.inBlockComment = true; j++; continue; }
    if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
    out += ch;
  }
  return out;
}

function advancePythonTripleState(line, inTriple) {
  let inStr = '';
  for (let j = 0; j < line.length; j++) {
    const ch = line[j];
    if (inTriple) {
      if (ch === '\\') { j++; continue; }
      if (line.startsWith(inTriple, j)) { inTriple = ''; j += 2; }
      continue;
    }
    if (inStr) {
      if (ch === '\\') { j++; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '#') break;
    if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
      inTriple = line.slice(j, j + 3);
      j += 2;
      continue;
    }
    if (ch === '"' || ch === "'") inStr = ch;
  }
  return inTriple;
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
  const rawText = String(text || '').replace(/\r\n/g, '\n');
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
      ...(opts.decorators && opts.decorators.length ? { decorators: opts.decorators.slice() } : {}),
    });
  };

  if (lang === 'js' || lang === 'ts' || lang === 'sfc') {
    const commentState = { inBlockComment: false };
    for (let i = 0; i < lines.length; i++) {
      const line = stripBlockCommentsLine(lines[i], commentState);
      const trimmed = line.trim();
      if (!trimmed) continue;

      // Imports & requires
      for (const m of line.matchAll(/(?:require\s*\(\s*|from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)) {
        imports.push(m[1]);
      }

      const exported = /^\s*export\b/.test(line);
      let m;
      // Barrel re-exports: `export { a, b as c } from './x'` and `export * as ns from './x'`
      m = /^\s*export\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]/.exec(line);
      if (m) {
        pushSym(m[1], 'reexport', i, { exported: true, endLine: i + 1 });
        continue;
      }
      m = /^\s*export\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/.exec(line);
      if (m) {
        for (const item of m[1].split(',')) {
          const clean = item.trim().replace(/^type\s+/, '');
          const aliasMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(clean);
          const symName = aliasMatch ? aliasMatch[2] : clean;
          if (/^[A-Za-z_$][\w$]*$/.test(symName)) {
            pushSym(symName, 'reexport', i, { exported: true, endLine: i + 1 });
          }
        }
        continue;
      }
      // namespace / module declarations
      m = /^\s*(?:export\s+)?(?:declare\s+)?namespace\s+([A-Za-z_$][\w$.]*)/.exec(line);
      if (m) {
        pushSym(m[1], 'namespace', i, { exported, endLine: findBraceEnd(lines, i, 4000, lang) });
        continue;
      }
      // function / class / interface / type / enum declarations
      m = /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (m) {
        const kind = m[1].startsWith('function') ? 'function' : m[1];
        pushSym(m[2], kind, i, { exported, endLine: findBraceEnd(lines, i, 4000, lang) });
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
            endLine: (isFn || isCls) ? findBraceEnd(lines, i, 4000, lang) : i + 1,
          });
        }
        continue;
      }
      // Class method declarations: `  async handleRequest(req, res) {`
      m = /^\s{1,8}(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{/.exec(line);
      if (m && !CONTROL_KEYWORDS.has(m[1])) {
        pushSym(m[1], 'method', i, { exported: false, endLine: findBraceEnd(lines, i, 4000, lang) });
        continue;
      }
      // CommonJS exports.foo = ...
      m = /^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/.exec(line);
      if (m) {
        pushSym(m[1], 'export', i, { exported: true, endLine: findBraceEnd(lines, i, 4000, lang) });
      }
    }
  } else if (lang === 'java' || lang === 'kotlin') {
    const commentState = { inBlockComment: false };
    for (let i = 0; i < lines.length; i++) {
      const rawLine = stripBlockCommentsLine(lines[i], commentState);
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      // Strip leading inline annotations like `@Override public void foo()` or `@Service class Bar`
      const line = trimmed.startsWith('@')
        ? rawLine.replace(/^\s*(?:@[A-Za-z_][\w$.]*(?:\([^)]*\))?\s+)+/, '')
        : rawLine;
      if (!line.trim() || line.trim().startsWith('@')) continue;

      let m = /^\s*package\s+([\w.]+)/.exec(line);
      if (m) { packageName = m[1]; continue; }
      m = /^\s*import\s+(?:static\s+)?([\w.*]+)/.exec(line);
      if (m) { imports.push(m[1]); continue; }

      const exported = /\bpublic\b/.test(line) || (lang === 'kotlin' && !/\bprivate\b/.test(line));
      m = /\b(class|interface|enum|record|object|data\s+class)\s+([A-Za-z_][\w$]*)/.exec(line);
      if (m) {
        pushSym(m[2], m[1].replace(/\s+/g, '_'), i, { exported, endLine: findBraceEnd(lines, i, 4000, lang) });
        continue;
      }
      if (lang === 'kotlin') {
        m = /\bfun\s+(?:<[^>]+>\s+)?(?:[A-Za-z_][\w$.]*\.)?([A-Za-z_][\w$]*)\s*\(/.exec(line);
        if (m) {
          pushSym(m[1], 'method', i, { exported, endLine: findBraceEnd(lines, i, 4000, lang) });
          continue;
        }
      } else if (line.length <= 500 && line.includes('{')) {
        // Java method: modifiers + returnType + name(args) (length/brace guarded against catastrophic backtracking)
        m = /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|native|default|strictfp)\s+)*(?:<[^>]+>\s+)?(?:[\w$.<>[\]?,\s]+?)\s+([a-zA-Z_][\w$]*)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{/.exec(line);
        if (m && !CONTROL_KEYWORDS.has(m[1])) {
          pushSym(m[1], 'method', i, { exported, endLine: findBraceEnd(lines, i, 4000, lang) });
        }
      }
    }
  } else if (lang === 'python') {
    let inTriple = '';
    let pendingDecorators = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (inTriple) {
        inTriple = advancePythonTripleState(line, inTriple);
        pendingDecorators = [];
        continue;
      }
      if (trimmed.startsWith('#')) continue;
      const triStart = /^(?:[rRuUbBfF]{0,2})("""|''')/.exec(trimmed);
      if (triStart) {
        inTriple = advancePythonTripleState(line, '');
        pendingDecorators = [];
        continue;
      }
      let m = /^\s*@([A-Za-z_][\w.]*)/.exec(line);
      if (m) {
        pendingDecorators.push(m[1]);
        continue;
      }
      m = /^\s*from\s+([\w.]+)\s+import\s+(.+)/.exec(line);
      if (m) {
        pendingDecorators = [];
        if (/^\.+$/.test(m[1])) {
          for (const part of m[2].replace(/[()]/g, '').split(',')) {
            const sym = part.trim().split(/\s+as\s+/)[0].trim();
            if (sym && sym !== '*') imports.push(m[1] + sym);
          }
        } else {
          imports.push(m[1]);
        }
        inTriple = advancePythonTripleState(line, inTriple);
        continue;
      }
      m = /^\s*import\s+([\w.,\s]+)/.exec(line);
      if (m) {
        pendingDecorators = [];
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
          decorators: pendingDecorators,
        });
        pendingDecorators = [];
      } else {
        pendingDecorators = [];
        // Module-level constants (`UPPER_CASE = ...`)
        m = /^([A-Z][A-Z0-9_]{1,})\s*(?::[^=]+)?=\s*(.+)/.exec(line);
        if (m) {
          pushSym(m[1], 'const', i, { exported: !m[1].startsWith('_'), endLine: i + 1 });
        }
      }
      inTriple = advancePythonTripleState(line, inTriple);
    }
  } else if (lang === 'go') {
    let inImportBlock = false;
    const commentState = { inBlockComment: false };
    for (let i = 0; i < lines.length; i++) {
      const line = stripBlockCommentsLine(lines[i], commentState);
      const trimmed = line.trim();
      if (!trimmed) continue;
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
          endLine: findBraceEnd(lines, i, 4000, 'go'),
        });
        continue;
      }
      m = /^type\s+([A-Za-z_][\w]*)\s+(struct|interface|[\w*[\]]+)/.exec(trimmed);
      if (m) {
        pushSym(m[1], m[2] === 'struct' || m[2] === 'interface' ? m[2] : 'type', i, {
          exported: /^[A-Z]/.test(m[1]),
          endLine: trimmed.includes('{') ? findBraceEnd(lines, i, 4000, 'go') : i + 1,
        });
      }
    }
  } else if (lang === 'rust') {
    const commentState = { inBlockComment: false };
    let nextMacroExport = false;
    for (let i = 0; i < lines.length; i++) {
      const line = stripBlockCommentsLine(lines[i], commentState);
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^#\[\s*macro_export\s*\]/.test(trimmed)) { nextMacroExport = true; continue; }
      let m = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/.exec(line);
      if (m) { nextMacroExport = false; imports.push(m[1].trim()); continue; }
      m = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][\w]*)\s*;/.exec(line);
      if (m) { nextMacroExport = false; imports.push('./' + m[1]); continue; }
      const exported = /^\s*pub\b/.test(line);
      m = /^\s*macro_rules!\s+([A-Za-z_][\w]*)/.exec(line);
      if (m) {
        pushSym(m[1], 'macro', i, { exported: nextMacroExport, endLine: findBraceEnd(lines, i, 4000, 'rust') });
        nextMacroExport = false;
        continue;
      }
      m = /^\s*(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:]*(?:<[^>]*>)?\s+for\s+)?([A-Za-z_][\w]*)/.exec(line);
      if (m) {
        pushSym(m[1], 'impl', i, { exported: false, endLine: findBraceEnd(lines, i, 4000, 'rust') });
        nextMacroExport = false;
        continue;
      }
      m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(fn|struct|enum|trait|type|mod)\s+([A-Za-z_][\w]*)/.exec(line);
      if (m) {
        pushSym(m[2], m[1] === 'fn' ? 'function' : m[1], i, {
          exported,
          endLine: findBraceEnd(lines, i, 4000, 'rust'),
        });
      }
      nextMacroExport = false;
    }
  } else if (lang === 'cpp' || lang === 'csharp' || lang === 'swift' || lang === 'ruby' || lang === 'php') {
    const commentState = { inBlockComment: false };
    for (let i = 0; i < lines.length; i++) {
      const line = stripBlockCommentsLine(lines[i], commentState);
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('#') && !trimmed.startsWith('#include')) continue;
      let m = /^\s*#include\s+["<]([^">]+)[">]/.exec(line);
      if (m) { imports.push(m[1]); continue; }
      m = /\b(class|struct|interface|enum|def|function)\s+([A-Za-z_][\w$]*)/.exec(line);
      if (m && !CONTROL_KEYWORDS.has(m[2])) {
        pushSym(m[2], m[1] === 'def' ? 'function' : m[1], i, {
          exported: !/\bprivate\b/.test(line),
          endLine: trimmed.includes('{') ? findBraceEnd(lines, i, 4000, lang) : i + 1,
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

function normalizeScope(scope) {
  return Array.isArray(scope) && scope.length ? scope : ['.'];
}

function cachedWalk(searchMod, root, scope, depth = 12) {
  const canon = canonicalRoot(root);
  const ws = getWorkspaceCache(canon);
  const normScope = normalizeScope(scope);
  const key = JSON.stringify(normScope) + ':' + depth;
  const now = Date.now();
  const hit = ws.walkCache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.files;
  const files = searchMod.walk(canon, normScope, depth);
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
  if (ws.files.size >= getMaxCachedFiles() && !ws.files.has(rel)) {
    const oldest = ws.files.keys().next().value;
    if (oldest !== undefined) ws.files.delete(oldest);
  }
  ws.files.set(rel, { mtimeMs: st.mtimeMs, size: st.size, intel });
  ws.symbolMap = null;
  ws.graphCache = null;
  if (ws.pageRankCache) ws.pageRankCache.clear();
  return intel;
}

function getSymbolMap(searchMod, root, scope = ['.']) {
  const canon = canonicalRoot(root);
  const ws = getWorkspaceCache(canon);
  const normScope = normalizeScope(scope);
  const scopeKey = JSON.stringify(normScope);
  const now = Date.now();
  const files = cachedWalk(searchMod, canon, normScope, 12);
  if (
    ws.symbolMap &&
    ws.symbolMapScope === scopeKey &&
    ws.symbolMapCount === files.length &&
    now - (ws.symbolMapAt || 0) < CACHE_TTL_MS
  ) {
    return { map: ws.symbolMap, files };
  }
  const map = new Map();
  const parseLimit = Math.min(files.length, getMaxGraphFiles());
  for (let i = 0; i < parseLimit; i++) {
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
  ws.symbolMapScope = scopeKey;
  ws.symbolMapCount = files.length;
  ws.symbolMapAt = now;
  return { map, files };
}

function lookupSymbol(searchMod, root, name, scope = ['.']) {
  const canon = canonicalRoot(root);
  const key = String(name || '').trim().toLowerCase();
  if (!key) return [];
  const { map } = getSymbolMap(searchMod, canon, normalizeScope(scope));
  return map.get(key) || [];
}

function peekSymbol(root, name) {
  const canon = canonicalRoot(root);
  const ws = WORKSPACE_CACHE.get(canon);
  if (!ws || !ws.symbolMap) return null;
  if (ws.symbolMapScope !== '["."]') return null;
  if (Date.now() - (ws.symbolMapAt || 0) >= CACHE_TTL_MS) return null;
  const key = String(name || '').trim().toLowerCase();
  return key ? (ws.symbolMap.get(key) || []) : null;
}

/*
 * Resolve an import specifier across JS/TS, Java, Python, Go, Rust, C++.
 */
function resolveImportSpec(root, fromRel, spec, lang, fileSet, javaIndex, goIndex) {
  if (!spec) return null;
  // Python relative imports: `.utils`, `..core.auth`, `.`
  if (lang === 'python' && spec.startsWith('.')) {
    const dots = (spec.match(/^\.+/) || [''])[0].length;
    const rest = spec.slice(dots).replace(/\./g, '/');
    let dir = path.dirname(path.join(root, fromRel));
    for (let up = 1; up < dots; up++) dir = path.dirname(dir);
    const base = rest ? path.join(dir, rest) : dir;
    for (const c of [base + '.py', path.join(base, '__init__.py')]) {
      const rel = toPosix(path.relative(root, c));
      if (fileSet.has(rel)) return rel;
    }
    return null;
  }
  // Relative JS/TS/Rust/C++ imports (including TS ESM .js/.mjs/.cjs -> .ts/.tsx/.mts/.cts)
  if (spec.startsWith('.')) {
    const base = path.resolve(path.dirname(path.join(root, fromRel)), spec);
    const candidates = [
      base, base + '.js', base + '.mjs', base + '.cjs', base + '.ts',
      base + '.tsx', base + '.mts', base + '.cts', base + '.jsx', base + '.py',
      base + '.go', base + '.rs', base + '.svelte', base + '.vue', base + '.h', base + '.hpp',
      path.join(base, 'index.js'), path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'), path.join(base, 'index.mts'), path.join(base, 'mod.rs'),
      path.join(base, '__init__.py'),
    ];
    if (/\.(?:js|jsx|mjs|cjs)$/i.test(base)) {
      const stem = base.replace(/\.(?:js|jsx|mjs|cjs)$/i, '');
      candidates.push(stem + '.ts', stem + '.tsx', stem + '.mts', stem + '.cts');
    }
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
  // Go package imports: module/internal/auth -> internal/auth/<file>.go
  if (lang === 'go' && goIndex) {
    const { modPrefix, pkgDirToFile } = goIndex;
    if (modPrefix && spec.startsWith(modPrefix + '/')) {
      const dirRel = spec.slice(modPrefix.length + 1);
      if (pkgDirToFile.has(dirRel)) return pkgDirToFile.get(dirRel);
    }
    const segs = spec.split('/');
    for (let i = 1; i < segs.length; i++) {
      const suffix = segs.slice(i).join('/');
      if (pkgDirToFile.has(suffix)) return pkgDirToFile.get(suffix);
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
  const normScope = normalizeScope(scope);
  const scopeKey = JSON.stringify(normScope) + ':' + depth;
  const now = Date.now();
  if (ws.graphCache && ws.graphCache.scopeKey === scopeKey && now - ws.graphCache.at < CACHE_TTL_MS) {
    return ws.graphCache.graph;
  }

  const allFiles = cachedWalk(searchMod, canon, normScope, depth);
  const maxGraph = getMaxGraphFiles();
  const files = allFiles.length > maxGraph ? allFiles.slice(0, maxGraph) : allFiles;
  const fileSet = new Set(files.map((f) => f.rel));
  const nodes = [];
  const edges = [];
  const unresolved = [];
  const fileIntel = new Map();
  const javaIndex = new Map();
  const goPkgDirToFile = new Map();
  let goModPrefix = '';
  try {
    const goModPath = path.join(canon, 'go.mod');
    if (fs.existsSync(goModPath)) {
      const m = /^\s*module\s+(\S+)/m.exec(fs.readFileSync(goModPath, 'utf8'));
      if (m) goModPrefix = m[1].trim();
    }
  } catch {}

  for (const file of files) {
    const intel = getFileIntel(canon, file.rel, file.abs);
    nodes.push({ path: file.rel, kind: path.extname(file.rel).slice(1) || 'file' });
    if (!intel) continue;
    fileIntel.set(file.rel, intel);
    if ((intel.lang === 'java' || intel.lang === 'kotlin') && intel.packageName) {
      const base = path.basename(file.rel, path.extname(file.rel));
      javaIndex.set(intel.packageName + '.' + base, file.rel);
    }
    if (intel.lang === 'go') {
      const dirRel = toPosix(path.dirname(file.rel));
      const cleanDir = dirRel === '.' ? '' : dirRel;
      if (cleanDir && (!goPkgDirToFile.has(cleanDir) || !file.rel.endsWith('_test.go'))) {
        if (!file.rel.endsWith('_test.go') || !goPkgDirToFile.has(cleanDir)) {
          goPkgDirToFile.set(cleanDir, file.rel);
        }
      }
    }
  }
  const goIndex = goPkgDirToFile.size ? { modPrefix: goModPrefix, pkgDirToFile: goPkgDirToFile } : null;

  for (const file of files) {
    const intel = fileIntel.get(file.rel);
    if (!intel) continue;
    const seenTarget = new Set();
    for (const spec of intel.imports) {
      const to = resolveImportSpec(canon, file.rel, spec, intel.lang, fileSet, javaIndex, goIndex);
      if (to && to !== file.rel) {
        if (!seenTarget.has(to)) {
          seenTarget.add(to);
          edges.push({ from: file.rel, to, kind: 'import' });
        }
      } else if (!to && unresolved.length < MAX_UNRESOLVED) {
        unresolved.push({ from: file.rel, spec });
      }
      if (edges.length >= 8000) break;
    }
    if (edges.length >= 8000) break;
  }

  const graph = { files, fileSet, nodes, edges, unresolved, fileIntel, root: canon, stamp: now };
  ws.graphCache = { at: now, scopeKey, graph, stamp: now };
  ws.pageRankCache.clear();
  // Populate warm O(1) symbolMap only for full-workspace graphs (depth >= 5) so peekSymbol never sees partial scope
  if (normScope.length === 1 && normScope[0] === '.' && depth >= 5) {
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
    ws.symbolMapScope = '["."]';
    ws.symbolMapCount = files.length;
    ws.symbolMapAt = now;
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
  let realAbs;
  try { realAbs = fs.realpathSync(abs); } catch {
    return { ok: false, code: 'not_found', error: 'cannot read or parse file: ' + cleanRel };
  }
  const realRel = path.relative(canon, realAbs);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    return { ok: false, code: 'out_of_scope', error: 'symlink escapes workspace: ' + cleanRel };
  }
  const normRel = toPosix(r);
  const normRealRel = toPosix(realRel);
  if (
    policy.SECRET_RE.test(normRel) || policy.SECRET_RE.test(path.basename(abs)) ||
    policy.SECRET_RE.test(normRealRel) || policy.SECRET_RE.test(path.basename(realAbs))
  ) {
    return { ok: false, code: 'secret_blocked', error: 'refusing to outline sensitive file: ' + cleanRel };
  }
  const ig = ignore.getIgnoreMatcher(canon, { includeGitignore: false, includeCursorignore: true });
  if (ig.isCursorIgnored(normRel) || ig.isCursorIgnored(normRealRel)) {
    return { ok: false, code: 'ignored_path', error: 'path is ignored by .cursorignore: ' + cleanRel };
  }
  const intel = getFileIntel(canon, normRel, realAbs);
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
