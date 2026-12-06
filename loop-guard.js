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
    // JSON timing/ID fields
    .replace(/"(?:durationMs|elapsedMs|ttftMs|startedAt|updatedAt|at)":\s*(?:"[^"]*"|\d+)/gi, '"$1":<META>')
    .replace(/\b(?:cp|job)-[a-z0-9]{4,}-[a-f0-9]+\b/gi, '<ID>')
    // Durations: 123ms, 4.5s, 0.012 sec
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|sec|secs|seconds|s)\b/gi, '<DUR>')
    // Hex addresses & random temp suffixes
    .replace(/\b0x[0-9a-f]{4,16}\b/gi, '<HEX>')
    .replace(/\/tmp\/[A-Za-z0-9._-]+/g, '<TMP>')
    .replace(/\/var\/folders\/[^\s:'"),]+/g, '<TMP>')
    // PIDs and memory counts
    .replace(/\bpid[=:\s]+\d+\b/gi, 'pid=<PID>')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function semanticFingerprint(exitCode, body, command = '') {
  const norm = normalizeForFingerprint(body);
  const sample = norm.length > 5000 ? (norm.slice(0, 2200) + '\n...\n' + norm.slice(-2800)) : norm;
  // Distinguish silent exit-0 commands with different command strings
  const cmdKey = (exitCode === 0 && sample.length < 80 && command) ? (String(command).slice(0, 200) + '\n') : '';
  return crypto.createHash('sha1').update(String(exitCode) + '\n' + cmdKey + sample).digest('hex');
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
  const exit = event.exit == null ? 0 : event.exit;
  const fp = semanticFingerprint(exit, event.body || '', event.command || '');
  lg.fingerprints.push(fp);
  if (lg.fingerprints.length > 10) lg.fingerprints.shift();

  // Track empty searches
  if (event.tool === 'repo.search' || event.tool === 'repo.symbol' || event.tool === 'repo.references' || event.tool === 'repo.locate') {
    const data = event.result && event.result.data;
    const hits = data && Array.isArray(data.hits)
      ? data.hits.length
      : (data && Array.isArray(data.matches) ? data.matches.length : (data && Array.isArray(data.candidates) ? data.candidates.length : null));
    if (hits === 0) lg.emptySearches++;
    else lg.emptySearches = 0;
  } else if (event.tool !== 'repo.read' && event.tool !== 'repo.list') {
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

  // 1. Exact/semantic stagnation abort (>= 5 repeats in last 6) & 3-round oscillation abort
  const recent6 = lg.fingerprints.slice(-6);
  const sameCount = recent6.filter((x) => x === fp).length;
  if (sameCount >= 5) {
    return setAdvice(lg, 'abort', 'stagnation',
      'Same normalized result repeated ' + sameCount + ' times.');
  }
  const n = lg.fingerprints.length;
  if (n >= 6) {
    const [a0, b0, a1, b1, a2, b2] = lg.fingerprints.slice(-6);
    if (a0 === a1 && a1 === a2 && b0 === b1 && b1 === b2 && a0 !== b0) {
      return setAdvice(lg, 'abort', 'oscillation',
        'OSCILLATION ABORT: A -> B cycle repeated 3 full rounds without progress.');
    }
  }
  if (sameCount >= 3) {
    return setAdvice(lg, 'warn', 'stagnation',
      'LOOP DETECTED: the same normalized output repeated ' + sameCount
      + 'x (ignoring timings). Stop retrying this exact approach — re-read the error anchor, inspect callers via repo.locate, or try a fundamentally different hypothesis.');
  }

  // 2. A -> B -> A -> B oscillation over last 4 turns
  if (n >= 4) {
    const [a1, b1, a2, b2] = lg.fingerprints.slice(-4);
    if (a1 === a2 && b1 === b2 && a1 !== b1) {
      return setAdvice(lg, 'warn', 'oscillation',
        'OSCILLATION DETECTED (A -> B -> A -> B cycle). You are alternating between two broken states. Step back, inspect the full call path with repo.locate / repo.outline, or rewind via checkpoint.list + checkpoint.restore.');
    }
  }

  // 3. Edit thrashing on the same file without passing tests
  const thrashed = Object.entries(lg.fileEdits).find(([, count]) => count >= 3);
  if (thrashed && (exit !== 0 || event.testFailed)) {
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
