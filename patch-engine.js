'use strict';

/*
 * Surgical Self-Healing Patch Engine.
 *
 * Outperforms strict string replacement and raw `git apply` by combining:
 *   1. 6-tier deterministic-to-fuzzy find/replace cascade (exact -> EOL ->
 *      line-trimmed -> indentation-flexible with auto-reindent ->
 *      whitespace-normalized -> anchor-bounded block match), always enforcing
 *      strict uniqueness so it never guesses ambiguously.
 *   2. Hashline-anchored line range verification (`startHash`/`endHash`).
 *   3. Self-healing unified diff applier (recounts broken LLM hunk headers and
 *      relocates drifted hunks via fuzzy context matching).
 *   4. Actionable near-miss diagnostics on failure (top-2 closest line windows
 *      with exact line numbers & similarity score so the model fixes edits in
 *      one turn without wasting a re-read turn).
 *   5. Instant post-patch syntax verification for JSON/JS/MJS/CJS (<15ms).
 */

const crypto = require('crypto');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { spawnSync } = require('child_process');
const codeIntel = require('./code-intel');
const ignore = require('./ignore');
const policy = require('./policy');

function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/(?<!\r)\n/g) || []).length;
  return crlf > lf ? '\r\n' : '\n';
}

function normalizeEol(text) {
  return String(text || '').replace(/\r\n/g, '\n');
}

function restoreEol(text, eol) {
  return eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text;
}

function leadingIndent(line) {
  const m = /^[ \t]*/.exec(line || '');
  return m ? m[0] : '';
}

function indentWidth(ind) {
  let w = 0;
  for (let i = 0; i < ind.length; i++) w += ind[i] === '\t' ? 4 : 1;
  return w;
}

function stripIndentCols(line, cols) {
  let w = 0;
  let i = 0;
  while (i < line.length && w < cols && (line[i] === ' ' || line[i] === '\t')) {
    w += line[i] === '\t' ? 4 : 1;
    i++;
  }
  return line.slice(i);
}

function commonIndent(lines) {
  let min = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    const ind = leadingIndent(line);
    if (min === null || indentWidth(ind) < indentWidth(min)) min = ind;
  }
  return min || '';
}

function stripIndent(lines, indent) {
  if (!indent) return lines.slice();
  const cols = indentWidth(indent);
  return lines.map((l) => {
    if (l.startsWith(indent)) return l.slice(indent.length);
    const cur = leadingIndent(l);
    if (indentWidth(cur) >= cols) return stripIndentCols(l, cols);
    return l.trimStart();
  });
}

function reindentBlock(replaceLines, findIndent, targetIndent) {
  if (findIndent === targetIndent) return replaceLines.slice();
  const findCols = indentWidth(findIndent);
  return replaceLines.map((line) => {
    if (!line.trim()) return '';
    if (!findIndent) return targetIndent + line;
    if (line.startsWith(findIndent)) {
      return targetIndent + line.slice(findIndent.length);
    }
    const cur = leadingIndent(line);
    if (indentWidth(cur) >= findCols) {
      return targetIndent + stripIndentCols(line, findCols);
    }
    return targetIndent + line.trimStart();
  });
}

function lineTokenSimilarity(a, b) {
  const ta = new Set(String(a || '').toLowerCase().match(/[a-z0-9_$]+/g) || []);
  const tb = new Set(String(b || '').toLowerCase().match(/[a-z0-9_$]+/g) || []);
  if (!ta.size && !tb.size) return a.trim() === b.trim() ? 1 : 0;
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return (2 * inter) / (ta.size + tb.size);
}

function blockSimilarity(linesA, linesB) {
  const len = Math.max(linesA.length, linesB.length);
  if (!len) return 1;
  const minLen = Math.min(linesA.length, linesB.length);
  let sum = 0;
  for (let i = 0; i < minLen; i++) {
    const a = linesA[i].trim();
    const b = linesB[i].trim();
    if (a === b) sum += 1;
    else sum += lineTokenSimilarity(a, b);
  }
  return sum / len;
}

/*
 * Find top-N closest line windows in `fileText` for actionable failure hints.
 */
function findClosestMatches(fileText, findText, maxHints = 2) {
  const fileLines = normalizeEol(fileText).split('\n');
  const needleLines = normalizeEol(findText).split('\n');
  const winSize = Math.max(1, Math.min(needleLines.length, 25));
  if (!fileLines.length || !needleLines.length) return [];

  const firstNeedle = needleLines.find((l) => l.trim()) || needleLines[0];
  const scored = [];
  for (let i = 0; i <= fileLines.length - winSize; i++) {
    // Fast pre-check on first line similarity when file is large
    if (fileLines.length > 200) {
      const quick = lineTokenSimilarity(fileLines[i], firstNeedle);
      if (quick < 0.25 && !fileLines[i].includes(firstNeedle.trim().slice(0, 12))) continue;
    }
    const window = fileLines.slice(i, i + winSize);
    const sim = blockSimilarity(window, needleLines.slice(0, winSize));
    if (sim >= 0.35) {
      scored.push({
        from: i + 1,
        to: i + winSize,
        similarity: Number(sim.toFixed(2)),
        snippet: fileLines.slice(Math.max(0, i - 1), Math.min(fileLines.length, i + winSize + 1))
          .map((l, idx) => (Math.max(0, i - 1) + idx + 1) + '|' + l)
          .join('\n')
          .slice(0, 900),
      });
    }
  }
  scored.sort((a, b) => b.similarity - a.similarity);
  const out = [];
  for (const cand of scored) {
    if (out.some((prev) => Math.abs(prev.from - cand.from) < Math.max(3, winSize))) continue;
    out.push(cand);
    if (out.length >= maxHints) break;
  }
  return out;
}

/*
 * 6-tier surgical find/replace cascade.
 * Returns { ok, content, strategy, matchLine?, replacedCount?, error?, hints? }.
 */
