'use strict';

/**
 * Shared path canonicalization, glob matching, .gitignore/.cursorignore
 * evaluation, and Cursor-style governance/protected path guards.
 */

const fs = require('fs');
const path = require('path');

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function canonicalRoot(root) {
  const abs = path.resolve(root || '.');
  try { return fs.realpathSync(abs); } catch { return abs; }
}

function isInside(root, target) {
  let a = path.resolve(root || '.');
  let b = path.resolve(target || '.');
  if (process.platform === 'win32') {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  const rel = path.relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function escapeRegexLiteral(str) {
  return String(str || '').replace(/[\\^$.|+?()[\]{}*]/g, '\\$&');
}

function hasTraversalSegment(relPath) {
  const s = toPosix(relPath);
  return s.includes('\0') || /(^|\/)\.\.(\/|$)/.test(s);
}

function findGitRoot(startDir) {
  let cur = canonicalRoot(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function expandBraces(pattern, maxVariants = 64) {
  const out = [];
  const queue = [String(pattern || '')];
  while (queue.length && out.length < maxVariants) {
    const cur = queue.shift();
    const m = /\{([^{}]+)\}/.exec(cur);
    if (!m) {
      out.push(cur);
      continue;
    }
    const parts = m[1].split(',');
    for (const part of parts) {
      if (out.length + queue.length >= maxVariants * 2) break;
      queue.push(cur.slice(0, m.index) + part + cur.slice(m.index + m[0].length));
    }
  }
  return out.length ? out : [pattern];
}

function globToRegexBody(glob) {
  let out = '';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === '\\' && i + 1 < glob.length) {
      out += escapeRegexLiteral(glob[i + 1]);
      i += 2;
      continue;
    }
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '[') {
      let end = -1;
      for (let j = i + 1; j < glob.length; j++) {
        if (glob[j] === '\\') { j += 1; continue; }
        if (glob[j] === ']') {
          if (j === i + 1) continue;
          end = j;
          break;
        }
      }
      if (end > i + 1) {
        let cls = glob.slice(i + 1, end);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        out += '[' + cls + ']';
        i = end + 1;
        continue;
      }
      out += '\\[';
      i += 1;
      continue;
    }
    if ('\\^$.|+(){}]'.includes(ch)) out += '\\' + ch;
    else out += ch;
    i += 1;
  }
  return out;
}

/**
 * Compile a single gitignore / Cursor glob pattern into matchers.
 */
function compileGlob(rawPattern, opts = {}) {
  let line = String(rawPattern || '');
  // Trim leading whitespace and unescaped trailing whitespace
  line = line.replace(/^\s+/, '').replace(/(?<!\\)\s+$/, '');
  if (!line) return null;
  if (line.startsWith('#')) return null;

  let negate = false;
  if (line.startsWith('\\#') || line.startsWith('\\!')) {
    line = line.slice(1);
  } else if (opts.allowNegation !== false && line.startsWith('!')) {
    negate = true;
    line = line.slice(1);
  }
  line = toPosix(line).replace(/^\.\//, '');
  if (!line) return null;

  const dirOnly = line.endsWith('/') && !line.endsWith('\\/');
  if (dirOnly) line = line.slice(0, -1);
  if (!line) return null;

  const anchored = line.startsWith('/') || line.includes('/');
  if (line.startsWith('/')) line = line.slice(1);
  if (!line) return null;

  const baseDir = toPosix(opts.baseDir || '').replace(/^\/+|\/+$/g, '');
  const regexes = [];
  for (const variant of expandBraces(line)) {
    const body = globToRegexBody(variant);
    const prefix = baseDir ? escapeRegexLiteral(baseDir) + '/' : '';
    if (anchored) {
      regexes.push(new RegExp('^' + prefix + body + '$'));
    } else {
      regexes.push(new RegExp('^' + prefix + '(?:.+/)?' + body + '$'));
    }
  }
  return {
    raw: rawPattern,
    negate,
    dirOnly,
    anchored,
    baseDir,
    ancestorPrefix: opts.ancestorPrefix || '',
    regexes,
  };
}

function matchGlob(pattern, relPath, isDir = false) {
  const compiled = typeof pattern === 'string'
    ? compileGlob(pattern, { allowNegation: false })
    : pattern;
  if (!compiled) return false;
  const rel = toPosix(relPath).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rel) return false;
  if (compiled.dirOnly) {
    if (isDir && compiled.regexes.some((re) => re.test(rel))) return true;
    const parts = rel.split('/');
    const max = isDir ? parts.length : parts.length - 1;
    for (let i = 1; i <= max; i++) {
      const dir = parts.slice(0, i).join('/');
      if (compiled.regexes.some((re) => re.test(dir))) return true;
    }
    return false;
  }
  return compiled.regexes.some((re) => re.test(rel));
}

function parseIgnoreFile(text, baseDir = '', source = 'cursorignore', opts = {}) {
  const rules = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    const compiled = compileGlob(line, {
      baseDir,
      allowNegation: true,
      ancestorPrefix: opts.ancestorPrefix || '',
    });
    if (compiled) {
      compiled.source = source;
      rules.push(compiled);
    }
  }
  return rules;
}

