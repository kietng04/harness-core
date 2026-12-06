'use strict';

/*
 * One-hop JS/TS call-hierarchy candidates without adding a compiler dependency.
 * This is deliberately a candidate layer: import/alias aware calls get higher
 * confidence, plain name matches are references, computed calls are unresolved.
 * A future LSP/tsc backend can replace `backend` while keeping the result shape.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const search = require('./repo-search');
const codeIntel = require('./code-intel');

const JS_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']);
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.java', '.kt', '.kts', '.py', '.go', '.rs', '.svelte', '.vue', '.c', '.cpp', '.h', '.hpp']);
const KEYWORDS = new Set(['if', 'else', 'for', 'while', 'switch', 'catch', 'try', 'finally', 'throw',
  'return', 'function', 'typeof', 'new', 'await', 'yield', 'super', 'this', 'constructor',
  'import', 'require', 'class', 'def', 'func', 'fn', 'synchronized', 'assert', 'sizeof',
  'print', 'println', 'len', 'range', 'make', 'append', 'panic']);
const CALLEE_CALL_RE = /\b([A-Za-z_$][\w$]*)\s*\(/g;

function fileDigest(cache, key, text) {
  if (cache && cache.digests) {
    if (cache.digests.has(key)) return cache.digests.get(key);
    const d = sha256(text);
    cache.digests.set(key, d);
    return d;
  }
  return sha256(text);
}

function sha256(text) {
  return 'sha256:' + crypto.createHash('sha256').update(String(text)).digest('hex');
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function read(workspace, rel, cache) {
  if (cache.has(rel)) return cache.get(rel);
  let text = '';
  try { text = fs.readFileSync(path.join(workspace, rel), 'utf8'); } catch {}
  cache.set(rel, text);
  return text;
}

function resolveImport(workspace, fromRel, spec, fileSet) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(path.join(workspace, fromRel)), spec);
  const candidates = [base, base + '.js', base + '.mjs', base + '.cjs', base + '.jsx',
    base + '.ts', base + '.tsx', path.join(base, 'index.js'), path.join(base, 'index.ts'),
    path.join(base, 'index.tsx')];
  if (/\.(?:js|mjs|cjs)$/i.test(base)) {
    const stem = base.replace(/\.(?:js|mjs|cjs)$/i, '');
    candidates.push(stem + '.ts', stem + '.tsx');
  }
  for (const c of candidates) {
    const rel = toPosix(path.relative(workspace, c));
    if (fileSet.has(rel)) return rel;
  }
  return null;
}

function parseImports(workspace, rel, text, fileSet) {
  const imports = [];
  const esmRe = /import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  for (const m of text.matchAll(esmRe)) {
    const source = m[2];
    const resolved = resolveImport(workspace, rel, source, fileSet);
    if (!resolved) continue;
    const names = [];
    const clause = (m[1] || '').trim();
    const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (ns) names.push({ original: '*', alias: ns[1] });
    const named = clause.match(/\{([^}]*)\}/);
    if (named) {
      for (const part of named[1].split(',')) {
        const cleaned = part.trim().replace(/^type\s+/, '');
        const bits = cleaned.split(/\s+as\s+/);
        if (!bits[0]) continue;
        names.push({ original: bits[0].trim(), alias: (bits[1] || bits[0]).trim() });
      }
    }
    const defaultName = clause.replace(/\{[^}]*\}/, '').replace(/\*\s+as\s+[A-Za-z_$][\w$]*/, '').replace(/,/g, '').trim();
    if (defaultName && !defaultName.startsWith('*')) {
      names.push({ original: 'default', alias: defaultName });
    }
    imports.push({ source, resolved, names, raw: m[0] });
  }
  const cjsRe = /(?:const|let|var)\s+(?:([A-Za-z_$][\w$]*)|\{([^}]*)\})\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of text.matchAll(cjsRe)) {
    const source = m[3];
    const resolved = resolveImport(workspace, rel, source, fileSet);
    if (!resolved) continue;
    const names = [];
    if (m[1]) {
      names.push({ original: '*', alias: m[1] });
    } else if (m[2]) {
      for (const part of m[2].split(',')) {
        const bits = part.trim().split(/\s*:\s*/);
        if (!bits[0]) continue;
        names.push({ original: bits[0].trim(), alias: (bits[1] || bits[0]).trim() });
      }
    }
    imports.push({ source, resolved, names, raw: m[0] });
  }
  return imports;
}

