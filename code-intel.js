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

const NEW_TOP_DECL_RE = /^(?:export\s+|declare\s+|abstract\s+|async\s+|function\b|class\b|const\b|let\b|var\b|interface\b|type\b|enum\b|public\b|private\b|protected\b|pub\b|fn\b|struct\b|trait\b|func\b|def\b|typedef\b)/;

/*
 * Fast brace-block end-line finder for C-like languages (JS/TS/Java/Go/Rust/C++).
 * Tracks multiline block comments, nested template literals, JS regex literals,
 * Rust lifetimes vs char literals, multi-line signatures, TS generic/param type
 * literals, and semicolon termination.
 */
function findBraceEnd(lines, startIdx, maxSpan = 4000, lang = '') {
  let depth = 0;
  let parenDepth = 0;
  let angleDepth = 0;
  let skipBraceDepth = 0;
  let opened = false;
  let inBlockComment = false;
  let inTemplate = false;
  const tplStack = []; // brace depth inside active ${...} template expressions
  const isJsLike = lang === 'js' || lang === 'ts' || lang === 'sfc' || !lang;
  const isTs = lang === 'ts';
  const limit = Math.min(lines.length - 1, startIdx + maxSpan);
  for (let i = startIdx; i <= limit; i++) {
    const raw = lines[i];
    if (!opened && i > startIdx && parenDepth === 0 && angleDepth === 0 && !inBlockComment && !inTemplate) {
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
      else if (isTs && !opened && parenDepth === 0 && ch === '<') angleDepth++;
      else if (isTs && !opened && parenDepth === 0 && angleDepth > 0 && ch === '>' && prevNonWs !== '=') angleDepth--;
      else if (!opened && depth === 0 && parenDepth === 0 && angleDepth === 0 && tplStack.length === 0 && ch === ';') {
        return i + 1;
      } else if (ch === '{') {
        if (tplStack.length > 0) tplStack[tplStack.length - 1]++;
        else if (!opened && (parenDepth > 0 || angleDepth > 0 || skipBraceDepth > 0)) skipBraceDepth++;
        else { depth++; opened = true; }
      } else if (ch === '}') {
        if (tplStack.length > 0) {
          if (tplStack[tplStack.length - 1] === 0) {
            tplStack.pop();
            inTemplate = true;
          } else {
            tplStack[tplStack.length - 1]--;
          }
        } else if (!opened && skipBraceDepth > 0) {
          skipBraceDepth--;
        } else {
          depth--;
          if (opened && depth <= 0) {
            if (isTs && i - startIdx <= 4) {
              const tail = raw.slice(j + 1).trim();
              if (/^(?:\||&|\{|=>|implements\b|extends\b)/.test(tail)) {
                opened = false;
                depth = 0;
                if (ch !== ' ' && ch !== '\t') prevNonWs = ch;
                continue;
              }
            }
            return i + 1;
          }
        }
      }
      if (ch !== ' ' && ch !== '\t') prevNonWs = ch;
    }
    if (!opened) {
      const maxHeaderLines = (parenDepth > 0 || angleDepth > 0) ? 25 : 3;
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

function splitBalancedAssign(rest) {
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let angle = 0;
  let inStr = '';
  for (let k = 0; k < rest.length; k++) {
    const ch = rest[k];
    if (inStr) {
      if (ch === '\\') { k++; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '{') brace++;
    else if (ch === '}' && brace > 0) brace--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === '<' && paren === 0 && brace === 0 && bracket === 0) angle++;
    else if (ch === '>' && rest[k - 1] !== '=' && angle > 0) angle--;
    else if (ch === '=' && paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
      const prev = rest[k - 1];
      const next = rest[k + 1];
      if (next !== '>' && next !== '=' && prev !== '!' && prev !== '<' && prev !== '>') {
        return rest.slice(k + 1).trim();
      }
    }
  }
  return null;
}

function isTsArrowOrFnRhs(rhs, lines, startIdx) {
  if (!rhs) return false;
  if (/^(?:async\s+)?function\b/.test(rhs)) return true;
  if (/^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(rhs)) return true;
  let s = rhs.replace(/^async\s+/, '');
  if (!s.startsWith('<') && !s.startsWith('(')) return false;
  // Combine up to 6 lines in case arrow parameters span multiple lines
  let buf = s;
  for (let extra = 1; extra <= 5 && startIdx + extra < lines.length; extra++) {
    if (buf.includes('=>')) break;
    buf += ' ' + lines[startIdx + extra].trim();
  }
  let idx = 0;
  let inStr = '';
  if (buf[idx] === '<') {
    let ang = 0;
    for (; idx < buf.length; idx++) {
      const ch = buf[idx];
      if (inStr) { if (ch === '\\') idx++; else if (ch === inStr) inStr = ''; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
      if (ch === '<') ang++;
      else if (ch === '>' && buf[idx - 1] !== '=') {
        ang--;
        if (ang === 0) { idx++; break; }
      }
    }
    if (ang !== 0) return false;
    while (idx < buf.length && /\s/.test(buf[idx])) idx++;
  }
  if (buf[idx] !== '(') return false;
  let par = 0;
  inStr = '';
  for (; idx < buf.length; idx++) {
    const ch = buf[idx];
    if (inStr) { if (ch === '\\') idx++; else if (ch === inStr) inStr = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '(') par++;
    else if (ch === ')') {
      par--;
      if (par === 0) { idx++; break; }
    }
  }
  if (par !== 0) return false;
  let brc = 0;
  let brk = 0;
  let ang = 0;
  inStr = '';
  for (; idx < buf.length; idx++) {
    const ch = buf[idx];
    if (inStr) { if (ch === '\\') idx++; else if (ch === inStr) inStr = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '=' && buf[idx + 1] === '>' && par === 0 && brc === 0 && brk === 0 && ang === 0) return true;
    if (ch === ';' && par === 0 && brc === 0 && brk === 0 && ang === 0) return false;
    if (ch === '(') par++;
    else if (ch === ')' && par > 0) par--;
    else if (ch === '{') brc++;
    else if (ch === '}' && brc > 0) brc--;
    else if (ch === '[') brk++;
    else if (ch === ']' && brk > 0) brk--;
    else if (ch === '<') ang++;
    else if (ch === '>' && buf[idx - 1] !== '=' && ang > 0) ang--;
  }
  return false;
}

function matchJsTsMethod(line, lines, startIdx) {
  const m = /^\s{1,12}((?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*)([A-Za-z_$][\w$]*)\s*([<(])/.exec(line);
  if (!m) return null;
  const modifiers = m[1];
  const name = m[2];
  if (CONTROL_KEYWORDS.has(name)) return null;
  const isAbstract = /\babstract\b/.test(modifiers);
  const startCharIdx = m[0].length - 1;
  let buf = line.slice(startCharIdx);
  for (let extra = 1; extra <= 7 && startIdx + extra < lines.length; extra++) {
    if (buf.includes('{') || (isAbstract && buf.includes(';'))) break;
    buf += '\n' + lines[startIdx + extra];
  }
  let idx = 0;
  let inStr = '';
  if (buf[idx] === '<') {
    let ang = 0;
    for (; idx < buf.length; idx++) {
      const ch = buf[idx];
      if (inStr) { if (ch === '\\') idx++; else if (ch === inStr) inStr = ''; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
      if (ch === '<') ang++;
      else if (ch === '>' && buf[idx - 1] !== '=') {
        ang--;
        if (ang === 0) { idx++; break; }
      }
    }
    if (ang !== 0) return null;
    while (idx < buf.length && /\s/.test(buf[idx])) idx++;
  }
  if (buf[idx] !== '(') return null;
  let par = 0;
  inStr = '';
  for (; idx < buf.length; idx++) {
    const ch = buf[idx];
    if (inStr) { if (ch === '\\') idx++; else if (ch === inStr) inStr = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '(') par++;
    else if (ch === ')') {
      par--;
      if (par === 0) { idx++; break; }
    }
  }
  if (par !== 0) return null;
  let brc = 0;
  let brk = 0;
  let ang = 0;
  inStr = '';
  for (; idx < buf.length; idx++) {
    const ch = buf[idx];
    if (inStr) { if (ch === '\\') idx++; else if (ch === inStr) inStr = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{' && par === 0 && brc === 0 && brk === 0 && ang === 0) {
      return { name, abstract: false };
    }
    if (ch === ';' && par === 0 && brc === 0 && brk === 0 && ang === 0) {
      return isAbstract ? { name, abstract: true } : null;
    }
    if (ch === '=' && buf[idx + 1] !== '>' && par === 0 && brc === 0 && brk === 0 && ang === 0) {
      return null;
    }
    if (ch === '(') par++;
    else if (ch === ')' && par > 0) par--;
    else if (ch === '{') brc++;
    else if (ch === '}' && brc > 0) brc--;
    else if (ch === '[') brk++;
    else if (ch === ']' && brk > 0) brk--;
    else if (ch === '<') ang++;
    else if (ch === '>' && buf[idx - 1] !== '=' && ang > 0) ang--;
  }
  return null;
}

function parseGoReceiver(recvRaw) {
  const inner = String(recvRaw || '').trim().replace(/\[[^\]]*\]/g, '');
  if (!inner) return '';
  const parts = inner.split(/\s+/).filter(Boolean);
  const typeTok = parts[parts.length - 1] || '';
  return typeTok.replace(/^\*+/, '').trim();
}

const CPP_SKIP_KW = new Set([
  ...CONTROL_KEYWORDS,
  'sizeof', 'alignof', 'decltype', 'typeof', 'static_assert', 'typedef',
  'using', 'friend', 'namespace', 'operator', 'struct', 'class', 'enum', 'union',
]);

function extractCppHeader(lines, startIdx, prevSigLine) {
  const cur = stripBlockCommentsLine(lines[startIdx], { inBlockComment: false }).trim();
  if (!cur || cur.startsWith('#') || cur.startsWith('//')) return null;
  if (/^(?:return|using|friend|typedef|delete|throw|else|case|goto)\b/.test(cur)) return null;
  let combined = cur;
  let usedPrev = false;
  // Support return type on preceding line: `static int\nhelper(int a) {`
  if (/^[A-Za-z_~][\w:]*\s*\(/.test(cur) && prevSigLine && !/[;{}),:]$/.test(prevSigLine)) {
    combined = prevSigLine + ' ' + cur;
    usedPrev = true;
  }
  const maxExtra = 5;
  for (let extra = 1; extra <= maxExtra && startIdx + extra < lines.length; extra++) {
    if (combined.includes('{') || combined.includes(';')) break;
    const nxt = stripBlockCommentsLine(lines[startIdx + extra], { inBlockComment: false }).trim();
    if (!nxt || nxt.startsWith('#')) break;
    combined += ' ' + nxt;
  }
  // Find parameter list `(` not preceded by `=` (except `operator=`)
  const openIdx = combined.indexOf('(');
  if (openIdx <= 0) return null;
  const prefix = combined.slice(0, openIdx).trimEnd();
  if (!prefix) return null;
  const eqIdx = prefix.indexOf('=');
  if (eqIdx >= 0 && !/\boperator\s*=$/.test(prefix.slice(0, eqIdx + 1))) return null;
  if (/(?:\.|->)\s*[A-Za-z_~][\w]*$/.test(prefix)) return null;

  const fnMatch = /(?:^|[\s*&>])([A-Za-z_~][\w:]*(?:::[A-Za-z_~][\w]*)?)$/.exec(prefix);
  if (!fnMatch) return null;
  const fnRaw = fnMatch[1];
  const bareName = fnRaw.includes('::') ? fnRaw.split('::').pop() : fnRaw;
  const cleanName = bareName.startsWith('~') ? bareName : bareName;
  if (!cleanName || CPP_SKIP_KW.has(cleanName.replace(/^~/, ''))) return null;

  const beforeName = prefix.slice(0, prefix.length - fnRaw.length).trim();
  const isCtorDtor = fnRaw.includes('::') || bareName.startsWith('~') || /^[A-Z][A-Za-z0-9_]*$/.test(bareName);
  if (!beforeName && !isCtorDtor && !usedPrev) return null;

  // Scan balanced `(...)`
  let par = 0;
  let inStr = '';
  let idx = openIdx;
  for (; idx < combined.length; idx++) {
    const ch = combined[idx];
    if (inStr) { if (ch === '\\') idx++; else if (ch === inStr) inStr = ''; continue; }
    if (ch === '"' || ch === "'") { inStr = ch; continue; }
    if (ch === '(') par++;
    else if (ch === ')') {
      par--;
      if (par === 0) { idx++; break; }
    }
  }
  if (par !== 0) return null;

  // Scan post-parameter qualifiers until `{` or `;`
  let tail = combined.slice(idx).trim();
  let terminator = '';
  let tailPar = 0;
  let tailAng = 0;
  inStr = '';
  for (let k = 0; k < tail.length; k++) {
    const ch = tail[k];
    if (inStr) { if (ch === '\\') k++; else if (ch === inStr) inStr = ''; continue; }
    if (ch === '"' || ch === "'") { inStr = ch; continue; }
    if (ch === '(') tailPar++;
    else if (ch === ')' && tailPar > 0) tailPar--;
    else if (ch === '<') tailAng++;
    else if (ch === '>' && tail[k - 1] !== '=' && tailAng > 0) tailAng--;
    else if (tailPar === 0 && tailAng === 0) {
      if (ch === '{') { terminator = '{'; break; }
      if (ch === ';') { terminator = ';'; break; }
    }
  }
  if (!terminator) return null;
  if (terminator === '{' && !beforeName && bareName === cleanName && !fnRaw.includes('::') && !/:\s*[A-Za-z_]/.test(tail)) {
    // Reject bare `MACRO_CALL(x) { ... }` without return type unless it's a class constructor with `: init(...)`
    if (!/^[A-Z][a-z0-9]/.test(bareName)) return null;
  }
  return {
    name: cleanName,
    isMethod: fnRaw.includes('::'),
    hasBody: terminator === '{',
    hasReturnType: !!beforeName,
    header: prefix,
  };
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
      ...(opts.receiver ? { receiver: opts.receiver } : {}),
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
      m = /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(.*)$/.exec(line);
      if (m) {
        const rhs = splitBalancedAssign(m[2]);
        if (rhs != null) {
          if (/^require\s*\(/.test(rhs)) continue;
          const isFn = isTsArrowOrFnRhs(rhs, lines, i);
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
      }
      // Class arrow-property methods: `  public readonly handle = async (req: Req): Promise<void> => {`
      m = /^\s{1,12}(?:(?:public|private|protected|static|readonly|override|abstract|declare)\s+)*([A-Za-z_$][\w$]*)\s*(.*)$/.exec(line);
      if (m && !CONTROL_KEYWORDS.has(m[1]) && !/^(?:const|let|var|return|throw|yield|await|export|import)\b/.test(trimmed)) {
        const memberRhs = splitBalancedAssign(m[2]);
        if (memberRhs != null && isTsArrowOrFnRhs(memberRhs, lines, i)) {
          pushSym(m[1], 'method', i, { exported: false, endLine: findBraceEnd(lines, i, 4000, lang) });
          continue;
        }
      }
      // Class method declarations: `  async handleRequest<T>(req: Request): Promise<T> {`
      const methodHit = matchJsTsMethod(line, lines, i);
      if (methodHit) {
        pushSym(methodHit.name, 'method', i, {
          exported: false,
          endLine: methodHit.abstract ? i + 1 : findBraceEnd(lines, i, 4000, lang),
        });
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
    let inTypeBlock = false;
    let curInterface = null;
    const commentState = { inBlockComment: false };
    for (let i = 0; i < lines.length; i++) {
      const line = stripBlockCommentsLine(lines[i], commentState);
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (curInterface && i + 1 >= curInterface.endLine) curInterface = null;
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
      if (/^type\s*\(/.test(trimmed)) { inTypeBlock = true; continue; }
      if (inTypeBlock && !curInterface && trimmed === ')') { inTypeBlock = false; continue; }
      if (curInterface) {
        const im = /^([A-Za-z_][\w]*)\s*(?:\[[^\]]*\])?\s*\(/.exec(trimmed);
        if (im && !CONTROL_KEYWORDS.has(im[1])) {
          pushSym(im[1], 'method', i, {
            receiver: curInterface.name,
            exported: /^[A-Z]/.test(im[1]),
            endLine: i + 1,
          });
        }
        continue;
      }
      m = /^func\s*(?:\(([^)]*)\)\s*)?([A-Za-z_][\w]*)\s*(?:\[[^\]]*\])?\s*\(/.exec(trimmed);
      if (m) {
        const receiver = m[1] ? parseGoReceiver(m[1]) : '';
        const isMethod = !!m[1];
        pushSym(m[2], isMethod ? 'method' : 'function', i, {
          exported: /^[A-Z]/.test(m[2]),
          endLine: findBraceEnd(lines, i, 4000, 'go'),
          ...(receiver ? { receiver } : {}),
        });
        continue;
      }
      const typePat = inTypeBlock
        ? /^([A-Za-z_][\w]*)(?:\s*\[[^\]]*\])?\s+(struct|interface|[\w*[\]]+)/
        : /^type\s+([A-Za-z_][\w]*)(?:\s*\[[^\]]*\])?\s+(struct|interface|[\w*[\]]+)/;
      m = typePat.exec(trimmed);
      if (m) {
        const kind = m[2] === 'struct' || m[2] === 'interface' ? m[2] : 'type';
        const endLine = trimmed.includes('{') ? findBraceEnd(lines, i, 4000, 'go') : i + 1;
        pushSym(m[1], kind, i, {
          exported: /^[A-Z]/.test(m[1]),
          endLine,
        });
        if (kind === 'interface' && endLine > i + 1) {
          curInterface = { name: m[1], endLine };
        }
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
  } else if (lang === 'cpp') {
    const commentState = { inBlockComment: false };
    const isHeader = /\.(h|hh|hpp|hxx)$/i.test(rel);
    const classEnds = [];
    let skipUntil = -1;
    let prevSigLine = '';
    for (let i = 0; i < lines.length; i++) {
      const line = stripBlockCommentsLine(lines[i], commentState);
      const trimmed = line.trim();
      while (classEnds.length && i + 1 > classEnds[classEnds.length - 1]) classEnds.pop();
      if (!trimmed) { prevSigLine = ''; continue; }
      if (i < skipUntil) continue;
      if (trimmed.startsWith('#')) {
        const inc = /^\s*#include\s+["<]([^">]+)[">]/.exec(line);
        if (inc) imports.push(inc[1]);
        prevSigLine = '';
        continue;
      }
      const insideClass = classEnds.length > 0;
      // 1. typedef struct / enum / union (block or forward alias)
      let m = /^\s*typedef\s+(struct|enum|union)\b(.*)$/.exec(line);
      if (m) {
        const kind = m[1];
        const rest = m[2];
        const nextTrim = i + 1 < lines.length ? lines[i + 1].trim() : '';
        const hasBrace = rest.includes('{') || (!rest.includes(';') && nextTrim.startsWith('{'));
        if (hasBrace) {
          const endLine = findBraceEnd(lines, i, 4000, 'cpp');
          const tagMatch = /^\s*([A-Za-z_]\w*)/.exec(rest);
          const tag = tagMatch ? tagMatch[1] : '';
          let closeSlice = stripBlockCommentsLine(lines[endLine - 1] || '', { inBlockComment: false });
          if (endLine < lines.length && !closeSlice.includes(';')) {
            closeSlice += ' ' + stripBlockCommentsLine(lines[endLine] || '', { inBlockComment: false });
          }
          const aliasMatch = /\}\s*(?:\*\s*)?([A-Za-z_]\w*)\s*(?:,\s*\*?[A-Za-z_]\w*\s*)*;/.exec(closeSlice);
          const alias = aliasMatch ? aliasMatch[1] : '';
          if (alias) pushSym(alias, kind, i, { exported: true, endLine });
          if (tag && tag !== alias) pushSym(tag, kind, i, { exported: true, endLine });
          prevSigLine = '';
          continue;
        }
        const fwd = /^\s*([A-Za-z_]\w*)\s+\*?\s*([A-Za-z_]\w*)\s*;/.exec(rest);
        if (fwd) {
          pushSym(fwd[2], kind, i, { exported: true, endLine: i + 1 });
          prevSigLine = '';
          continue;
        }
      }
      // 2. class / struct / enum / union / namespace declarations (not function return types)
      m = /^\s*(?:template\s*<[^>]*>\s*)?(class|struct|enum(?:\s+class)?|union|namespace)\s+([A-Za-z_]\w*)\b(.*)$/.exec(line);
      if (m && !CONTROL_KEYWORDS.has(m[2])) {
        const kind = m[1].startsWith('enum') ? 'enum' : m[1];
        const tail = m[3];
        const nextTrim = i + 1 < lines.length ? lines[i + 1].trim() : '';
        const beforeSemiOrBrace = tail.split(/[{;]/)[0];
        const isDecl = !beforeSemiOrBrace.includes('(') && (
          tail.includes('{') ||
          (!tail.includes(';') && nextTrim.startsWith('{'))
        );
        if (isDecl) {
          const endLine = findBraceEnd(lines, i, 4000, 'cpp');
          pushSym(m[2], kind, i, {
            exported: !/\bprivate\b/.test(line),
            endLine,
          });
          if ((kind === 'class' || kind === 'struct') && endLine > i + 1) {
            classEnds.push(endLine);
          }
          prevSigLine = '';
          continue;
        }
      }
      // 3. C/C++ function & method definitions (and .h/.hpp top-level prototypes)
      const fn = extractCppHeader(lines, i, prevSigLine);
      if (fn && (fn.hasBody || (isHeader && fn.hasReturnType))) {
        const endLine = fn.hasBody ? findBraceEnd(lines, i, 4000, 'cpp') : i + 1;
        const kind = (fn.isMethod || insideClass) ? 'method' : 'function';
        const exported = !/\bstatic\b/.test(fn.header) && !/\bprivate\b/.test(fn.header);
        pushSym(fn.name, kind, i, { exported, endLine });
        if (fn.hasBody && endLine > i + 1) skipUntil = endLine;
        prevSigLine = '';
        continue;
      }
      prevSigLine = trimmed;
    }
  } else if (lang === 'csharp' || lang === 'swift' || lang === 'ruby' || lang === 'php') {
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
    if (process.platform === 'darwin') {
      const lower = rel.toLowerCase();
      for (const k of entry.files.keys()) {
        if (k.toLowerCase() === lower) entry.files.delete(k);
      }
    }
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

function addSymbolToMap(map, file, lang, s) {
  const item = {
    path: file.rel,
    abs: file.abs,
    lang,
    symbol: s.name,
    kind: s.kind,
    line: s.line,
    endLine: s.endLine || s.line,
    exported: s.exported,
    signature: s.signature,
    ...(s.receiver ? { receiver: s.receiver } : {}),
  };
  const key = s.name.toLowerCase();
  let list = map.get(key);
  if (!list) { list = []; map.set(key, list); }
  list.push(item);
  if (s.receiver) {
    const recvKey = (s.receiver + '.' + s.name).toLowerCase();
    let rList = map.get(recvKey);
    if (!rList) { rList = []; map.set(recvKey, rList); }
    rList.push(item);
  }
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
      addSymbolToMap(map, file, intel.lang, intel.symbols[j]);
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
        addSymbolToMap(map, file, intel.lang, intel.symbols[j]);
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
