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

function getByPath(obj, dotPath) {
  const parts = String(dotPath || '').split('.').filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur == null) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(part)) {
      cur = cur[Number(part)];
    } else if (typeof cur === 'object') {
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
function extractReferencedIds(value, prevId, out = new Set()) {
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
    for (const item of value) extractReferencedIds(item, prevId, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) extractReferencedIds(v, prevId, out);
  }
  return out;
}

/*
 * Resolve `$ref:id.field`, `$prev.field`, and `${{id.field}}` placeholders
 * against completed action results (`resultById`).
 */
function resolveArgs(value, resultById, prevResult) {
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
    return value.map((item) => resolveArgs(item, resultById, prevResult));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveArgs(v, resultById, prevResult);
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
  const actions = rawActions.map((a, idx) => {
    const id = a && a.id != null ? String(a.id) : ('a' + (idx + 1));
    const tool = String((a && a.tool) || '');
    const args = (a && a.args && typeof a.args === 'object' && !Array.isArray(a.args)) ? a.args : {};
    const prevId = idx > 0 ? (rawActions[idx - 1] && rawActions[idx - 1].id != null ? String(rawActions[idx - 1].id) : ('a' + idx)) : null;
    const refs = extractReferencedIds(args, prevId);
    const explicitDeps = Array.isArray(a && a.dependsOn) ? a.dependsOn.map(String) : [];
    for (const d of explicitDeps) refs.add(d);
    const parallelSafe = PARALLEL_READ_TOOLS.has(tool) && a.sequential !== true;
    return {
      index: idx,
      id,
      tool,
      args,
      note: a && a.note ? a.note : '',
      progress: a && a.progress ? a.progress : undefined,
      stopOnError: a && a.stopOnError === false ? false : true,
      deps: refs,
      parallelSafe,
    };
  });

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
async function executeActionsDag(rawActions, executor, options = {}) {
  const maxConcurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 6));
  const waves = planWaves(rawActions);
  const resultById = new Map();
  const orderedResults = [];
  let prevResult = null;
  let aborted = false;
  let lastExit = 0;
  let sumChildMs = 0;
  const wallStarted = Date.now();

  for (const wave of waves) {
    if (aborted) break;
    if (wave.length === 1) {
      const act = wave[0];
      const resolvedArgs = resolveArgs(act.args, resultById, prevResult);
      const res = await executor({ ...act, args: resolvedArgs }, act.index);
      const rawToolResult = res && res.result ? res.result : { ok: res && res.exit === 0, data: res };
      resultById.set(act.id, rawToolResult);
      prevResult = rawToolResult;
      orderedResults.push({ action: act, resolvedArgs, response: res });
      sumChildMs += (res && res.durationMs) || 0;
      lastExit = res ? res.exit : 1;
      if (lastExit !== 0 && act.stopOnError) {
        aborted = true;
        break;
      }
    } else {
      // Parallel read wave with bounded concurrency, preserving exact input order
      const waveOut = new Array(wave.length);
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < wave.length) {
          const i = cursor++;
          const act = wave[i];
          const resolvedArgs = resolveArgs(act.args, resultById, prevResult);
          const res = await executor({ ...act, args: resolvedArgs }, act.index);
          waveOut[i] = { action: act, resolvedArgs, response: res };
        }
      };
      const workers = Array.from({ length: Math.min(maxConcurrency, wave.length) }, () => runWorker());
      await Promise.all(workers);

      for (const item of waveOut) {
        const res = item.response;
        const rawToolResult = res && res.result ? res.result : { ok: res && res.exit === 0, data: res };
        resultById.set(item.action.id, rawToolResult);
        prevResult = rawToolResult;
        orderedResults.push(item);
        sumChildMs += (res && res.durationMs) || 0;
        lastExit = res ? res.exit : 1;
        if (lastExit !== 0 && item.action.stopOnError) {
          aborted = true;
        }
      }
    }
  }

  const wallMs = Date.now() - wallStarted;
  return {
    results: orderedResults,
    waves: waves.length,
    exit: lastExit,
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
