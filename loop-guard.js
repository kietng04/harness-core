'use strict';

/*
 * Semantic Loop, Oscillation, Edit-Thrash & Search-Spiral Guard.
 *
 * Goes far beyond naive exact-hash repeat checks:
 *   1. Normalizes timestamps, durations (ms/s), PIDs, hex addresses, and temp
 *      paths so identical failures with differing timings are caught immediately.
 *   2. Detects A -> B -> A -> B 2-cycle oscillations.
 *   3. Detects file edit thrashing (same file mutated >= 3 times with failures).
 *   4. Detects empty-search spirals (3+ consecutive zero-hit searches).
 *   5. Emits concrete, actionable recovery advice (including checkpoint IDs).
 */

const crypto = require('crypto');

function normalizeForFingerprint(text) {
  return String(text || '')
    // ISO timestamps & dates
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<TS>')
    // Durations: 123ms, 4.5s, 0.012 sec
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|sec|secs|seconds|s)\b/gi, '<DUR>')
    // Hex addresses & random temp suffixes
    .replace(/\b0x[0-9a-f]{4,16}\b/gi, '<HEX>')
    .replace(/\/tmp\/[A-Za-z0-9._-]+/g, '<TMP>')
    .replace(/\/var\/folders\/[^\s:'"]+/g, '<TMP>')
    // PIDs and memory counts
    .replace(/\bpid[=:\s]+\d+\b/gi, 'pid=<PID>')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function semanticFingerprint(exitCode, body) {
  const norm = normalizeForFingerprint(body).slice(0, 4000);
  return crypto.createHash('sha1').update(String(exitCode) + '\n' + norm).digest('hex');
}

function ensureTracker(state) {
  if (!state.loopGuard || typeof state.loopGuard !== 'object') {
    state.loopGuard = {
      fingerprints: [], // last 10 semantic fingerprints
      fileEdits: {},    // relPath -> count since last green test
      emptySearches: 0,
      lastAdvice: '',
      kind: '',
    };
  }
  const lg = state.loopGuard;
  lg.fingerprints = Array.isArray(lg.fingerprints) ? lg.fingerprints : [];
  lg.fileEdits = (lg.fileEdits && typeof lg.fileEdits === 'object') ? lg.fileEdits : {};
  lg.emptySearches = Number(lg.emptySearches) || 0;
  return lg;
}

/*
 * Record a turn outcome and check for semantic loops / oscillations / thrashing.
 */
function recordTurn(state, event = {}) {
  const lg = ensureTracker(state);
  const fp = semanticFingerprint(event.exit == null ? 0 : event.exit, event.body || '');
  lg.fingerprints.push(fp);
  if (lg.fingerprints.length > 10) lg.fingerprints.shift();

  // Track empty searches
  if (event.tool === 'repo.search' || event.tool === 'repo.symbol' || event.tool === 'repo.references') {
    const hits = event.result && event.result.data && Array.isArray(event.result.data.hits)
      ? event.result.data.hits.length : null;
    if (hits === 0) lg.emptySearches++;
    else lg.emptySearches = 0;
  } else {
    lg.emptySearches = 0;
  }

  // Track file edit thrashing; reset counts once a test passes
  if (event.testPassed) {
    lg.fileEdits = {};
  }
  if (Array.isArray(event.editedPaths) && event.editedPaths.length) {
    for (const p of event.editedPaths) {
      lg.fileEdits[p] = (lg.fileEdits[p] || 0) + 1;
    }
  }

  // 1. Exact/semantic stagnation (same normalized output >= 3 times in last 6)
  const recent6 = lg.fingerprints.slice(-6);
  const sameCount = recent6.filter((x) => x === fp).length;
  if (sameCount >= 5) {
    return setAdvice(lg, 'abort', 'stagnation',
      'Same normalized result repeated ' + sameCount + ' times.');
  }
  if (sameCount >= 3) {
    return setAdvice(lg, 'warn', 'stagnation',
      'LOOP DETECTED: the same normalized output repeated ' + sameCount
      + 'x (ignoring timings). Stop retrying this exact approach — re-read the error anchor, inspect callers via repo.locate, or try a fundamentally different hypothesis.');
  }

  // 2. A -> B -> A -> B oscillation over last 4 turns
  const n = lg.fingerprints.length;
  if (n >= 4) {
    const [a1, b1, a2, b2] = lg.fingerprints.slice(-4);
    if (a1 === a2 && b1 === b2 && a1 !== b1) {
      return setAdvice(lg, 'warn', 'oscillation',
        'OSCILLATION DETECTED (A -> B -> A -> B cycle). You are alternating between two broken states. Step back, inspect the full call path with repo.locate / repo.outline, or rewind via checkpoint.list + checkpoint.restore.');
    }
  }

  // 3. Edit thrashing on the same file without passing tests
  const thrashed = Object.entries(lg.fileEdits).find(([, count]) => count >= 3);
  if (thrashed && event.exit !== 0) {
    const cpHint = event.latestCheckpointId ? (' (checkpoint ' + event.latestCheckpointId + ' is available to rewind)') : '';
    return setAdvice(lg, 'warn', 'edit_thrash',
      'EDIT THRASHING: ' + thrashed[0] + ' was edited ' + thrashed[1]
      + ' times while failures persist' + cpHint
      + '. Stop patching blindly — read the surrounding context and check callers/tests via repo.locate before the next edit.');
  }

  // 4. Empty search spiral
  if (lg.emptySearches >= 3) {
    return setAdvice(lg, 'warn', 'search_spiral',
      'SEARCH SPIRAL: ' + lg.emptySearches
      + ' consecutive searches returned 0 hits. Use repo.map or repo.list to inspect the actual directory structure and symbol names.');
  }

  lg.lastAdvice = '';
  lg.kind = '';
  return { stuck: false, severity: 'none', kind: '', advice: '' };
}

function setAdvice(lg, severity, kind, advice) {
  lg.lastAdvice = advice;
  lg.kind = kind;
  return { stuck: severity !== 'none', severity, kind, advice };
}

module.exports = {
  normalizeForFingerprint,
  semanticFingerprint,
  ensureTracker,
  recordTurn,
};
