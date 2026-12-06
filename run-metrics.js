/**
 * Run observability & phase/tool metrics for harness-core (v9).
 * Zero external dependencies.
 */

'use strict';

function initMetrics(startedAt = Date.now()) {
  return {
    startedAt: Number(startedAt) || Date.now(),
    sends: 0,
    promptBytes: 0,
    promptChars: 0,
    llmWaitMs: 0,
    toolExecMs: 0,
    testRunMs: 0,
    verifyMs: 0,
    reviewMs: 0,
    execMs: 0,
    toolMs: 0,
    parallelSavedMs: 0,
    sandboxedCalls: 0,
    lastTtftMs: null,
    lastTokPerSec: null,
    toolBreakdown: {},
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function getMetricsBucket(target) {
  if (!target || typeof target !== 'object') return initMetrics();
  if ('metrics' in target) {
    if (!target.metrics || typeof target.metrics !== 'object') {
      target.metrics = initMetrics(target.startedAt || Date.now());
    }
    return target.metrics;
  }
  return target;
}

function ensureMetrics(target) {
  const m = getMetricsBucket(target);
  const base = initMetrics(m.startedAt || Date.now());
  for (const key of [
    'sends', 'promptBytes', 'promptChars',
    'llmWaitMs', 'toolExecMs', 'testRunMs', 'verifyMs', 'reviewMs',
    'execMs', 'toolMs', 'parallelSavedMs', 'sandboxedCalls',
  ]) {
    m[key] = Number(m[key]) || 0;
  }
  m.startedAt = Number(m.startedAt) || base.startedAt;
  m.toolBreakdown = (m.toolBreakdown && typeof m.toolBreakdown === 'object' && !Array.isArray(m.toolBreakdown))
    ? m.toolBreakdown
    : {};
  if (!m.tokens || typeof m.tokens !== 'object') {
    m.tokens = { ...base.tokens };
  } else {
    for (const k of ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'total']) {
      m.tokens[k] = Number(m.tokens[k]) || 0;
    }
  }
  return m;
}

function recordPhase(target, phase, ms) {
  const m = ensureMetrics(target);
  const val = Math.max(0, Number(ms) || 0);
  if (phase) m[phase] = (Number(m[phase]) || 0) + val;
  return m[phase];
}

function recordToolStat(target, toolName, ms, ok = true, opts = {}) {
  const m = ensureMetrics(target);
  const name = String(toolName || 'unknown');
  const elapsed = Math.max(0, Number(ms) || 0);
  const entry = m.toolBreakdown[name] || { calls: 0, errors: 0, totalMs: 0 };
  entry.calls += 1;
  if (!ok) entry.errors += 1;
  entry.totalMs += elapsed;
  m.toolBreakdown[name] = entry;
  m.toolExecMs += elapsed;
  if (name === 'workspace.test' || name === 'repo.fix_verify' || opts.isTest) {
    m.testRunMs += elapsed;
  }
  if (opts.sandboxed) m.sandboxedCalls += 1;
  return entry;
}

function summarizeMetrics(state, opts = {}) {
  const m = ensureMetrics(state);
  const now = Number(opts.now) || Date.now();
  const startedAt = Number(m.startedAt || (state && state.startedAt)) || now;
  const wallMs = Number(m.wallMs) > 0 ? Number(m.wallMs) : Math.max(0, now - startedAt);
  const ctx = (state && state.context) || {};
  const tok = m.tokens || {};
  const cacheDenom = (Number(tok.input) || 0) + (Number(tok.cacheRead) || 0) + (Number(tok.cacheWrite) || 0);
  const cacheHitRatio = cacheDenom > 0 && tok.cacheRead > 0
    ? Number((Number(tok.cacheRead) / cacheDenom).toFixed(3))
    : 0;
  return {
    ...m,
    wallMs,
    turns: Number(opts.turns != null ? opts.turns : (state && (state.turn != null ? state.turn : state.turns)) || 0),
    savedBytes: Number(ctx.savedBytes || m.savedBytes) || 0,
    dedupedReads: Number(ctx.dedupedReads || m.dedupedReads) || 0,
    cacheHitRatio,
  };
}

function formatMs(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return Math.round(n) + 'ms';
  return (n / 1000).toFixed(1) + 's';
}

function formatMetricsReport(stateOrSession) {
  const s = stateOrSession && typeof stateOrSession === 'object' ? stateOrSession : {};
  const sum = s.metrics ? summarizeMetrics(s) : summarizeMetrics({ metrics: s, turns: s.turns || s.turn, context: s.context });
  const status = s.status || '?';
  const turns = sum.turns != null ? sum.turns : (s.turn || s.turns || 0);
  const lines = [
    'Run report · turns=' + turns + ' · sends=' + sum.sends + ' · status=' + status + ' · wall=' + formatMs(sum.wallMs),
    'Phases: llm=' + formatMs(sum.llmWaitMs)
      + ' · exec=' + formatMs(sum.execMs)
      + ' · tool=' + formatMs(sum.toolMs)
      + ' · test=' + formatMs(sum.testRunMs)
      + ' · verify=' + formatMs(sum.verifyMs)
      + ' · review=' + formatMs(sum.reviewMs)
      + (sum.parallelSavedMs ? ' (saved ' + formatMs(sum.parallelSavedMs) + ' parallel)' : ''),
    'Prompt bytes=' + sum.promptBytes + ' · saved=' + sum.savedBytes + ' · dedupedReads=' + sum.dedupedReads
      + (sum.sandboxedCalls ? ' · sandboxed=' + sum.sandboxedCalls : ''),
  ];
  const tok = sum.tokens || {};
  if (tok.input || tok.output || tok.cacheRead || tok.reasoning) {
    lines.push(
      'Tokens: in=' + (tok.input || 0)
      + ' out=' + (tok.output || 0)
      + (tok.reasoning ? ' reason=' + tok.reasoning : '')
      + ' cacheRead=' + (tok.cacheRead || 0)
      + (sum.cacheHitRatio ? ' (' + Math.round(sum.cacheHitRatio * 100) + '% hit)' : '')
    );
  }
  const entries = Object.entries(sum.toolBreakdown || {})
    .sort((a, b) => (b[1].totalMs || 0) - (a[1].totalMs || 0) || (b[1].calls || 0) - (a[1].calls || 0))
    .slice(0, 6);
  if (entries.length) {
    lines.push('Tools: ' + entries.map(([name, st]) =>
      name + ' ' + st.calls + 'x/' + formatMs(st.totalMs) + (st.errors ? '(' + st.errors + 'err)' : '')
    ).join(' · '));
  }
  return lines.join('\n');
}

module.exports = {
  initMetrics,
  ensureMetrics,
  recordPhase,
  recordToolStat,
  summarizeMetrics,
  formatMs,
  formatMetricsReport,
};