function findDefinitions(workspace, files, symbol, cache) {
  const defs = [];
  const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const jsRe = new RegExp('^(?:\\s*export\\s+(?:default\\s+)?)?(?:\\s*(?:async\\s+)?(?:function\\*?|class|const|let|var|interface|type|enum)\\s+' + esc + '\\b)');
  const jsMethodRe = new RegExp('^\\s{1,8}(?:(?:public|private|protected|static|async|get|set|override)\\s+)*' + esc + '\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?::\\s*[^{]+)?\\{');
  const explicitDeclRe = new RegExp('^\\s*(?:(?:public|protected|private|static|final|abstract|synchronized|override|async|pub(?:\\([^)]+\\))?|export)\\s+)*(?:def\\s+|fn\\s+|fun\\s+|func\\s+(?:\\([^)]*\\)\\s+)?)?' + esc + '\\s*(?:<[^>]*>)?\\s*\\(');
  const typedMethodRe = new RegExp('^\\s*(?:(?:public|protected|private|static|final|abstract|synchronized|override)\\s+)+(?:<[^>]+>\\s+)?[\\w$.<>\\[\\]?*&]+\\s+' + esc + '\\s*\\(');
  const bareTypeMethodRe = new RegExp('^\\s*(?:void|int|long|double|float|boolean|bool|char|byte|short|String|auto|inline|virtual|const)\\s+(?:[\\w$:*&<>]+\\s+)*' + esc + '\\s*\\(');
  const typeRe = new RegExp('^\\s*(?:(?:public|protected|private|pub|export)\\s+)*(?:class|interface|enum|record|struct|trait|object|type)\\s+' + esc + '\\b');
  const pyGoRustKeywordRe = new RegExp('^\\s*(?:(?:async\\s+)?def\\s+|(?:pub(?:\\([^)]+\\))?\\s+)?(?:async\\s+)?fn\\s+|func\\s+(?:\\([^)]*\\)\\s+)?|(?:(?:private|internal|public|suspend|override)\\s+)*fun\\s+)' + esc + '\\b');

  // Trigram prefilter when scanning large file lists
  let candidates = files;
  if (files.length > 30 && symbol.length >= 3) {
    try {
      const built = search.ensureTrigramIndex(workspace, { maxMs: 1500 });
      if (built.complete) {
        const tri = search.trigramCandidates(built.index, symbol);
        if (tri !== null) {
          const triSet = new Set(tri);
          candidates = files.filter((rel) => triSet.has(rel));
        }
      }
    } catch {}
  }

  for (const rel of candidates) {
    const ext = path.extname(rel).toLowerCase();
    if (!CODE_EXT.has(ext)) continue;
    const isJs = JS_EXT.has(ext);
    const text = read(workspace, rel, cache);
    const lines = text.split('\n');
    let digest = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (isCommentLine(line) || /^\s*#/.test(line)) continue;
      let m = null;
      if (isJs) {
        m = jsRe.exec(line);
        if (!m && !/^\s*(?:if|for|while|switch|catch|return|else)\b/.test(line)) {
          m = jsMethodRe.exec(line);
        }
      } else {
        m = typeRe.exec(line) || pyGoRustKeywordRe.exec(line) || typedMethodRe.exec(line) || bareTypeMethodRe.exec(line);
        if (!m && (ext === '.java' || ext === '.kt' || ext === '.kts')) {
          const m2 = explicitDeclRe.exec(line);
          if (m2 && /\{\s*$/.test(line) && !/^\s*(?:if|for|while|switch|catch|return|throw|new)\b/.test(line)) {
            m = m2;
          }
        }
      }
      if (!m) continue;
      const col = line.indexOf(symbol, m.index) + 1;
      if (!digest) digest = fileDigest(cache, rel, text);
      defs.push({ path: rel, line: i + 1, column: Math.max(1, col), text: line.trim(), digest });
    }
  }
  return defs;
}

function isCommentLine(line) {
  return /^\s*(\/\/|\/\*|\*|#)/.test(line);
}

function stripCommentsAndStrings(line, opts = {}) {
  const keepStringsAsSpace = opts.stripStrings !== false;
  let out = '';
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && i + 1 < line.length) {
        i += 1;
        if (!keepStringsAsSpace) out += '\\' + line[i];
        continue;
      }
      if (ch === quote) {
        quote = '';
        out += keepStringsAsSpace ? ' ' : ch;
      } else if (!keepStringsAsSpace) {
        out += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      if (!keepStringsAsSpace) out += ch;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

function stripComments(line) {
  return stripCommentsAndStrings(line, { stripStrings: false });
}

function stripStrings(line) {
  return stripCommentsAndStrings(line, { stripStrings: true });
}

function functionBodyRange(lines, startLine, ext = '') {
  const start = Math.max(0, startLine - 1);
  if (ext === '.py') {
    const decl = lines[start] || '';
    const baseIndent = (/^(\s*)/.exec(decl) || ['', ''])[1].length;
    let last = start;
    const endLimit = Math.min(lines.length - 1, start + 200);
    for (let i = start + 1; i <= endLimit; i++) {
      const raw = lines[i] || '';
      if (!raw.trim() || /^\s*#/.test(raw)) continue;
      const indent = (/^(\s*)/.exec(raw) || ['', ''])[1].length;
      if (indent <= baseIndent) break;
      last = i;
    }
    return { from: start, to: last, scope: last > start ? 'indent-matched' : 'unknown-one-line' };
  }
  let opened = false;
  let depth = 0;
  let sawBrace = false;
  const endLimit = Math.min(lines.length - 1, start + 200);
  for (let i = start; i <= endLimit; i++) {
    const line = stripCommentsAndStrings(lines[i] || '', { stripStrings: true });
    for (const ch of line) {
      if (ch === '{') { depth++; opened = true; sawBrace = true; }
      else if (ch === '}') { depth--; sawBrace = true; }
    }
    if (sawBrace && opened && depth <= 0) return { from: start, to: i, scope: 'brace-matched' };
    if (!opened && i - start >= 4) break;
  }
  if (!sawBrace) {
    // Arrow expression or unknown one-line body: only claim the declaration line.
    return { from: start, to: start, scope: 'unknown-one-line' };
  }
  return { from: start, to: Math.min(endLimit, start + 80), scope: 'truncated' };
}

function callHierarchy(workspace, args = {}) {
  const symbolArg = String(args.symbol || args.query || '').trim();
  const targetPath = args.path ? String(args.path).replace(/^\.\//, '') : '';
  const targetLine = Number(args.line) || 0;
  const scope = args.scope || ['.'];
  const limit = Math.max(1, Math.min(20, Number(args.limit) || 12));
  const files = codeIntel.cachedWalk(search, workspace, scope, 12).map((f) => f.rel);
  const fileSet = new Set(files);
  const cache = new Map();
  cache.digests = new Map();
  let symbol = symbolArg;
  let exact = null;

  if (targetPath) {
    if (!fileSet.has(targetPath)) return { ok: false, code: 'not_found', error: 'target path not in scope: ' + targetPath };
    const text = read(workspace, targetPath, cache);
    const line = (text.split('\n')[targetLine - 1] || '');
    const col = Number(args.column) || 0;
    if (!symbol) {
      const decl = line.match(/\b(?:async\s+)?(?:function|class|const|let|var|interface|type|enum|def|fn|func|struct|trait|record)\s+([A-Za-z_$][\w$]*)/);
      if (decl) symbol = decl[1];
    }
    if (!symbol) {
      const re = /[A-Za-z_$][\w$]*/g;
      let best = '';
      for (const m of line.matchAll(re)) {
        if (!col || m.index + 1 >= col) { best = m[0]; break; }
      }
      symbol = best;
    }
    exact = { path: targetPath, line: targetLine || 1, column: col || line.indexOf(symbol) + 1, digest: sha256(text) };
  }
  if (!symbol) {
    return { ok: false, code: 'invalid_args', error: 'symbol or path:line:column is required' };
  }

  const definitions = findDefinitions(workspace, files, symbol, cache);
  if (!exact && !targetPath) {
    if (!definitions.length) {
      return {
        ok: true,
        data: {
          symbol, definitions: [], callers: [], callees: [], unresolved: [],
          coverage: { backend: 'regex-import-graph', semantic: false, reason: 'symbol definition not found' },
        },
      };
    }
    if (definitions.length > 1 && args.disambiguate !== false) {
      return {
        ok: true,
        data: {
          symbol,
          ambiguous: true,
          definitions: definitions.slice(0, 10),
          callers: [], callees: [],
          unresolved: definitions.map((d) => ({
            path: d.path, line: d.line, column: d.column,
            reason: 'ambiguous symbol: pass path, line, column to select one definition',
          })),
          coverage: { backend: 'regex-import-graph', semantic: false, filesScanned: files.length },
        },
      };
    }
    exact = definitions[0];
  }
  if (exact && !exact.digest) exact.digest = sha256(read(workspace, exact.path, cache));
  const selected = definitions.filter((d) => !exact || (d.path === exact.path && (!exact.line || d.line === exact.line)));

  const callers = [];
  const unresolved = [];
  const targetLang = exact ? codeIntel.detectLanguage(exact.path) : 'js';
  const escSym = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const directCallRe = new RegExp('\\b' + escSym + '\\s*\\(');
  const directRefRe = new RegExp('\\b' + escSym + '\\b');

  // For large repos, prefilter caller candidate files with trigram index when non-JS
  // (JS can import under an alias so we still include files importing the target path).
  let callerCandidates = files;
  if (files.length > 30 && symbol.length >= 3) {
    try {
      const built = search.ensureTrigramIndex(workspace, { maxMs: 1500 });
      if (built.complete) {
        const bySym = search.trigramCandidates(built.index, symbol);
        const baseName = exact ? path.basename(exact.path, path.extname(exact.path)) : '';
        const byFile = (baseName.length >= 3) ? search.trigramCandidates(built.index, baseName) : null;
        if (bySym !== null && (!exact || baseName.length < 3 || byFile !== null)) {
          const union = new Set(bySym);
          if (byFile) for (const r of byFile) union.add(r);
          if (exact) union.add(exact.path);
          callerCandidates = files.filter((rel) => union.has(rel));
        }
      }
    } catch {}
  }

  for (const rel of callerCandidates) {
    const ext = path.extname(rel).toLowerCase();
    if (!CODE_EXT.has(ext)) continue;
    const isJs = JS_EXT.has(ext);
    const text = read(workspace, rel, cache);
    let revDigest = '';
    const lines = text.split('\n');
    const imports = isJs ? parseImports(workspace, rel, text, fileSet) : [];
    const targetImport = imports.find((imp) => selected.some((d) => d.path === imp.resolved));
    const aliases = new Set();
    if (targetImport) {
      for (const n of targetImport.names) {
        if (n.original === symbol || n.original === '*' || n.original === 'default') aliases.add(n.alias);
      }
    }
    const aliasRes = [...aliases].filter(Boolean).map((a) => ({
      alias: a,
      re: new RegExp('\\b' + a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\('),
    }));
    const targetBase = exact ? path.basename(exact.path, path.extname(exact.path)) : '';
    const langImportHint = !isJs && targetBase && text.includes(targetBase);

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (isCommentLine(raw)) continue;
      const line = stripCommentsAndStrings(raw, { stripStrings: true });
      if (/\bimport\b|\brequire\s*\(|\bpackage\s+/.test(line)) continue;
      if (selected.some((d) => d.path === rel && d.line === i + 1)) continue;
      const matchedAliasObj = aliasRes.find((a) => a.re.test(line));
      const matchedAlias = matchedAliasObj ? matchedAliasObj.alias : '';
      const direct = directCallRe.test(line);
      if (!matchedAlias && !direct && !directRefRe.test(line)) {
        if (targetImport && /\]\s*\(/.test(line)) {
          unresolved.push({ path: rel, line: i + 1, column: 1, reason: 'computed call, cannot resolve statically' });
        }
        continue;
      }
      if (!revDigest) revDigest = fileDigest(cache, rel, text);
      if (matchedAlias || direct) {
        const name = matchedAlias || symbol;
        const col = Math.max(1, line.indexOf(name) + 1);
        const resolved = !!targetImport || !!langImportHint || (exact && rel === exact.path);
        callers.push({
          path: rel,
          line: i + 1,
          column: col,
          symbol,
          kind: resolved ? 'call' : 'reference',
          confidence: targetImport ? 0.75 : (exact && rel === exact.path ? 0.8 : (langImportHint ? 0.65 : 0.45)),
          evidence: matchedAlias ? 'import alias: ' + matchedAlias
            : (exact && rel === exact.path ? 'same-file call'
              : (langImportHint ? 'cross-file call with class/module import' : 'name match without resolved import')),
          revision: revDigest,
          callText: stripComments(raw).trim().slice(0, 300),
        });
      } else {
        callers.push({
          path: rel,
          line: i + 1,
          column: Math.max(1, line.indexOf(symbol) + 1),
          symbol,
          kind: 'reference',
          confidence: 0.3,
          evidence: 'name reference outside a resolved import',
          revision: revDigest,
          callText: stripComments(raw).trim().slice(0, 300),
        });
      }
      if (callers.length >= limit) break;
    }
    if (callers.length >= limit) break;
  }

  // One-hop callees from the selected definition body.
  const callees = [];
  const calleeSeen = new Set();
  const calleeCoverage = [];
  for (const def of selected.slice(0, 2)) {
    const text = read(workspace, def.path, cache);
    const revDigest = fileDigest(cache, def.path, text);
    const lines = text.split('\n');
    const range = functionBodyRange(lines, def.line, path.extname(def.path).toLowerCase());
    calleeCoverage.push({ path: def.path, line: def.line, from: range.from + 1, to: range.to + 1, scope: range.scope });
    for (let i = range.from; i <= range.to; i++) {
      const line = stripCommentsAndStrings(lines[i] || '', { stripStrings: true });
      CALLEE_CALL_RE.lastIndex = 0;
      for (const m of line.matchAll(CALLEE_CALL_RE)) {
        const name = m[1];
        if (name === symbol || KEYWORDS.has(name)) continue;
        if (i === def.line - 1 && name === symbol) continue;
        const cKey = def.path + ':' + name + ':' + (i + 1);
        if (calleeSeen.has(cKey)) continue;
        calleeSeen.add(cKey);
        callees.push({
          path: def.path,
          line: i + 1,
          column: m.index + 1,
          symbol: name,
          kind: 'callee',
          confidence: range.scope === 'brace-matched' || range.scope === 'indent-matched' ? 0.6 : 0.4,
          evidence: 'same-file call in ' + range.scope + ' body',
          revision: revDigest,
        });
      }
    }
  }

  return {
    ok: true,
    data: {
      symbol,
      target: exact ? { path: exact.path, line: exact.line, column: exact.column, digest: exact.digest } : null,
      definitions: selected.slice(0, 5),
      callers: callers.slice(0, limit),
      callees: callees.slice(0, limit),
      unresolved: unresolved.slice(0, limit),
      coverage: {
        backend: 'regex-import-graph',
        semantic: false,
        language: targetLang === 'js' || targetLang === 'ts' ? 'js/ts' : targetLang,
        filesScanned: callerCandidates.length,
        totalFiles: files.length,
        calleeScope: calleeCoverage,
        note: 'candidate call hierarchy; a local LSP/compiler backend can replace this layer',
      },
      revision: exact ? exact.digest : null,
      oneHop: true,
    },
  };
}

module.exports = { callHierarchy, parseImports, findDefinitions };