function applyFindReplace(content, findRaw, replaceRaw, opts = {}) {
  const find = String(findRaw);
  const replace = String(replaceRaw == null ? '' : replaceRaw);
  const all = opts.all === true;
  const strict = opts.strict === true;

  if (!find) return { ok: false, code: 'invalid_args', error: 'find text cannot be empty' };

  // Tier 1: Exact literal match (fast path, 100% deterministic)
  const exactCount = content.split(find).length - 1;
  if (exactCount === 1) {
    const idx = content.indexOf(find);
    const matchLine = content.slice(0, idx).split('\n').length;
    return {
      ok: true,
      content: content.replace(find, () => replace),
      strategy: 'exact',
      matchLine,
      replacedCount: 1,
    };
  }
  if (exactCount > 1) {
    if (all) {
      return {
        ok: true,
        content: content.split(find).join(replace),
        strategy: 'exact',
        replacedCount: exactCount,
      };
    }
    return {
      ok: false,
      code: 'tool_error',
      error: 'find text is ambiguous (' + exactCount + ' matches); provide more surrounding context or set all:true',
    };
  }

  if (strict) {
    return {
      ok: false,
      code: 'tool_error',
      error: 'find text not found',
      hints: findClosestMatches(content, find),
    };
  }

  // Tier 2: EOL-normalized match (CRLF <-> LF), preserving target file's EOL
  const eol = detectEol(content);
  const normContent = normalizeEol(content);
  const normFind = normalizeEol(find);
  const normReplace = normalizeEol(replace);
  if (normContent !== content || normFind !== find) {
    const eolCount = normContent.split(normFind).length - 1;
    if (eolCount === 1) {
      const idx = normContent.indexOf(normFind);
      const matchLine = normContent.slice(0, idx).split('\n').length;
      const updated = normContent.replace(normFind, () => normReplace);
      return {
        ok: true,
        content: restoreEol(updated, eol),
        strategy: 'eol',
        matchLine,
        replacedCount: 1,
      };
    }
    if (eolCount > 1) {
      if (all) {
        return {
          ok: true,
          content: restoreEol(normContent.split(normFind).join(normReplace), eol),
          strategy: 'eol',
          replacedCount: eolCount,
        };
      }
      return { ok: false, code: 'tool_error', error: 'find text is ambiguous after EOL normalization (' + eolCount + ' matches)' };
    }
  }

  const fileLines = normContent.split('\n');
  const findEndsNl = normFind.endsWith('\n') && normFind.length > 1;
  const findLines = (findEndsNl ? normFind.slice(0, -1) : normFind).split('\n');
  let replaceLines;
  if (findEndsNl && normReplace === '') {
    replaceLines = [];
  } else if (findEndsNl && normReplace.endsWith('\n')) {
    replaceLines = normReplace.slice(0, -1).split('\n');
  } else {
    replaceLines = normReplace.split('\n');
  }
  const mLen = findLines.length;

  // Helper to scan sliding line windows with a comparator
  const findWindows = (compareLine) => {
    const matches = [];
    for (let i = 0; i <= fileLines.length - mLen; i++) {
      let ok = true;
      for (let j = 0; j < mLen; j++) {
        if (!compareLine(fileLines[i + j], findLines[j], i, j)) { ok = false; break; }
      }
      if (ok) matches.push(i);
    }
    return matches;
  };

  const applyLineHits = (hits, makeReplacement) => {
    const out = fileLines.slice();
    let lastStart = Infinity;
    let applied = 0;
    for (let k = hits.length - 1; k >= 0; k--) {
      const h = hits[k];
      const at = typeof h === 'number' ? h : h.at;
      const span = typeof h === 'number' ? mLen : (h.span || mLen);
      if (at + span > lastStart) continue;
      const rep = makeReplacement(h, at, span);
      out.splice(at, span, ...rep);
      lastStart = at;
      applied++;
    }
    return { text: out.join('\n'), applied };
  };

  // Tier 3: Trailing-whitespace trimmed line match
  {
    const trimEnd = (s) => s.replace(/[ \t]+$/, '');
    const hits = findWindows((fl, nl) => trimEnd(fl) === trimEnd(nl));
    if (hits.length === 1) {
      const at = hits[0];
      const next = [...fileLines.slice(0, at), ...replaceLines, ...fileLines.slice(at + mLen)].join('\n');
      return { ok: true, content: restoreEol(next, eol), strategy: 'trimmed', matchLine: at + 1, replacedCount: 1 };
    }
    if (hits.length > 1) {
      if (all) {
        const res = applyLineHits(hits, () => replaceLines);
        return { ok: true, content: restoreEol(res.text, eol), strategy: 'trimmed', matchLine: hits[0] + 1, replacedCount: res.applied };
      }
      return { ok: false, code: 'tool_error', error: 'find text is ambiguous (' + hits.length + ' trimmed matches)' };
    }
  }

  // Tier 4: Indentation-flexible block match + auto-reindent replacement
  {
    const findIndent = commonIndent(findLines);
    const dedentedFind = stripIndent(findLines, findIndent).map((l) => l.trimEnd());
    const hits = [];
    for (let i = 0; i <= fileLines.length - mLen; i++) {
      const slice = fileLines.slice(i, i + mLen);
      const targetIndent = commonIndent(slice);
      const dedentedSlice = stripIndent(slice, targetIndent).map((l) => l.trimEnd());
      let ok = true;
      for (let j = 0; j < mLen; j++) {
        if (dedentedSlice[j] !== dedentedFind[j]) { ok = false; break; }
      }
      if (ok) hits.push({ at: i, targetIndent });
    }
    if (hits.length === 1) {
      const { at, targetIndent } = hits[0];
      const reindented = reindentBlock(replaceLines, findIndent, targetIndent);
      const next = [...fileLines.slice(0, at), ...reindented, ...fileLines.slice(at + mLen)].join('\n');
      return { ok: true, content: restoreEol(next, eol), strategy: 'indent', matchLine: at + 1, replacedCount: 1 };
    }
    if (hits.length > 1) {
      if (all) {
        const res = applyLineHits(hits, (h) => reindentBlock(replaceLines, findIndent, h.targetIndent));
        return { ok: true, content: restoreEol(res.text, eol), strategy: 'indent', matchLine: hits[0].at + 1, replacedCount: res.applied };
      }
      return { ok: false, code: 'tool_error', error: 'find text is ambiguous (' + hits.length + ' indent-flexible matches)' };
    }
  }

  // Tier 5: Collapsed whitespace line match (safe only when unique and non-trivial)
  if (normFind.trim().length >= 8) {
    const collapse = (s) => s.trim().replace(/\s+/g, ' ');
    const hits = findWindows((fl, nl) => collapse(fl) === collapse(nl));
    if (hits.length === 1) {
      const at = hits[0];
      const findIndent = commonIndent(findLines);
      const targetIndent = commonIndent(fileLines.slice(at, at + mLen));
      const reindented = reindentBlock(replaceLines, findIndent, targetIndent);
      const next = [...fileLines.slice(0, at), ...reindented, ...fileLines.slice(at + mLen)].join('\n');
      return { ok: true, content: restoreEol(next, eol), strategy: 'whitespace', matchLine: at + 1, replacedCount: 1 };
    }
    if (hits.length > 1) {
      if (all) {
        const findIndent = commonIndent(findLines);
        const res = applyLineHits(hits, (_h, at, span) => {
          const targetIndent = commonIndent(fileLines.slice(at, at + span));
          return reindentBlock(replaceLines, findIndent, targetIndent);
        });
        return { ok: true, content: restoreEol(res.text, eol), strategy: 'whitespace', matchLine: hits[0] + 1, replacedCount: res.applied };
      }
      return { ok: false, code: 'tool_error', error: 'find text is ambiguous (' + hits.length + ' whitespace-normalized matches)' };
    }
  }

  // Tier 6: Anchor-bounded fuzzy block match (multi-line blocks >= 4 lines)
  if (mLen >= 4) {
    const firstNonEmpty = findLines.find((l) => l.trim());
    const lastNonEmpty = [...findLines].reverse().find((l) => l.trim());
    if (firstNonEmpty && lastNonEmpty && firstNonEmpty.trim() !== lastNonEmpty.trim()) {
      const aTrim = firstNonEmpty.trim();
      const bTrim = lastNonEmpty.trim();
      const minSpan = Math.max(3, Math.floor(mLen * 0.7));
      const maxSpan = Math.ceil(mLen * 1.35);
      const candidates = [];
      for (let i = 0; i < fileLines.length; i++) {
        if (fileLines[i].trim() !== aTrim) continue;
        for (let span = minSpan; span <= maxSpan && i + span <= fileLines.length; span++) {
          if (fileLines[i + span - 1].trim() !== bTrim) continue;
          const sim = blockSimilarity(fileLines.slice(i, i + span), findLines);
          if (sim >= 0.85) candidates.push({ at: i, span, sim });
        }
      }
      if (candidates.length === 1) {
        const { at, span } = candidates[0];
        const findIndent = commonIndent(findLines);
        const targetIndent = commonIndent(fileLines.slice(at, at + span));
        const reindented = reindentBlock(replaceLines, findIndent, targetIndent);
        const next = [...fileLines.slice(0, at), ...reindented, ...fileLines.slice(at + span)].join('\n');
        return { ok: true, content: restoreEol(next, eol), strategy: 'anchor', matchLine: at + 1, replacedCount: 1 };
      }
      if (candidates.length > 1) {
        return { ok: false, code: 'tool_error', error: 'find text is ambiguous (' + candidates.length + ' anchor matches)' };
      }
    }
  }

  return {
    ok: false,
    code: 'tool_error',
    error: 'find text not found',
    hints: findClosestMatches(content, find),
  };
}

