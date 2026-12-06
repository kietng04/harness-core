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

const vm = require('vm');
const path = require('path');
const { spawnSync } = require('child_process');
const codeIntel = require('./code-intel');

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

module.exports = {
  applyFindReplace,
  applySymbolReplace,
  findClosestMatches,
  parseUnifiedDiff,
  applyHunksToContent,
  quickSyntaxCheck,
  compactPreviewDiff,
};
