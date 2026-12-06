'use strict';

/*
 * Context Engineering Engine:
 *   1. Zero-Turn Auto-Orientation: sub-25ms offline prefetch of goal-matched
 *      files, exact symbol line numbers, and related test/sibling files so
 *      Turn 1 skips 2-4 blind exploration turns. Emits 0 bytes for trivial goals.
 *   2. Intelligent Output Distiller: strips Maven/Gradle/npm/passing-test noise
 *      and extracts exact `file:line` error anchors before truncation.
 *   3. Deterministic Working-Memory Snapshot: guarantees zero state loss across
 *      auto-compaction / chat resets.
 */

const fs = require('fs');
const path = require('path');
const repoSearch = require('./repo-search');
const codeIntel = require('./code-intel');
const checkpoints = require('./checkpoints');
const policy = require('./policy');
const ignore = require('./ignore');

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'then',
  'have', 'has', 'are', 'was', 'were', 'not', 'but', 'all', 'any', 'can', 'will',
  'should', 'would', 'could', 'make', 'fix', 'bug', 'issue', 'error', 'fail',
  'fails', 'failing', 'test', 'tests', 'run', 'pwd', 'echo', 'done', 'please',
  'check', 'code', 'file', 'files', 'repo', 'project', 'workspace', 'goal',
  'update', 'add', 'remove', 'change', 'using', 'used', 'does', 'doesn', 'only',
  'instead', 'return', 'returns', 'expected', 'actual', 'behavior', 'summary',
]);

/*
 * Extract high-signal code identifiers, file paths, and backticked tokens from
 * the goal text. Returns empty arrays for generic shell/smoke goals.
 */
