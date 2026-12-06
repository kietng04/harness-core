'use strict';

/*
 * Parallel DAG / Wave Action Scheduler with Variable Piping.
 *
 * Executes multi-action envelopes (`{"version":1,"actions":[...]}`):
 *   - Independent read-only actions execute in parallel waves (up to concurrency 6).
 *   - Write/process actions act as strict sequential barriers with stopOnError.
 *   - Supports dynamic variable piping between actions in ONE model turn:
 *       "$ref:loc.data.definitions.0.path"
 *       "$prev.data.path"
 *       "prefix ${{loc.data.hits.0.path}} suffix"
 *     Any action referencing an earlier action automatically waits for that
 *     action's wave to finish before resolving its args and running.
 */

const PARALLEL_READ_TOOLS = new Set([
  'repo.search', 'repo.read', 'repo.list', 'repo.map', 'repo.outline',
  'repo.symbol', 'repo.references', 'repo.graph', 'repo.impact', 'repo.tests',
  'repo.diff', 'repo.locate', 'repo.explore', 'lsp.query',
  'checkpoint.list', 'checkpoint.diff', 'history.search',
  'workspace.job', 'workspace.jobs', 'agent.spawn', 'tool.batch',
]);

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getByPath(obj, dotPath) {
  const parts = String(dotPath || '').split('.').filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur == null || UNSAFE_KEYS.has(part)) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(part)) {
      cur = cur[Number(part)];
    } else if (typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

/*
 * Inspect args recursively to find referenced action IDs (`$ref:<id>.*`,
 * `${{<id>.*}}`, or `$prev.*`).
 */
function extractReferencedIds(value, prevId, out = new Set(), depth = 0) {
  if (depth > 32) return out;
  if (typeof value === 'string') {
    const exact = /^\$ref:([A-Za-z0-9_-]+)\./.exec(value);
    if (exact) out.add(exact[1]);
    if (/^\$prev\./.test(value) && prevId) out.add(prevId);
    for (const m of value.matchAll(/\$\{\{\s*([A-Za-z0-9_-]+)\.[^}]+\}\}/g)) {
      if (m[1] === 'prev' && prevId) out.add(prevId);
      else out.add(m[1]);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractReferencedIds(item, prevId, out, depth + 1);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) extractReferencedIds(v, prevId, out, depth + 1);
  }
  return out;
}

/*
 * Resolve `$ref:id.field`, `$prev.field`, and `${{id.field}}` placeholders
 * against completed action results (`resultById`).
 */
function resolveArgs(value, resultById, prevResult, depth = 0) {
  if (depth > 32) return value;
  if (typeof value === 'string') {
    const exactRef = /^\$ref:([A-Za-z0-9_-]+)\.(.+)$/.exec(value);
    if (exactRef) {
      const target = resultById.get(exactRef[1]);
      const resolved = getByPath(target, exactRef[2]);
      return resolved !== undefined ? resolved : value;
    }
    const exactPrev = /^\$prev\.(.+)$/.exec(value);
    if (exactPrev) {
      const resolved = getByPath(prevResult, exactPrev[1]);
      return resolved !== undefined ? resolved : value;
    }
    if (value.includes('${{')) {
      return value.replace(/\$\{\{\s*([A-Za-z0-9_-]+)\.([^}]+?)\s*\}\}/g, (full, id, pathExpr) => {
        const target = id === 'prev' ? prevResult : resultById.get(id);
        const resolved = getByPath(target, pathExpr.trim());
        if (resolved === undefined || resolved === null) return full;
        return typeof resolved === 'object' ? JSON.stringify(resolved) : String(resolved);
      });
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveArgs(item, resultById, prevResult, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const rv = resolveArgs(v, resultById, prevResult, depth + 1);
      if (k === '__proto__') {
        Object.defineProperty(out, k, { value: rv, writable: true, enumerable: true, configurable: true });
      } else {
        out[k] = rv;
      }
    }
    return out;
  }
  return value;
}

/*
 * Partition an ordered list of normalized actions into execution waves.
 * Consecutive parallel-safe read actions with no intra-wave dependencies run
 * in the same wave; writes/barriers and dependent actions start a new wave.
 */