function testRulePath(rule, stepPath) {
  const p = rule.ancestorPrefix && rule.anchored
    ? rule.ancestorPrefix + '/' + stepPath
    : stepPath;
  return rule.regexes.some((re) => re.test(p));
}

function evaluateRules(rules, relPath, isDir = false) {
  const rel = toPosix(relPath).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rel) return false;

  const parts = rel.split('/');
  const prefixes = [];
  for (let i = 1; i < parts.length; i++) {
    prefixes.push({ path: parts.slice(0, i).join('/'), isDir: true });
  }
  prefixes.push({ path: rel, isDir: !!isDir });

  // Evaluate sequentially with parent-directory exclusion awareness
  let ignored = false;
  let excludedDirDepth = -1;
  for (const rule of rules) {
    if (rule.negate) {
      if (!ignored) continue;
      // If a strict parent directory was excluded, a non-matching parent negation cannot rescue children
      if (excludedDirDepth >= 0 && excludedDirDepth < prefixes.length - 1) {
        // Check if this negation explicitly re-includes the excluded parent directory itself
        const parentStep = prefixes[excludedDirDepth];
        if (testRulePath(rule, parentStep.path)) {
          excludedDirDepth = -1;
          ignored = false;
        }
        continue;
      }
      let unignored = false;
      if (rule.dirOnly) {
        for (const step of prefixes) {
          if (step.isDir && testRulePath(rule, step.path)) {
            unignored = true;
            break;
          }
        }
      } else {
        unignored = testRulePath(rule, rel);
      }
      if (unignored) {
        ignored = false;
        excludedDirDepth = -1;
      }
      continue;
    }

    for (let idx = 0; idx < prefixes.length; idx++) {
      const step = prefixes[idx];
      if (rule.dirOnly && !step.isDir) continue;
      if (testRulePath(rule, step.path)) {
        ignored = true;
        if (idx < prefixes.length - 1 && (excludedDirDepth < 0 || idx < excludedDirDepth)) {
          excludedDirDepth = idx;
        } else if (idx === prefixes.length - 1 && isDir && excludedDirDepth < 0) {
          excludedDirDepth = idx;
        }
        break;
      }
    }
  }
  return ignored;
}

function readSafe(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 256 * 1024) return '';
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Create a hierarchical .gitignore + .cursorignore matcher anchored at `root`.
 * `.cursorignore` is tracked separately as well because it blocks direct file reads
 * in addition to excluding search results.
 */