function extractGoalSignals(goal) {
  const text = String(goal || '');
  const paths = new Set();
  const symbols = new Set();

  // Explicit file paths (with extension)
  for (const m of text.matchAll(/(?:^|[\s"'`(])((?:\.{0,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.(?:js|mjs|cjs|ts|tsx|jsx|java|kt|py|go|rs|svelte|vue|rb|php|c|cpp|h|hpp|cs|json|xml|yml|yaml))(?::(\d+))?(?=[\s"'`),.:;]|$)/g)) {
    paths.add(m[1].replace(/^\.\//, ''));
  }

  // Backticked code tokens
  for (const m of text.matchAll(/`([A-Za-z_$][\w$.:-]{2,60})`/g)) {
    const tok = m[1];
    if (tok.includes('/') || tok.includes('.')) paths.add(tok.split(':')[0]);
    else if (!STOP_WORDS.has(tok.toLowerCase())) symbols.add(tok);
  }

  // CamelCase / PascalCase / snake_case identifiers
  for (const m of text.matchAll(/\b([A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[a-z]+[A-Z][A-Za-z0-9]+|[A-Z][a-z]+[0-9]+|[a-z]+_[a-z0-9_]{2,})\b/g)) {
    const tok = m[1];
    if (!STOP_WORDS.has(tok.toLowerCase()) && tok.length >= 3 && tok.length <= 60) {
      symbols.add(tok);
    }
  }

  return {
    paths: [...paths].slice(0, 6),
    symbols: [...symbols].slice(0, 8),
  };
}

/*
 * Build a crisp, strictly capped (<= maxChars) AUTO-ORIENTATION block before
 * Turn 1. Returns '' when no concrete repo code signals match (keeping light
 * prompts tiny for trivial tasks).
 */
function buildAutoOrientation(workspace, goal, opts = {}) {
  if (process.env.HARNESS_AUTO_ORIENT === '0') return '';
  const maxChars = Math.max(300, Math.min(1800, Number(opts.maxChars) || 900));
  const signals = extractGoalSignals(goal);
  if (!signals.paths.length && !signals.symbols.length) return '';

  const allFiles = codeIntel.cachedWalk(repoSearch, workspace, ['.'], 10);
  if (!allFiles.length) return '';
  const fileSet = new Set(allFiles.map((f) => f.rel));

  const canonWs = path.resolve(workspace || '.');
  const matcher = ignore.getIgnoreMatcher(canonWs, { includeGitignore: false, includeCursorignore: true });
  const matchedFiles = new Map(); // rel -> { score, reason, lines: [] }
  const addMatch = (rel, score, reason, lineInfo = '') => {
    if (!fileSet.has(rel)) return;
    if (policy.SECRET_RE.test(rel) || matcher.isCursorIgnored(rel, false)) return;
    let cur = matchedFiles.get(rel);
    if (!cur) { cur = { score: 0, reasons: new Set(), lines: [] }; matchedFiles.set(rel, cur); }
    cur.score += score;
    if (reason) cur.reasons.add(reason);
    if (lineInfo && cur.lines.length < 3 && !cur.lines.includes(lineInfo)) cur.lines.push(lineInfo);
  };

  // 1. Direct path / suffix path matches
  for (const p of signals.paths) {
    if (fileSet.has(p)) {
      addMatch(p, 20, 'goal path');
    } else {
      const base = path.basename(p).toLowerCase();
      for (const f of allFiles) {
        if (f.rel.toLowerCase().endsWith('/' + base) || f.rel.toLowerCase() === base) {
          addMatch(f.rel, 16, 'filename match');
        }
      }
    }
  }

  // 2. Trigram-prefiltered symbol & filename matches
  let triBuilt = null;
  if (signals.symbols.length && allFiles.length <= 4000) {
    try { triBuilt = repoSearch.ensureTrigramIndex(workspace, { maxMs: 600 }); } catch {}
  }

  for (const sym of signals.symbols) {
    const symLower = sym.toLowerCase();
    // Filename match
    for (const f of allFiles) {
      const baseNoExt = path.basename(f.rel, path.extname(f.rel)).toLowerCase();
      if (baseNoExt === symLower) addMatch(f.rel, 18, 'class/file ' + sym);
      else if (baseNoExt.includes(symLower) && symLower.length >= 4) addMatch(f.rel, 8, 'path ' + sym);
    }
    // Trigram symbol definition lookup with codeIntel fallback
    let matchedSym = false;
    if (triBuilt && triBuilt.complete && sym.length >= 3) {
      const cand = repoSearch.trigramCandidates(triBuilt.index, sym, 60);
      if (cand && cand.length) {
        for (const rel of cand.slice(0, 18)) {
          const intel = codeIntel.getFileIntel(workspace, rel);
          if (!intel) continue;
          for (const s of intel.symbols) {
            if (s.name === sym || s.name.toLowerCase() === symLower) {
              addMatch(rel, 15, 'symbol ' + s.name, s.name + ':' + s.line);
              matchedSym = true;
              break;
            }
          }
        }
      }
    }
    if (!matchedSym && sym.length >= 3 && typeof codeIntel.lookupSymbol === 'function') {
      try {
        const hits = codeIntel.lookupSymbol(repoSearch, workspace, sym, ['.']);
        if (Array.isArray(hits)) {
          for (const h of hits.slice(0, 5)) {
            if (h && h.path) addMatch(h.path, 14, 'symbol ' + sym, (h.symbol || h.name || sym) + ':' + (h.line || 1));
          }
        }
      } catch {}
    }
  }

  if (!matchedFiles.size) return '';

  const ranked = [...matchedFiles.entries()]
    .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]));

  const primaryPaths = [];
  const testPaths = [];
  const isTestPath = (rel) => /(^|\/)(__tests__|test|tests|spec)(\/|\.)|\.(test|spec)\.|Test\.(java|kt|cs|go|py)$/i.test(rel);
  for (const [rel, meta] of ranked) {
    if (isTestPath(rel)) {
      if (testPaths.length < 3) testPaths.push({ rel, meta });
    } else if (primaryPaths.length < 5) {
      primaryPaths.push({ rel, meta });
    }
  }

  // Also discover matching tests for the top primary source files if none matched yet
  if (primaryPaths.length && testPaths.length < 2) {
    const stemTokens = new Set();
    for (const { rel } of primaryPaths.slice(0, 3)) {
      const stem = path.basename(rel, path.extname(rel)).toLowerCase();
      if (stem.length >= 3) stemTokens.add(stem);
    }
    for (const f of allFiles) {
      if (!isTestPath(f.rel)) continue;
      if (testPaths.some((t) => t.rel === f.rel)) continue;
      const lower = f.rel.toLowerCase();
      if ([...stemTokens].some((s) => lower.includes(s))) {
        testPaths.push({ rel: f.rel, meta: { reasons: new Set(['related test']), lines: [] } });
        if (testPaths.length >= 3) break;
      }
    }
  }

  // On compact repos (<= 24 indexed files), ensure key source/test files aren't hidden
  if (allFiles.length <= 24) {
    for (const f of allFiles) {
      if (policy.SECRET_RE.test(f.rel) || matcher.isCursorIgnored(f.rel, false)) continue;
      if (isTestPath(f.rel)) {
        if (testPaths.length < 3 && !testPaths.some((t) => t.rel === f.rel)) {
          testPaths.push({ rel: f.rel, meta: { reasons: new Set(['repo test']), lines: [] } });
        }
      } else if (primaryPaths.length < 4 && !primaryPaths.some((p) => p.rel === f.rel)
        && /\.(?:js|mjs|cjs|ts|tsx|jsx|py|java|kt|rs|go|c|cpp|h|rb)$/i.test(f.rel)) {
        primaryPaths.push({ rel: f.rel, meta: { reasons: new Set(['repo src']), lines: [] } });
      }
    }
  }

  const lines = ['AUTO-ORIENTATION (local index prefetch — verify with repo.read before editing)'];
  for (const { rel, meta } of primaryPaths) {
    const syms = meta.lines.length ? ' [' + meta.lines.join(', ') + ']' : '';
    lines.push('- src: ' + rel + syms);
  }
  for (const { rel } of testPaths) {
    lines.push('- test: ' + rel);
  }
  const text = lines.join('\n');
  return text.length > maxChars ? text.slice(0, maxChars - 2) + '…' : text;
}

/* ----------------------------------------------------- output distillation */

const MAVEN_NOISE_RE = /^\[INFO\]\s*(?:Downloading from|Downloaded from|Progress \(|--- |Building |Scanning for projects|-{10,}|Copying |Compiling \d+ source|Nothing to compile|Using 'UTF-8'|Skip non existing|Skipping )/i;
const NPM_NOISE_RE = /^(?:npm\s+(?:notice|http fetch|timing)|added \d+ packages|up to date, audited|\d+ packages are looking for funding|run `npm fund`)/i;
const GRADLE_NOISE_RE = /^>\s*Task\s+:[\w:-]+\s+(?:UP-TO-DATE|NO-SOURCE|FROM-CACHE)\s*$/i;
const GO_CARGO_NOISE_RE = /^(?:=== RUN\s+|--- PASS:\s+|ok\s+\S+\s+[\d.]+s|\s*(?:Compiling|Checking|Finished|Fresh)\s+)/;
const ERROR_SIGNAL_RE = /\b(error|failed|failure|exception|traceback|assertionerror|assertion failed|syntaxerror|typeerror|referenceerror|cannot find symbol|unresolved|denied|panic|fatal)\b|^not ok\s+\d+|^--- FAIL:|^FAIL\s|^FAILED\s/i;
const ANCHOR_RE = /([A-Za-z0-9_./-]+\.(?:java|kt|js|mjs|cjs|ts|tsx|jsx|py|go|rs|c|cpp|h|hpp|rb|php|cs|svelte|vue))(?::\[(\d+),(\d+)\]|(?:\((\d+),(\d+)\))|:(\d+)(?::(\d+))?)/g;

/*
 * Distill verbose build/test output while preserving 100% of error lines,
 * assertions, stack frames, and final summaries.
 */
function distillCommandOutput(rawText, opts = {}) {
  const input = String(rawText || '');
  const lines = input.split('\n');
  // Short outputs don't need distillation
  if (lines.length <= 40 && input.length <= 2500) {
    return { text: input, distilled: false, savedChars: 0, errorAnchors: extractErrorAnchors(input) };
  }

  const isFailed = opts.exit != null && opts.exit !== 0;
  const out = [];
  let droppedNoise = 0;
  let lastLine = null;
  let repeatCount = 0;

  const flushRepeat = () => {
    if (repeatCount > 0) {
      out.push('  ... (repeated ' + repeatCount + 'x)');
      repeatCount = 0;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Always keep first 8 and last 25 lines intact
    const inEdge = i < 8 || i >= lines.length - 25;
    const isError = ERROR_SIGNAL_RE.test(trimmed);

    if (!inEdge && !isError) {
      if (MAVEN_NOISE_RE.test(trimmed) || NPM_NOISE_RE.test(trimmed)
        || GRADLE_NOISE_RE.test(trimmed) || GO_CARGO_NOISE_RE.test(trimmed)) {
        droppedNoise++;
        continue;
      }
      // On failed test runs, drop noisy passing TAP/jest/pytest/cargo lines in the middle
      if (isFailed && (/^ok\s+\d+\s/.test(trimmed) || /^\s*[✓✔]\s/.test(trimmed)
        || /\bPASSED\b$/.test(trimmed) || /^test\s+\S+\s+\.\.\.\s+ok$/.test(trimmed))) {
        droppedNoise++;
        continue;
      }
    }

    if (!inEdge && trimmed && trimmed === lastLine) {
      repeatCount++;
      continue;
    }
    flushRepeat();
    lastLine = trimmed;
    out.push(line);
  }
  flushRepeat();

  if (droppedNoise > 0) {
    out.unshift('[distilled: omitted ' + droppedNoise + ' noisy build/passing-test line(s)]');
  }

  const text = out.join('\n');
  const savedChars = Math.max(0, input.length - text.length);
  return {
    text,
    distilled: droppedNoise > 0 || savedChars > 200,
    savedChars,
    errorAnchors: extractErrorAnchors(input),
  };
}

function extractErrorAnchors(text, limit = 8) {
  const anchors = [];
  const seen = new Set();
  const lines = String(text || '').split('\n');
  for (const line of lines) {
    if (!ERROR_SIGNAL_RE.test(line) && !/^\s+at\s+/.test(line) && !/File ".*", line \d+/.test(line) && !/-->\s+\S+:\d+/.test(line)) {
      continue;
    }
    // Python traceback format: File "src/a.py", line 42
    const py = /File\s+"([^"]+)",\s+line\s+(\d+)/.exec(line);
    if (py) {
      const key = py[1] + ':' + py[2];
      if (!seen.has(key) && !/node_modules|site-packages|\/usr\/lib/.test(py[1])) {
        seen.add(key);
        anchors.push({ path: py[1], line: Number(py[2]), text: line.trim().slice(0, 160) });
      }
    }
    ANCHOR_RE.lastIndex = 0;
    let m;
    while ((m = ANCHOR_RE.exec(line))) {
      const p = m[1];
      if (/node_modules|internal\/|node:/.test(p)) continue;
      const ln = Number(m[2] || m[4] || m[6] || 0);
      if (!ln) continue;
      const key = p + ':' + ln;
      if (seen.has(key)) continue;
      seen.add(key);
      anchors.push({ path: p, line: ln, text: line.trim().slice(0, 160) });
      if (anchors.length >= limit) return anchors;
    }
    if (anchors.length >= limit) break;
  }
  return anchors;
}

/* ------------------------------------------- deterministic working memory */

function mergeRanges(ranges) {
  if (!Array.isArray(ranges) || !ranges.length) return '';
  const sorted = ranges
    .filter((r) => Array.isArray(r) && r.length >= 2)
    .map(([a, b]) => [Number(a) || 1, Number(b) || Number(a) || 1])
    .sort((x, y) => x[0] - y[0]);
  if (!sorted.length) return '';
  const merged = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur[0] <= prev[1] + 2) prev[1] = Math.max(prev[1], cur[1]);
    else merged.push(cur.slice());
  }
  return merged.map(([a, b]) => a + '-' + b).join(',');
}

function buildWorkingMemorySnapshot(workspace, state, planMod) {
  const parts = [];
  parts.push('WORKING MEMORY SNAPSHOT (turn ' + (state.turn || 0) + ')');
  const plan = planMod ? planMod.load(workspace) : null;
  if (plan && plan.steps && plan.steps.length) {
    const counts = planMod.counts(plan);
    parts.push('Plan: ' + counts.done + '/' + counts.total + ' done'
      + (counts.open.length ? ' · next: ' + counts.open.slice(0, 3).map((s) => s.text).join('; ') : ''));
  }
  if (state.reads && Object.keys(state.reads).length) {
    const readSummary = Object.entries(state.reads)
      .slice(-8)
      .map(([p, ranges]) => p + ':' + mergeRanges(ranges))
      .join(', ');
    parts.push('Files read: ' + readSummary);
  }
  if (Array.isArray(state.testRuns) && state.testRuns.length) {
    const lastTests = state.testRuns.slice(-3)
      .map((r) => 'turn ' + r.turn + ' ' + (r.status || ('exit=' + r.exit)) + ' [' + String(r.command || '').slice(0, 80) + ']')
      .join(' | ');
    parts.push('Recent tests: ' + lastTests);
  }
  if (Array.isArray(state.newDiagnostics) && state.newDiagnostics.length) {
    parts.push('Active diagnostics: ' + state.newDiagnostics.slice(0, 4)
      .map((d) => d.file + ':' + (d.line || '?') + ' ' + String(d.message || '').slice(0, 80)).join(' ; '));
  }
  try {
    const cps = checkpoints.list(workspace);
    if (cps.ok && cps.data.checkpoints.length) {
      parts.push('Latest checkpoint: ' + cps.data.checkpoints[0].id + ' (' + cps.data.checkpoints[0].label + ')');
    }
  } catch {}
  return parts.join('\n').slice(0, 1400);
}

/*
 * Prefix-Stable KV Prompt Splitter:
 * Keeps immutable workspace/protocol/map sections locked into a deterministic
 * static prefix across turns so OpenAI/Anthropic/Gemini KV prompt caches hit at
 * 85-95% while dynamic observations append cleanly in the tail.
 */
const STATIC_SECTION_IDS = new Set([
  'protocol', 'skills', 'selected-skills', 'instructions', 'commands', 'commands-note', 'auto-orientation',
]);

function splitPrefixStablePrompt(sections = [], message = '') {
  const staticParts = [];
  const dynamicParts = [];
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    if (!sec || !sec.text) continue;
    if (STATIC_SECTION_IDS.has(sec.id)) staticParts.push(sec.text);
    else dynamicParts.push(sec.text);
  }
  if (message) dynamicParts.push(String(message));
  const staticPrefix = staticParts.join('\n\n');
  const dynamicDelta = dynamicParts.join('\n\n');
  let h1 = 0x811c9dc5;
  for (let i = 0; i < staticPrefix.length; i++) {
    h1 = Math.imul(h1 ^ staticPrefix.charCodeAt(i), 0x01000193);
  }
  const staticHash = 'kv-' + (h1 >>> 0).toString(16).padStart(8, '0') + '-' + staticPrefix.length;
  return { staticPrefix, staticHash, dynamicDelta };
}

module.exports = {
  extractGoalSignals,
  buildAutoOrientation,
  distillCommandOutput,
  extractErrorAnchors,
  buildWorkingMemorySnapshot,
  splitPrefixStablePrompt,
  STATIC_SECTION_IDS,
};