function planWaves(rawActions) {
  const list = Array.isArray(rawActions) ? rawActions : [];
  const usedIds = new Set();
  const actions = [];
  for (let idx = 0; idx < list.length; idx++) {
    const a = list[idx];
    let id = a && a.id != null ? String(a.id) : ('a' + (idx + 1));
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(id + '_' + suffix)) suffix++;
      id = id + '_' + suffix;
    }
    usedIds.add(id);
    const tool = String((a && a.tool) || '');
    const args = (a && a.args && typeof a.args === 'object' && !Array.isArray(a.args)) ? a.args : {};
    const prevId = idx > 0 ? actions[idx - 1].id : null;
    const refs = extractReferencedIds(args, prevId);
    const explicitDeps = Array.isArray(a && a.dependsOn) ? a.dependsOn.map(String) : [];
    for (const d of explicitDeps) refs.add(d);
    const isCancelJob = tool === 'workspace.job' && String(args.action || '').toLowerCase() === 'cancel';
    const parallelSafe = PARALLEL_READ_TOOLS.has(tool) && !isCancelJob && (!a || a.sequential !== true);
    actions.push({
      index: idx,
      id,
      tool,
      args,
      note: a && a.note ? a.note : '',
      progress: a && a.progress ? a.progress : undefined,
      stopOnError: a && a.stopOnError === false ? false : true,
      deps: refs,
      parallelSafe,
    });
  }

  const waves = [];
  let curWave = [];
  let curWaveIds = new Set();

  const flush = () => {
    if (curWave.length) {
      waves.push(curWave);
      curWave = [];
      curWaveIds = new Set();
    }
  };

  for (const act of actions) {
    if (!act.parallelSafe) {
      flush();
      waves.push([act]);
      continue;
    }
    // Check if this action depends on anything inside the currently open parallel wave
    let dependsOnCurrentWave = false;
    for (const dep of act.deps) {
      if (curWaveIds.has(dep)) { dependsOnCurrentWave = true; break; }
    }
    if (dependsOnCurrentWave) flush();
    curWave.push(act);
    curWaveIds.add(act.id);
  }
  flush();
  return waves;
}

/*
 * Run a batch of actions using wave parallelism + variable piping.
 * `executor(resolvedAction, index)` returns `{ exit, output, durationMs, result, ... }`.
 */
async function safeInvoke(executor, resolvedAction, index) {
  try {
    const res = await executor(resolvedAction, index);
    return res || { exit: 1, output: 'empty executor response', durationMs: 0, result: { ok: false, error: 'empty executor response' } };
  } catch (err) {
    const msg = String((err && err.message) || err || 'action execution error');
    return { exit: 1, output: msg, durationMs: 0, result: { ok: false, error: msg } };
  }
}

function normalizedExit(res) {
  if (!res) return 1;
  if (typeof res.exit === 'number' && Number.isFinite(res.exit)) return res.exit;
  return res.result && res.result.ok === true ? 0 : 1;
}

async function executeActionsDag(rawActions, executor, options = {}) {
  const maxConcurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 6));
  const signal = options && options.signal ? options.signal : null;
  const waves = planWaves(rawActions);
  const resultById = new Map();
  const orderedResults = [];
  let prevResult = null;
  let aborted = false;
  let lastExit = 0;
  let firstAbortExit = null;
  let sumChildMs = 0;
  const wallStarted = Date.now();

  for (const wave of waves) {
    if (aborted || (signal && signal.aborted)) { aborted = true; break; }
    if (wave.length === 1) {
      const act = wave[0];
      const resolvedArgs = resolveArgs(act.args, resultById, prevResult);
      const res = await safeInvoke(executor, { ...act, args: resolvedArgs }, act.index);
      const itemExit = normalizedExit(res);
      const rawToolResult = res && res.result ? res.result : { ok: itemExit === 0, data: res };
      resultById.set(act.id, rawToolResult);
      prevResult = rawToolResult;
      orderedResults.push({ action: act, resolvedArgs, response: res });
      sumChildMs += (res && res.durationMs) || 0;
      lastExit = itemExit;
      if (itemExit !== 0 && act.stopOnError) {
        aborted = true;
        if (firstAbortExit === null) firstAbortExit = itemExit;
        break;
      }
    } else {
      // Parallel read wave with bounded concurrency, preserving exact input order
      const waveOut = new Array(wave.length);
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < wave.length) {
          if (signal && signal.aborted) break;
          const i = cursor++;
          const act = wave[i];
          const resolvedArgs = resolveArgs(act.args, resultById, prevResult);
          const res = await safeInvoke(executor, { ...act, args: resolvedArgs }, act.index);
          waveOut[i] = { action: act, resolvedArgs, response: res };
        }
      };
      const workers = Array.from({ length: Math.min(maxConcurrency, wave.length) }, () => runWorker());
      await Promise.all(workers);

      for (const item of waveOut) {
        if (!item) continue;
        const res = item.response;
        const itemExit = normalizedExit(res);
        const rawToolResult = res && res.result ? res.result : { ok: itemExit === 0, data: res };
        resultById.set(item.action.id, rawToolResult);
        prevResult = rawToolResult;
        orderedResults.push(item);
        sumChildMs += (res && res.durationMs) || 0;
        lastExit = itemExit;
        if (itemExit !== 0 && item.action.stopOnError) {
          aborted = true;
          if (firstAbortExit === null) firstAbortExit = itemExit;
        }
      }
    }
  }

  const wallMs = Date.now() - wallStarted;
  return {
    results: orderedResults,
    waves: waves.length,
    exit: firstAbortExit !== null ? firstAbortExit : lastExit,
    wallMs,
    sumChildMs,
    parallelSavedMs: Math.max(0, sumChildMs - wallMs),
    aborted,
  };
}

module.exports = {
  PARALLEL_READ_TOOLS,
  planWaves,
  resolveArgs,
  extractReferencedIds,
  executeActionsDag,
};