function createIgnoreMatcher(root, opts = {}) {
  const canonRoot = canonicalRoot(root);
  const gitRoot = findGitRoot(canonRoot) || canonRoot;
  const loadedDirs = new Set();
  const watchedFiles = [];
  const gitRules = [];
  const cursorRules = [];
  let combinedRulesCache = null;
  let negationSeen = false;

  function loadDir(dirAbs) {
    const key = path.resolve(dirAbs);
    if (loadedDirs.has(key)) return;
    loadedDirs.add(key);

    const relFromRoot = toPosix(path.relative(canonRoot, key));
    const isAncestor = relFromRoot.startsWith('..');
    const ancestorPrefix = isAncestor ? toPosix(path.relative(key, canonRoot)).replace(/^\/+|\/+$/g, '') : '';
    const baseDir = isAncestor || relFromRoot === '.' ? '' : relFromRoot;

    if (opts.includeGitignore !== false) {
      const giPath = path.join(key, '.gitignore');
      const gi = readSafe(giPath);
      if (gi) {
        watchedFiles.push(giPath);
        const parsed = parseIgnoreFile(gi, baseDir, 'gitignore', { ancestorPrefix });
        if (parsed.some((r) => r.negate)) negationSeen = true;
        gitRules.push(...parsed);
        combinedRulesCache = null;
      }
    }
    if (opts.includeCursorignore !== false) {
      const ciPath = path.join(key, '.cursorignore');
      const ci = readSafe(ciPath);
      if (ci) {
        watchedFiles.push(ciPath);
        const parsed = parseIgnoreFile(ci, baseDir, 'cursorignore', { ancestorPrefix });
        if (parsed.some((r) => r.negate)) negationSeen = true;
        cursorRules.push(...parsed);
        combinedRulesCache = null;
      }
    }
  }

  // Load chain from gitRoot down to canonRoot.
  const ancestors = [];
  let cur = canonRoot;
  while (true) {
    ancestors.push(cur);
    if (cur === gitRoot) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  ancestors.reverse();
  for (const a of ancestors) loadDir(a);

  function ensureAncestorsFor(relPath) {
    const rel = toPosix(relPath).replace(/^\.\//, '');
    const parts = rel.split('/');
    let dir = canonRoot;
    for (let i = 0; i < parts.length - 1; i++) {
      dir = path.join(dir, parts[i]);
      loadDir(dir);
    }
  }

  return {
    root: canonRoot,
    loadDir,
    watchedFiles: () => watchedFiles.slice(),
    hasNegations: () => negationSeen,
    hasCursorIgnore: () => cursorRules.length > 0,
    isCursorIgnored(relPath, isDir = false) {
      ensureAncestorsFor(relPath);
      if (!cursorRules.length) return false;
      return evaluateRules(cursorRules, relPath, isDir);
    },
    isGitIgnored(relPath, isDir = false) {
      ensureAncestorsFor(relPath);
      if (!gitRules.length) return false;
      return evaluateRules(gitRules, relPath, isDir);
    },
    ignores(relPath, isDir = false) {
      ensureAncestorsFor(relPath);
      if (!gitRules.length && !cursorRules.length) return false;
      if (!combinedRulesCache) combinedRulesCache = gitRules.concat(cursorRules);
      return evaluateRules(combinedRulesCache, relPath, isDir);
    },
  };
}

// Paths that must never be modified or deleted by the agent via patch/write tools.
const PROTECTED_PATH_RE = new RegExp(
  '(^|/)(?:' +
    '\\.git(?:/|$)|' +
    '\\.harness(?:/|$)|' +
    'node_modules(?:/|$)|' +
    '\\.cursorignore$|' +
    '\\.cursorindexingignore$|' +
    '\\.cursor/[^/]*\\.json$|' +
    '\\.cursor/.+\\.json$|' +
    '\\.claude/[^/]*\\.json$|' +
    '\\.claude/.+\\.json$|' +
    '\\.vscode(?:/|$)|' +
    '[^/]*\\.code-workspace$' +
  ')',
  'i'
);

// Strictly immutable harness internals & control configs even in --plan mode.
const STRICT_IMMUTABLE_RE = new RegExp(
  '(^|/)(?:' +
    '\\.git(?:/|$)|' +
    'node_modules(?:/|$)|' +
    '\\.cursorignore$|' +
    '\\.cursorindexingignore$|' +
    '\\.cursor/[^/]*\\.json$|' +
    '\\.cursor/.+\\.json$|' +
    '\\.claude/[^/]*\\.json$|' +
    '\\.claude/.+\\.json$|' +
    '\\.vscode(?:/|$)|' +
    '[^/]*\\.code-workspace$|' +
    '\\.harness/(?:session\\.json(?:\\.tmp)?|lock|.*\\.lock|journal(?:/|$)|index(?:/|$)|journal\\.jsonl)$' +
  ')',
  'i'
);

// Paths permitted for planning output when running in --plan mode.
const PLAN_WRITABLE_RE = /^(?:\.harness\/(?:PLAN|NOTES)\.md|\.harness\/plans\/.*\.md|\.cursor\/plans\/.*\.md|PLAN\.md)$/i;

// Sensitive governance/instruction paths whose modification triggers a review warning.
const GOVERNANCE_PATH_RE = /(^|\/)(\.cursor(\/|$)|\.harness(\/|$)|\.claude(\/|$)|AGENTS(\.local)?\.md$|CLAUDE(\.local)?\.md$|BUGBOT\.md$|CODEOWNERS$|\.github\/copilot-instructions\.md$)/i;

function isPlanWritablePath(relPath) {
  const rel = toPosix(relPath).replace(/^\.\//, '');
  if (!rel || hasTraversalSegment(rel)) return false;
  const norm = path.posix.normalize(rel);
  if (!norm || norm.startsWith('..') || STRICT_IMMUTABLE_RE.test(norm)) return false;
  return PLAN_WRITABLE_RE.test(norm);
}

function isProtectedPath(relPath, opts = {}) {
  const rel = toPosix(relPath).replace(/^\.\//, '');
  if (!rel) return false;
  if (hasTraversalSegment(rel)) return true;
  const norm = path.posix.normalize(rel);
  if (opts.planMode && isPlanWritablePath(norm)) return false;
  return PROTECTED_PATH_RE.test(norm);
}

function isGovernancePath(relPath) {
  const rel = toPosix(relPath).replace(/^\.\//, '');
  if (!rel || hasTraversalSegment(rel)) return false;
  return GOVERNANCE_PATH_RE.test(path.posix.normalize(rel));
}

const IGNORE_CACHE = new Map();

function ignoreSig(root, gitRoot, extraFiles = []) {
  const seen = new Set([
    path.join(root, '.gitignore'),
    path.join(root, '.cursorignore'),
  ]);
  if (gitRoot && gitRoot !== root) {
    seen.add(path.join(gitRoot, '.gitignore'));
    seen.add(path.join(gitRoot, '.cursorignore'));
  }
  for (const f of extraFiles) seen.add(f);
  const files = Array.from(seen).sort();
  const parts = [];
  for (const f of files) {
    try {
      const st = fs.statSync(f);
      parts.push(f + ':' + st.mtimeMs + ':' + st.size);
    } catch {
      parts.push(f + ':0');
    }
  }
  return parts.join('|');
}

function getIgnoreMatcher(root, opts = {}) {
  const canonRoot = canonicalRoot(root);
  const key = canonRoot + ':' + (opts.includeGitignore !== false ? '1' : '0')
    + ':' + (opts.includeCursorignore !== false ? '1' : '0');
  const now = Date.now();
  const cached = IGNORE_CACHE.get(key);
  const gitRoot = findGitRoot(canonRoot) || canonRoot;
  const watched = cached && cached.matcher.watchedFiles ? cached.matcher.watchedFiles() : [];
  const sig = ignoreSig(canonRoot, gitRoot, watched);
  if (cached && cached.sig === sig) {
    cached.at = now;
    return cached.matcher;
  }
  const matcher = createIgnoreMatcher(canonRoot, opts);
  const freshSig = ignoreSig(canonRoot, gitRoot, matcher.watchedFiles());
  if (IGNORE_CACHE.size > 64) IGNORE_CACHE.clear();
  IGNORE_CACHE.set(key, { matcher, sig: freshSig, at: now });
  return matcher;
}

function clearIgnoreCache(root) {
  if (!root) { IGNORE_CACHE.clear(); return; }
  const canonRoot = canonicalRoot(root);
  for (const k of IGNORE_CACHE.keys()) {
    if (k.startsWith(canonRoot + ':')) IGNORE_CACHE.delete(k);
  }
}

module.exports = {
  toPosix,
  canonicalRoot,
  isInside,
  findGitRoot,
  compileGlob,
  matchGlob,
  parseIgnoreFile,
  evaluateRules,
  createIgnoreMatcher,
  getIgnoreMatcher,
  clearIgnoreCache,
  isProtectedPath,
  isPlanWritablePath,
  isGovernancePath,
};