/*
 * Parse a unified diff into per-file hunk structures for self-healing fallback
 * when `git apply --check` rejects an LLM-generated diff due to bad hunk line
 * numbers or minor whitespace/indentation drift.
 */
function parseUnifiedDiff(diffText) {
  const lines = normalizeEol(diffText).split('\n');
  const files = [];
  let curFile = null;
  let curHunk = null;

  const nextNonEmptyLine = (idx) => {
    for (let k = idx + 1; k < lines.length; k++) {
      if (lines[k] !== '') return lines[k];
    }
    return '';
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      curFile = null;
      curHunk = null;
      continue;
    }
    const hunkStillNeedsLines = curHunk && (curHunk.oldLeft > 0 || curHunk.newLeft > 0);
    if (line.startsWith('--- ')) {
      const next = lines[i + 1] || '';
      const looksLikeRealHeader = !hunkStillNeedsLines || /^--- (?:a\/|"a\/|\/dev\/null)/.test(line);
      if (next.startsWith('+++ ') && looksLikeRealHeader) {
        const oldPath = line.slice(4).split('\t')[0].trim().replace(/^"|"$/g, '').replace(/^a\//, '');
        const newPath = next.slice(4).split('\t')[0].trim().replace(/^"|"$/g, '').replace(/^b\//, '');
        curFile = {
          oldPath,
          newPath,
          path: newPath === '/dev/null' ? oldPath : newPath,
          created: oldPath === '/dev/null',
          deleted: newPath === '/dev/null',
          hunks: [],
        };
        files.push(curFile);
        curHunk = null;
        i++;
        continue;
      }
    }
    if (line.startsWith('@@') && curFile) {
      const m = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
      curHunk = {
        oldStart: m ? Number(m[1]) : 1,
        oldLeft: m ? (m[2] !== undefined ? Number(m[2]) : 1) : 1,
        newStart: m ? Number(m[3]) : 1,
        newLeft: m ? (m[4] !== undefined ? Number(m[4]) : 1) : 1,
        lines: [],
      };
      curFile.hunks.push(curHunk);
      continue;
    }
    if (curHunk) {
      if (line.startsWith(' ')) {
        curHunk.lines.push(line);
        curHunk.oldLeft--;
        curHunk.newLeft--;
      } else if (line.startsWith('-')) {
        curHunk.lines.push(line);
        curHunk.oldLeft--;
      } else if (line.startsWith('+')) {
        curHunk.lines.push(line);
        curHunk.newLeft--;
      } else if (line === '\\ No newline at end of file') {
        curHunk.noNewline = true;
      } else if (line === '' && i < lines.length - 1) {
        // Only treat a bare empty line as a space-prefixed context line when the hunk
        // still expects context lines and we aren't on a separator before the next header/hunk.
        const upcoming = nextNonEmptyLine(i);
        const beforeBoundary = !upcoming || upcoming.startsWith('diff --git ') || upcoming.startsWith('--- ') || upcoming.startsWith('@@');
        if (!beforeBoundary && curHunk.oldLeft > 0 && curHunk.newLeft > 0) {
          curHunk.lines.push(' ');
          curHunk.oldLeft--;
          curHunk.newLeft--;
        }
      }
    }
  }
  return files;
}

/*
 * Apply parsed hunks to a single file's content using exact -> trimmed ->
 * indent-flexible matching near the hunk's declared line (or unique file-wide).
 */
function applyHunksToContent(originalText, fileSpec) {
  if (fileSpec.created) {
    const added = [];
    let noNl = false;
    for (const h of fileSpec.hunks) {
      if (h.noNewline) noNl = true;
      for (const l of h.lines) {
        if (l.startsWith('+')) added.push(l.slice(1));
      }
    }
    return { ok: true, content: added.join('\n') + (added.length && !noNl ? '\n' : ''), strategy: 'fuzzy-create' };
  }
  if (fileSpec.deleted) {
    return { ok: true, content: null, strategy: 'fuzzy-delete' };
  }
  const eol = detectEol(originalText);
  const hadTrailingNl = originalText.endsWith('\n');
  let lines = originalText === '' ? [] : normalizeEol(originalText).split('\n');
  if (hadTrailingNl && lines.length && lines[lines.length - 1] === '') lines.pop();

  let offset = 0;
  let usedStrategy = 'recount';

  for (const hunk of fileSpec.hunks) {
    const expected = [];
    const replacement = [];
    for (const l of hunk.lines) {
      const tag = l[0];
      const body = l.slice(1);
      if (tag === ' ') { expected.push(body); replacement.push(body); }
      else if (tag === '-') expected.push(body);
      else if (tag === '+') replacement.push(body);
    }
    if (!expected.length) {
      const insertAt = Math.max(0, Math.min(lines.length, hunk.oldStart - 1 + offset));
      lines.splice(insertAt, 0, ...replacement);
      offset += replacement.length;
      continue;
    }

    const hintIdx = Math.max(0, Math.min(lines.length - expected.length, hunk.oldStart - 1 + offset));
    const searchOrder = [];
    for (let d = 0; d <= Math.max(hintIdx, lines.length - expected.length - hintIdx); d++) {
      if (hintIdx + d <= lines.length - expected.length) searchOrder.push(hintIdx + d);
      if (d > 0 && hintIdx - d >= 0) searchOrder.push(hintIdx - d);
    }

    const findMatch = (cmp, isExact) => {
      const near = [];
      const far = [];
      for (const idx of searchOrder) {
        let ok = true;
        for (let j = 0; j < expected.length; j++) {
          if (!cmp(lines[idx + j], expected[j])) { ok = false; break; }
        }
        if (ok) {
          if (Math.abs(idx - hintIdx) <= 120) near.push(idx);
          else far.push(idx);
        }
      }
      if (near.length) {
        const ambiguous = near.length > 1 && (!isExact || near[0] !== hintIdx);
        return { idx: near[0], ambiguous };
      }
      if (far.length === 1) return { idx: far[0], ambiguous: false };
      return null;
    };

    let matched = findMatch((a, b) => a === b, true);
    let mode = 'recount';
    if (!matched) {
      matched = findMatch((a, b) => a.trimEnd() === b.trimEnd(), false);
      mode = 'fuzzy-trimmed';
    }
    if (!matched) {
      matched = findMatch((a, b) => a.trim() === b.trim(), false);
      mode = 'fuzzy-indent';
    }
    if (!matched) {
      return {
        ok: false,
        code: 'patch_conflict',
        error: 'hunk at line ' + hunk.oldStart + ' in ' + fileSpec.path + ' did not match',
        hints: findClosestMatches(originalText, expected.join('\n'), 1),
      };
    }
    if (matched.ambiguous) {
      return {
        ok: false,
        code: 'patch_conflict',
        error: 'hunk at line ' + hunk.oldStart + ' in ' + fileSpec.path + ' is ambiguous',
        hints: findClosestMatches(originalText, expected.join('\n'), 2),
      };
    }

    let rep = replacement;
    if (mode === 'fuzzy-indent') {
      const expInd = commonIndent(expected);
      const tgtInd = commonIndent(lines.slice(matched.idx, matched.idx + expected.length));
      rep = reindentBlock(replacement, expInd, tgtInd);
    }
    lines.splice(matched.idx, expected.length, ...rep);
    offset += rep.length - expected.length;
    if (mode !== 'recount') usedStrategy = mode;
  }

  let out = lines.join('\n');
  const lastNoNl = fileSpec.hunks.length > 0 && !!fileSpec.hunks[fileSpec.hunks.length - 1].noNewline;
  if (lines.length > 0 && hadTrailingNl && !lastNoNl && !out.endsWith('\n')) out += '\n';
  return { ok: true, content: restoreEol(out, eol), strategy: usedStrategy };
}

/*
 * Fast post-patch syntax check (<15ms for JSON/JS/CJS) so broken syntax is
 * caught immediately on the same turn instead of wasting a full test run.
 */
function quickSyntaxCheck(rel, text, absPath) {
  const ext = path.extname(String(rel || '')).toLowerCase();
  if (ext === '.json') {
    try {
      JSON.parse(text);
      return { ok: true, language: 'json' };
    } catch (e) {
      return { ok: false, language: 'json', errors: [{ line: null, message: String(e.message || e) }] };
    }
  }
  let tryEsmFallback = ext === '.mjs';
  if (ext === '.js' || ext === '.cjs') {
    const cleaned = String(text || '').replace(/^#![^\n]*\n/, '\n');
    try {
      new vm.Script(cleaned, { filename: rel });
      return { ok: true, language: 'js' };
    } catch (e) {
      const msg = String(e.message || e);
      if (ext === '.js' && /Cannot use import|Unexpected token 'export'|Cannot use 'import\.meta'|await is only valid in async/i.test(msg)) {
        tryEsmFallback = true;
      } else {
        const m = String(e.stack || '').match(/:(\d+)\n/);
        return {
          ok: false,
          language: 'js',
          errors: [{ line: m ? Number(m[1]) : null, message: msg }],
        };
      }
    }
  }
  if (tryEsmFallback) {
    try {
      const cleaned = String(text || '').replace(/^#![^\n]*\n/, '\n');
      const useStdinEsm = ext === '.js' || !absPath;
      const checkArgs = useStdinEsm ? ['--input-type=module', '--check'] : ['--check', absPath];
      const r = spawnSync(process.execPath, checkArgs, {
        ...(useStdinEsm ? { input: cleaned } : {}),
        encoding: 'utf8',
        timeout: 2500,
        stdio: [useStdinEsm ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      if (r.error || r.signal) return { ok: true, language: 'js', skipped: true };
      if (r.status === 0) return { ok: true, language: 'js' };
      const err = String(r.stderr || '').trim();
      const m = err.match(/:(\d+)/);
      return {
        ok: false,
        language: 'js',
        errors: [{ line: m ? Number(m[1]) : null, message: err.split('\n').slice(0, 4).join(' | ').slice(0, 400) }],
      };
    } catch {}
  }
  return { ok: true, language: ext.slice(1) || 'text', skipped: true };
}

/*
 * Symbol-level replacement using multi-language code intelligence.
 * Replaces the full declaration span `[sym.line - 1, sym.endLine)` while
 * enforcing strict uniqueness and auto-matching indentation + EOL.
 */
function applySymbolReplace(relPath, content, symbolName, replaceRaw, opts = {}) {
  const name = String(symbolName || '').trim();
  if (!name) return { ok: false, code: 'invalid_args', error: 'symbol name cannot be empty' };
  const eol = detectEol(content);
  const normContent = normalizeEol(content);
  const isDelete = replaceRaw === '';
  const normReplace = normalizeEol(replaceRaw == null ? '' : replaceRaw).replace(/\n+$/, '');
  const intel = codeIntel.extractFileIntel(relPath, normContent);
  let matches = (intel.symbols || []).filter((s) => s.name === name);
  if (!matches.length && opts.ignoreCase === true) {
    const lower = name.toLowerCase();
    matches = (intel.symbols || []).filter((s) => s.name.toLowerCase() === lower);
  }
  if (opts.kind) {
    const k = String(opts.kind).toLowerCase();
    matches = matches.filter((s) => String(s.kind).toLowerCase() === k);
  }
  if (opts.line != null) {
    const ln = Number(opts.line);
    matches = matches.filter((s) => s.line === ln);
  }
  if (!matches.length) {
    return {
      ok: false,
      code: 'tool_error',
      error: 'symbol "' + name + '" not found in ' + relPath,
      availableSymbols: (intel.symbols || []).slice(0, 20).map((s) => ({
        name: s.name, kind: s.kind, line: s.line, endLine: s.endLine,
      })),
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      code: 'tool_error',
      error: 'symbol "' + name + '" is ambiguous (' + matches.length + ' matches); specify line or kind',
      matches: matches.map((s) => ({ name: s.name, kind: s.kind, line: s.line, endLine: s.endLine })),
    };
  }
  const sym = matches[0];
  const fileLines = normContent.split('\n');
  const startIdx = Math.max(0, sym.line - 1);
  const endIdx = Math.max(startIdx + 1, Math.min(fileLines.length, sym.endLine || sym.line));
  let repLines = [];
  if (!isDelete) {
    const origIndent = leadingIndent(fileLines[startIdx] || '');
    repLines = normReplace.split('\n');
    const repBaseIndent = commonIndent(repLines);
    if (origIndent && !repBaseIndent) {
      repLines = repLines.map((l) => (l.trim() ? origIndent + l : ''));
    } else if (origIndent && repBaseIndent && origIndent !== repBaseIndent) {
      repLines = reindentBlock(repLines, repBaseIndent, origIndent);
    }
  }
  const nextLines = [...fileLines.slice(0, startIdx), ...repLines, ...fileLines.slice(endIdx)];
  return {
    ok: true,
    content: restoreEol(nextLines.join('\n'), eol),
    strategy: 'symbol',
    symbol: sym.name,
    kind: sym.kind,
    fromLine: sym.line,
    toLine: endIdx,
  };
}

/*
 * Generate a compact unified-style preview diff for dryRun mode.
 */
function compactPreviewDiff(rel, beforeText, afterText) {
  const a = normalizeEol(beforeText || '').split('\n');
  const b = normalizeEol(afterText || '').split('\n');
  const out = ['--- a/' + rel, '+++ b/' + rel];
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const aEnd = a.length - suffix;
  const bEnd = b.length - suffix;
  let shown = 0;
  for (let i = prefix; i < aEnd && shown < 40; i++) {
    out.push('-' + (i + 1) + ': ' + a[i]);
    shown++;
  }
  for (let i = prefix; i < bEnd && shown < 80; i++) {
    out.push('+' + (i + 1) + ': ' + b[i]);
    shown++;
  }
  return out.join('\n');
}

function toPosixPath(p) {
  return String(p || '').split(path.sep).join('/');
}

function canonicalRoot(root) {
  try {
    return process.platform === 'darwin' && fs.realpathSync.native
      ? fs.realpathSync.native(root)
      : fs.realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

function isInsideRoot(root, target) {
  const r = process.platform === 'darwin' ? String(root || '').toLowerCase() : root;
  const t = process.platform === 'darwin' ? String(target || '').toLowerCase() : target;
  const rel = path.relative(r, t);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function insidePath(root, rel) {
  const clean = String(rel || '').replace(/^\.\//, '');
  if (!clean) return null;
  const abs = path.resolve(root, clean);
  return isInsideRoot(root, abs) && abs !== root ? abs : null;
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function lineHash2(line) {
  let h = 0x811c9dc5;
  const s = String(line || '').trim();
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  }
  return ((h >>> 0) & 0xff).toString(16).padStart(2, '0');
}

function resolveContainment(workspace, absTarget) {
  let probe = absTarget;
  while (true) {
    if (fs.existsSync(probe)) {
      try {
        const real = fs.realpathSync(probe);
        if (!isInsideRoot(workspace, real)) return { ok: false, realRel: '' };
        const tail = path.relative(probe, absTarget);
        const effectiveAbs = tail ? path.join(real, tail) : real;
        return {
          ok: isInsideRoot(workspace, effectiveAbs),
          realRel: toPosixPath(path.relative(workspace, effectiveAbs)),
        };
      } catch {
        return { ok: false, realRel: '' };
      }
    }
    const parent = path.dirname(probe);
    if (parent === probe) return { ok: false, realRel: '' };
    probe = parent;
  }
}

function checkTargetPolicy(workspace, rawRel, opts = {}, matcher = null) {
  const rel = toPosixPath(String(rawRel || '')).split('\t')[0].trim().replace(/^"|"$/g, '').replace(/^[ab]\//, '').replace(/^\.\//, '');
  if (!rel || rel === '/dev/null') return { ok: true, skip: true };
  const abs = insidePath(workspace, rel);
  if (!abs) {
    return { ok: false, code: 'out_of_scope', error: 'path outside workspace: ' + rel };
  }
  const realCheck = resolveContainment(workspace, abs);
  if (!realCheck.ok) {
    return { ok: false, code: 'out_of_scope', error: 'symlink path escapes workspace: ' + rel };
  }
  const realRel = realCheck.realRel || rel;
  const planMode = opts.mode === 'plan' || opts.planMode === true;
  const ig = matcher || ignore.getIgnoreMatcher(workspace);
  if (ignore.isProtectedPath(rel, { planMode }) || ignore.isProtectedPath(realRel, { planMode })) {
    return { ok: false, code: 'policy_denied', error: 'refusing protected path: ' + rel };
  }
  if (ig.isCursorIgnored(rel, false) || ig.isCursorIgnored(realRel, false)) {
    return { ok: false, code: 'policy_denied', error: 'blocked by .cursorignore: ' + rel };
  }
  if (policy.SECRET_RE.test(rel) || policy.SECRET_RE.test(realRel)) {
    return { ok: false, code: 'policy_denied', error: 'sensitive path cannot be modified: ' + rel };
  }
  const mode = String(opts.mode || 'yolo').toLowerCase();
  const dec = policy.decide({
    mode,
    tool: 'repo.apply_patch',
    workspace,
    target: realRel,
    permissions: opts.permissions,
  });
  if (dec && dec.decision === 'deny') {
    return { ok: false, code: dec.code || 'policy_denied', error: dec.reason || 'policy denied: ' + rel };
  }
  if (typeof opts.decide === 'function') {
    const custom = opts.decide('repo.apply_patch', { path: realRel, dryRun: opts.dryRun === true });
    if (custom && custom.decision !== 'allow') {
      return { ok: false, code: custom.code || 'policy_denied', error: custom.reason || 'policy denied: ' + rel };
    }
  }
  return { ok: true, rel, abs, realRel };
}

function computeDiffStats(beforeText, afterText, created, deleted) {
  if (created) {
    const b = afterText === '' ? [] : normalizeEol(afterText || '').split('\n');
    return { additions: b.length, deletions: 0 };
  }
  if (deleted) {
    const a = beforeText === '' ? [] : normalizeEol(beforeText || '').split('\n');
    return { additions: 0, deletions: a.length };
  }
  if (beforeText === afterText) return { additions: 0, deletions: 0 };
  const a = normalizeEol(beforeText || '').split('\n');
  const b = normalizeEol(afterText || '').split('\n');
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return {
    additions: Math.max(0, b.length - suffix - prefix),
    deletions: Math.max(0, a.length - suffix - prefix),
  };
}

function runPreFlightSyntax(prepared, opts = {}) {
  const syntaxErrors = [];
  if (opts.syntaxCheck === false) return { ok: true, syntaxErrors };
  for (const item of prepared) {
    if (item.deleted || item.after == null) continue;
    const syn = quickSyntaxCheck(item.rel, item.after, null);
    if (!syn.ok && syn.errors) {
      syntaxErrors.push(...syn.errors.map((err) => ({ path: item.rel, ...err })));
    }
  }
  if (syntaxErrors.length && opts.allowSyntaxErrors !== true) {
    return {
      ok: false,
      code: 'syntax_error',
      error: 'syntax check failed with ' + syntaxErrors.length + ' error(s)',
      syntaxErrors,
    };
  }
  return { ok: true, syntaxErrors };
}

function buildPatchResult(prepared, syntaxErrors, dryRun, syntaxChecked) {
  let totalAdditions = 0;
  let totalDeletions = 0;
  let createdCount = 0;
  let deletedCount = 0;
  const strategies = new Set();
  const previews = [];
  const changes = [];
  const changedFiles = [];

  for (const p of prepared) {
    const { additions, deletions } = computeDiffStats(p.before, p.after, p.created, p.deleted);
    totalAdditions += additions;
    totalDeletions += deletions;
    if (p.created) createdCount++;
    if (p.deleted) deletedCount++;
    if (p.matchStrategy) {
      for (const s of String(p.matchStrategy).split('+')) if (s) strategies.add(s);
    }
    const preview = p.deleted
      ? compactPreviewDiff(p.rel, p.before || '', '')
      : compactPreviewDiff(p.rel, p.before || '', p.after || '');
    previews.push(preview);
    changedFiles.push(p.rel);
    changes.push({
      path: p.rel,
      created: !!p.created,
      deleted: !!p.deleted,
      beforeDigest: p.digest,
      afterDigest: p.nextDigest,
      strategy: p.matchStrategy || (p.created ? 'create' : (p.deleted ? 'delete' : 'exact')),
      additions,
      deletions,
      preview,
    });
  }

  return {
    ok: true,
    dryRun: !!dryRun,
    previewDiff: previews.join('\n\n'),
    changedFiles,
    changes,
    stats: {
      files: changedFiles.length,
      filesChanged: changedFiles.length,
      created: createdCount,
      deleted: deletedCount,
      additions: totalAdditions,
      deletions: totalDeletions,
      strategies: [...strategies],
      syntaxChecked: syntaxChecked !== false,
    },
    ...(syntaxErrors.length ? { syntaxErrors } : {}),
  };
}

function commitPrepared(workspace, prepared) {
  for (const item of prepared) {
    if (item.deleted) {
      fs.rmSync(item.abs, { force: true });
      continue;
    }
    let fileMode = 0o644;
    if (!item.created && fs.existsSync(item.abs)) {
      fileMode = fs.statSync(item.abs).mode;
    } else {
      fs.mkdirSync(path.dirname(item.abs), { recursive: true });
    }
    const tmp = item.abs + '.harness-tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 7);
    fs.writeFileSync(tmp, item.after, { mode: fileMode });
    fs.renameSync(tmp, item.abs);
  }
  codeIntel.invalidateFiles(workspace, prepared.map((p) => p.rel));
}

function normalizeApplyInvocation(workspaceOrOpts, arg2, arg3) {
  if (workspaceOrOpts && typeof workspaceOrOpts === 'object' && !Array.isArray(workspaceOrOpts)) {
    const obj = workspaceOrOpts;
    const opts = (arg2 && typeof arg2 === 'object') ? { ...obj, ...arg2 } : { ...obj };
    const ws = canonicalRoot(opts.workspace || opts.root || process.cwd());
    return { workspace: ws, args: opts, opts };
  }
  const ws = canonicalRoot(workspaceOrOpts || process.cwd());
  let args = {};
  if (typeof arg2 === 'string') {
    args = { diff: arg2 };
  } else if (Array.isArray(arg2)) {
    args = { changes: arg2 };
  } else if (arg2 && typeof arg2 === 'object') {
    args = { ...arg2 };
  }
  const opts = (arg3 && typeof arg3 === 'object') ? { ...args, ...arg3 } : args;
  return { workspace: ws, args, opts };
}

/*
 * Apply a unified diff with full policy, self-healing hunk matching, and
 * syntax pre-flight. When `dryRun: true`, performs everything in RAM without
 * creating or mutating any files on disk.
 */
function applyDiff(workspaceOrOpts, diffOrArgs, extraOpts) {
  const { workspace, args, opts } = normalizeApplyInvocation(workspaceOrOpts, diffOrArgs, extraOpts);
  const dryRun = opts.dryRun === true;
  const fail = (res) => (dryRun ? { ...res, dryRun: true } : res);
  const diff = String(args.diff || '');
  if (!diff.trim()) return fail({ ok: false, code: 'invalid_args', error: 'diff is required' });
  if (Buffer.byteLength(diff) > 2 * 1024 * 1024) {
    return fail({ ok: false, code: 'invalid_args', error: 'diff is too large (max 2 MB)' });
  }
  if (/^GIT binary patch/m.test(diff)) {
    return fail({ ok: false, code: 'invalid_args', error: 'binary diffs are not supported' });
  }

  const matcher = ignore.getIgnoreMatcher(workspace);
  const parsedFiles = parseUnifiedDiff(diff);
  const rawDiffLines = normalizeEol(diff).split('\n');
  let sawHeaderPath = false;
  for (const spec of parsedFiles) {
    for (const candidate of [spec.path, spec.oldPath, spec.newPath]) {
      const check = checkTargetPolicy(workspace, candidate, opts, matcher);
      if (!check.ok) return fail(check);
      if (!check.skip) sawHeaderPath = true;
    }
  }
  for (const line of rawDiffLines) {
    const m = /^(?:\+\+\+ b\/|--- a\/)(.+)$/.exec(line);
    if (!m) continue;
    const check = checkTargetPolicy(workspace, m[1], opts, matcher);
    if (!check.ok) return fail(check);
    if (!check.skip) sawHeaderPath = true;
  }
  if (!parsedFiles.length || !sawHeaderPath) {
    return fail({ ok: false, code: 'invalid_args', error: 'diff has no valid file headers' });
  }

  const prepared = [];
  for (const spec of parsedFiles) {
    const check = checkTargetPolicy(workspace, spec.path, opts, matcher);
    if (!check.ok || check.skip) {
      return fail(check.ok ? { ok: false, code: 'invalid_args', error: 'invalid diff target' } : check);
    }
    let beforeText = null;
    let exists = false;
    try {
      beforeText = fs.readFileSync(check.abs, 'utf8');
      exists = true;
    } catch {}
    if (!spec.created && !exists) {
      return fail({ ok: false, code: 'patch_conflict', error: 'target file missing for diff: ' + check.rel });
    }
    if (spec.created && exists) {
      return fail({ ok: false, code: 'patch_conflict', error: 'target file already exists for create diff: ' + check.rel });
    }
    const applied = applyHunksToContent(beforeText || '', spec);
    if (!applied.ok) {
      return fail({
        ok: false,
        code: applied.code || 'patch_conflict',
        error: applied.error,
        ...(applied.hints && applied.hints.length ? { hints: applied.hints } : {}),
      });
    }
    const afterText = applied.content;
    prepared.push({
      rel: check.rel,
      abs: check.abs,
      created: !!spec.created,
      deleted: !!spec.deleted,
      before: beforeText,
      after: afterText,
      digest: exists ? ('sha256:' + sha256Text(beforeText)) : 'missing',
      nextDigest: afterText == null ? 'missing' : ('sha256:' + sha256Text(afterText)),
      matchStrategy: applied.strategy || 'recount',
    });
  }

  const syntax = runPreFlightSyntax(prepared, opts);
  if (!syntax.ok) {
    const partial = buildPatchResult(prepared, syntax.syntaxErrors, dryRun, opts.syntaxCheck);
    return fail({
      ok: false,
      code: syntax.code,
      error: syntax.error,
      syntaxErrors: syntax.syntaxErrors,
      changedFiles: partial.changedFiles,
      previewDiff: partial.previewDiff,
      stats: partial.stats,
    });
  }

  if (!dryRun) commitPrepared(workspace, prepared);
  return buildPatchResult(prepared, syntax.syntaxErrors, dryRun, opts.syntaxCheck);
}

/*
 * Apply structured changes (6-tier find/replace, symbol replace, line range,
 * create, delete) or unified diff with full policy + syntax pre-flight.
 * When `dryRun: true`, performs everything in RAM without mutating any file on disk.
 */
function applyPatch(workspaceOrOpts, argsOrChanges, extraOpts) {
  const { workspace, args, opts } = normalizeApplyInvocation(workspaceOrOpts, argsOrChanges, extraOpts);
  const dryRun = opts.dryRun === true;
  const fail = (res) => (dryRun ? { ...res, dryRun: true } : res);

  if (args.diff || args.format === 'unified') {
    return applyDiff(workspace, args, opts);
  }

  let rawChanges = args.changes;
  if (!Array.isArray(rawChanges) && (args.path != null || args.file != null)) {
    rawChanges = [{ ...args, path: args.path != null ? args.path : args.file }];
  }
  if (!Array.isArray(rawChanges) || !rawChanges.length) {
    return fail({ ok: false, code: 'invalid_args', error: 'changes[] is required' });
  }
  if (rawChanges.length > 20) {
    return fail({ ok: false, code: 'invalid_args', error: 'max 20 changes' });
  }

  const matcher = ignore.getIgnoreMatcher(workspace);
  const planMode = opts.mode === 'plan' || opts.planMode === true;
  const knownDigests = opts.knownDigests || null;
  const groups = new Map();
  const groupRels = new Map();

  for (const ch of rawChanges) {
    if (!ch || typeof ch !== 'object') {
      return fail({ ok: false, code: 'invalid_args', error: 'each change must be an object' });
    }
    const rawPath = ch.path != null ? ch.path : ch.file;
    const rel = toPosixPath(String(rawPath || '')).replace(/^\.\//, '');
    if (!rel) return fail({ ok: false, code: 'invalid_args', error: 'change.path is required' });
    const gKey = process.platform === 'darwin' ? rel.toLowerCase() : rel;
    if (!groups.has(gKey)) {
      groups.set(gKey, []);
      groupRels.set(gKey, rel);
    }
    groups.get(gKey).push(ch);
  }

  const prepared = [];
  for (const [gKey, fileChanges] of groups) {
    const rel = groupRels.get(gKey);
    const check = checkTargetPolicy(workspace, rel, opts, matcher);
    if (!check.ok || check.skip) {
      return fail(check.ok ? { ok: false, code: 'invalid_args', error: 'invalid change path' } : check);
    }
    const abs = check.abs;
    const exists = fs.existsSync(abs);
    const isCreate = !exists && fileChanges.some((c) => c.create === true || (planMode && ignore.isPlanWritablePath(check.rel) && c.find == null));
    if (isCreate) {
      if (fileChanges.length > 1) {
        return fail({ ok: false, code: 'invalid_args', error: 'create supports one change per file: ' + check.rel });
      }
      const change = fileChanges[0];
      const next = String(change.text == null ? (change.replace == null ? '' : change.replace) : change.text);
      prepared.push({
        rel: check.rel,
        abs,
        created: true,
        deleted: false,
        before: null,
        after: next,
        digest: 'sha256:new',
        nextDigest: 'sha256:' + sha256Text(next),
        matchStrategy: 'create',
      });
      continue;
    }

    if (fileChanges.length === 1 && fileChanges[0].delete === true) {
      if (!exists) return fail({ ok: false, code: 'not_found', error: 'cannot delete missing file: ' + check.rel });
      let beforeText = '';
      try { beforeText = fs.readFileSync(abs, 'utf8'); } catch (e) {
        return fail({ ok: false, code: 'not_found', error: 'cannot read ' + check.rel + ': ' + e.message });
      }
      prepared.push({
        rel: check.rel,
        abs,
        created: false,
        deleted: true,
        before: beforeText,
        after: null,
        digest: 'sha256:' + sha256Text(beforeText),
        nextDigest: 'missing',
        matchStrategy: 'delete',
      });
      continue;
    }

    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch (e) {
      return fail({ ok: false, code: 'not_found', error: 'cannot read ' + check.rel + ': ' + e.message });
    }
    const digest = 'sha256:' + sha256Text(text);
    for (const change of fileChanges) {
      const expected = change.expectedDigest || (knownDigests && knownDigests[check.rel]);
      if (expected && String(expected) !== digest) {
        return fail({
          ok: false,
          code: 'stale_revision',
          error: 'file changed externally since last read for ' + check.rel,
          path: check.rel,
          digest,
          expectedDigest: String(expected),
        });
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
        if (to < from) return fail({ ok: false, code: 'tool_error', error: 'invalid range for ' + check.rel });
        if (change.startHash) {
          const actualStart = lineHash2(baseLines[from - 1]);
          if (actualStart !== String(change.startHash)) {
            return fail({
              ok: false,
              code: 'stale_revision',
              error: 'startHash mismatch at line ' + from + ' of ' + check.rel,
              path: check.rel,
              line: from,
              actualHash: actualStart,
              digest,
            });
          }
        }
        if (change.endHash) {
          const actualEnd = lineHash2(baseLines[to - 1]);
          if (actualEnd !== String(change.endHash)) {
            return fail({
              ok: false,
              code: 'stale_revision',
              error: 'endHash mismatch at line ' + to + ' of ' + check.rel,
              path: check.rel,
              line: to,
              actualHash: actualEnd,
              digest,
            });
          }
        }
        rangeChanges.push({
          from,
          to,
          text: String(change.text == null ? (change.replace == null ? '' : change.replace) : change.text),
        });
      }
    }

    rangeChanges.sort((a, b) => b.from - a.from);
    for (let i = 1; i < rangeChanges.length; i++) {
      if (rangeChanges[i].to >= rangeChanges[i - 1].from) {
        return fail({ ok: false, code: 'tool_error', error: 'overlapping range edits in ' + check.rel });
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
      const applied = applySymbolReplace(
        check.rel,
        current,
        change.symbol,
        change.text != null ? change.text : change.replace,
        { kind: change.kind, line: change.line, ignoreCase: change.ignoreCase }
      );
      if (!applied.ok) {
        return fail({
          ok: false,
          code: applied.code || 'tool_error',
          error: applied.error,
          path: check.rel,
          ...(applied.availableSymbols ? { availableSymbols: applied.availableSymbols } : {}),
          ...(applied.matches ? { matches: applied.matches } : {}),
        });
      }
      current = applied.content;
      strategies.push(applied.strategy);
    }

    for (const change of findChanges) {
      const applied = applyFindReplace(current, change.find, change.replace, {
        all: change.all === true,
        strict: change.strict === true,
      });
      if (!applied.ok) {
        return fail({
          ok: false,
          code: applied.code || 'tool_error',
          error: applied.error + ' in ' + check.rel,
          path: check.rel,
          ...(applied.hints && applied.hints.length ? { hints: applied.hints } : {}),
        });
      }
      current = applied.content;
      strategies.push(applied.strategy);
    }

    prepared.push({
      rel: check.rel,
      abs,
      created: false,
      deleted: false,
      before: text,
      after: current,
      digest,
      nextDigest: 'sha256:' + sha256Text(current),
      matchStrategy: strategies.length === 1 ? strategies[0] : [...new Set(strategies)].join('+'),
    });
  }

  const syntax = runPreFlightSyntax(prepared, opts);
  if (!syntax.ok) {
    const partial = buildPatchResult(prepared, syntax.syntaxErrors, dryRun, opts.syntaxCheck);
    return fail({
      ok: false,
      code: syntax.code,
      error: syntax.error,
      syntaxErrors: syntax.syntaxErrors,
      changedFiles: partial.changedFiles,
      previewDiff: partial.previewDiff,
      stats: partial.stats,
    });
  }

  if (!dryRun) commitPrepared(workspace, prepared);
  return buildPatchResult(prepared, syntax.syntaxErrors, dryRun, opts.syntaxCheck);
}

module.exports = {
  applyFindReplace,
  applySymbolReplace,
  applyPatch,
  applyDiff,
  findClosestMatches,
  parseUnifiedDiff,
  applyHunksToContent,
  quickSyntaxCheck,
  compactPreviewDiff,
};
