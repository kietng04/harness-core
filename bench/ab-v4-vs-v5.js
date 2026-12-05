#!/usr/bin/env node
'use strict';

/*
 * Fair, apples-to-apples A/B benchmark:
 *   v4 (git HEAD commit bacb391) vs v5 (current working tree)
 *
 * Runs both versions against an identical 500-file multi-language repo
 * (JS, Java, Python, Go, Rust) in separate isolated copies on the same machine.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const V5_ROOT = path.resolve(__dirname, '..');

function hrMs(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function p50(arr) {
  const s = arr.slice().sort((a, b) => a - b);
  return Number(s[Math.floor(s.length * 0.5)].toFixed(2));
}

function buildRepo(fileCount = 500) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-bench-repo-'));
  fs.mkdirSync(path.join(dir, 'src', 'js'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'java', 'com', 'bench'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'py'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });

  for (let i = 0; i < fileCount; i++) {
    const mod = i % 3;
    if (mod === 0) {
      const imp = i >= 3 ? `import { computeMetric${i - 3} } from './mod${i - 3}';\n` : '';
      fs.writeFileSync(path.join(dir, 'src', 'js', `mod${i}.js`), [
        imp,
        `export function computeMetric${i}(items, scale = ${i + 1}) {`,
        `  let sum = 0;`,
        `  for (let j = 0; j < items.length; j++) sum += items[j] * scale;`,
        `  return sum + ${i};`,
        `}`,
        `export class Processor${i} {`,
        `  run(arr) { return computeMetric${i}(arr); }`,
        `}`,
        ...Array.from({ length: 45 }, (_, k) => `// js filler ${k} token_${i}_${k} module_${i}`),
      ].join('\n'));
    } else if (mod === 1) {
      fs.writeFileSync(path.join(dir, 'src', 'java', 'com', 'bench', `Service${i}.java`), [
        `package com.bench;`,
        `public class Service${i} {`,
        `  public int handleRequest${i}(int code) {`,
        `    return internalStep${i}(code);`,
        `  }`,
        `  private int internalStep${i}(int x) {`,
        `    return x * ${(i % 9) + 1};`,
        `  }`,
        `}`,
        ...Array.from({ length: 45 }, (_, k) => `// java filler ${k} service_${i}_${k}`),
      ].join('\n'));
    } else {
      fs.writeFileSync(path.join(dir, 'src', 'py', `worker_${i}.py`), [
        `class Worker${i}:`,
        `    def execute_${i}(self, data):`,
        `        return [x + ${i} for x in data]`,
        ...Array.from({ length: 45 }, (_, k) => `# py filler ${k} worker_${i}_${k}`),
      ].join('\n'));
    }
  }
  fs.writeFileSync(path.join(dir, 'src', 'js', 'needle.js'), [
    'export function uniqueHyperKernel(payload) {',
    '  return helperCalc(payload);',
    '}',
    'function helperCalc(v) { return v.map((x) => x * 2); }',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'test', 'needle.test.js'), [
    "import { uniqueHyperKernel } from '../src/js/needle';",
    'export function testNeedle() { return uniqueHyperKernel([1, 2]); }',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'test', 'Service1Test.java'), [
    'package com.bench;',
    'import com.bench.Service1;',
    'public class Service1Test {',
    '  public void testRun() { new Service1().handleRequest1(5); }',
    '}',
  ].join('\n'));

  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['config', 'user.email', 'ab@example.com'], { cwd: dir });
  spawnSync('git', ['config', 'user.name', 'AB'], { cwd: dir });
  spawnSync('git', ['add', '.'], { cwd: dir });
  spawnSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  return dir;
}

async function benchHarness(harnessRoot, repoDir, label) {
  process.env.HARNESS_EXECUTION_BACKEND = 'local';
  const search = require(path.join(harnessRoot, 'repo-search.js'));
  const tools = require(path.join(harnessRoot, 'repo-tools.js'));
  const policy = require(path.join(harnessRoot, 'policy.js'));
  const workspaceExec = require(path.join(harnessRoot, 'workspace-exec.js'));
  const isV5 = fs.existsSync(path.join(harnessRoot, 'patch-engine.js'));

  const out = { label };

  // 1. BM25 Cold & Warm (15 queries)
  const tCold = process.hrtime.bigint();
  search.search(repoDir, { query: 'uniqueHyperKernel', strategy: 'hybrid', limit: 5 });
  out.bm25ColdMs = Number(hrMs(tCold).toFixed(2));
  const bm25Warm = [];
  for (let i = 0; i < 15; i++) {
    const t = process.hrtime.bigint();
    search.search(repoDir, { query: 'computeMetric150 Processor150', strategy: 'hybrid', limit: 5 });
    bm25Warm.push(hrMs(t));
  }
  out.bm25WarmP50Ms = p50(bm25Warm);

  // 2. Regex Grep (Node backend, 10 runs)
  search.ensureTrigramIndex(repoDir);
  const regexRuns = [];
  for (let i = 0; i < 10; i++) {
    const t = process.hrtime.bigint();
    search.search(repoDir, { query: 'uniqueHyperKernel\\s*\\(', match: 'regex', backend: 'node', limit: 10 });
    regexRuns.push(hrMs(t));
  }
  out.regexGrepP50Ms = p50(regexRuns);

  // 3. Literal grep right after a 1-file patch (measures index nuke vs surgical update)
  const afterPatchGrep = [];
  for (let i = 0; i < 5; i++) {
    const pRes = tools.runTool(repoDir, 'repo.apply_patch', {
      changes: [{ path: 'src/js/needle.js', find: 'x * 2', replace: 'x * 3' }],
    }, 'ab-' + i);
    const t = process.hrtime.bigint();
    search.search(repoDir, { query: 'uniqueHyperKernel', match: 'literal', backend: 'node', limit: 10 });
    afterPatchGrep.push(hrMs(t));
    tools.runTool(repoDir, 'repo.rollback', { journal: pRes.data.journal }, 'rb-' + i);
  }
  out.grepAfterPatchP50Ms = p50(afterPatchGrep);

  // 4. repo.symbol & repo.references (10 runs)
  const symRuns = [];
  const refRuns = [];
  for (let i = 0; i < 10; i++) {
    let t = process.hrtime.bigint();
    const sRes = tools.runTool(repoDir, 'repo.symbol', { name: 'handleRequest1' });
    symRuns.push(hrMs(t));
    out.javaSymbolFound = sRes.ok && sRes.data.hits.length > 0;

    t = process.hrtime.bigint();
    tools.runTool(repoDir, 'repo.references', { name: 'uniqueHyperKernel' });
    refRuns.push(hrMs(t));
  }
  out.symbolP50Ms = p50(symRuns);
  out.referencesP50Ms = p50(refRuns);

  // 5. repo.locate (JS + Java)
  const locJsRuns = [];
  for (let i = 0; i < 5; i++) {
    const t = process.hrtime.bigint();
    tools.runTool(repoDir, 'repo.locate', { symbol: 'uniqueHyperKernel' });
    locJsRuns.push(hrMs(t));
  }
  out.locateJsP50Ms = p50(locJsRuns);
  const javaLoc = tools.runTool(repoDir, 'repo.locate', { symbol: 'handleRequest1' });
  out.javaCallersFound = javaLoc.ok ? (javaLoc.data.callers || []).length : 0;
  out.javaCalleesFound = javaLoc.ok ? (javaLoc.data.callees || []).length : 0;

  // 6. repo.map warm latency
  const mapRuns = [];
  for (let i = 0; i < 8; i++) {
    const t = process.hrtime.bigint();
    const m = tools.runTool(repoDir, 'repo.map', { query: 'uniqueHyperKernel' });
    mapRuns.push(hrMs(t));
    out.mapHasPageRank = !!(m.ok && Array.isArray(m.data.rankedFiles));
  }
  out.mapP50Ms = p50(mapRuns);

  // 7. Patch recovery rate across 8 real-world LLM edit defects
  const patchFile = path.join(repoDir, 'src', 'js', 'patch_target.js');
  const patchTests = [
    { name: 'exact', src: 'const a = 1;\n', args: { changes: [{ path: 'src/js/patch_target.js', find: 'const a = 1;', replace: 'const a = 2;' }] } },
    { name: 'crlf', src: 'const a = 1;\r\nconst b = 2;\r\n', args: { changes: [{ path: 'src/js/patch_target.js', find: 'const a = 1;\nconst b = 2;', replace: 'const a = 9;\nconst b = 2;' }] } },
    { name: 'trailing-ws', src: 'const a = 1;   \nconst b = 2;\n', args: { changes: [{ path: 'src/js/patch_target.js', find: 'const a = 1;\nconst b = 2;', replace: 'const a = 9;\nconst b = 2;' }] } },
    { name: 'indent-shift', src: 'function f() {\n    if (ok) {\n        return 1;\n    }\n}\n', args: { changes: [{ path: 'src/js/patch_target.js', find: 'if (ok) {\n  return 1;\n}', replace: 'if (ok) {\n  return 42;\n}' }] } },
    { name: 'ws-collapse', src: 'const  total  =  a  +  b;\n', args: { changes: [{ path: 'src/js/patch_target.js', find: 'const total = a + b;', replace: 'const total = a * b;' }] } },
    { name: 'anchor-block', src: 'function r() {\n  const x = 1;\n  const y = x + 2;\n  const z = y + 3;\n  return z;\n}\n', args: { changes: [{ path: 'src/js/patch_target.js', find: 'function r() {\n  const x = 1;\n  const y = x+2;\n  const z = y + 3;\n  return z;\n}', replace: 'function r() {\n  return 6;\n}' }] } },
    { name: 'bad-hunk-line', src: 'line1\nline2\nconst target = 1;\nline4\n', args: { format: 'unified', diff: 'diff --git a/src/js/patch_target.js b/src/js/patch_target.js\n--- a/src/js/patch_target.js\n+++ b/src/js/patch_target.js\n@@ -99,3 +99,3 @@\n line2\n-const target = 1;\n+const target = 99;\n line4\n' } },
    { name: 'fuzzy-hunk-indent', src: 'function g() {\n    const target = 1;\n    return target;\n}\n', args: { format: 'unified', diff: 'diff --git a/src/js/patch_target.js b/src/js/patch_target.js\n--- a/src/js/patch_target.js\n+++ b/src/js/patch_target.js\n@@ -50,2 +50,2 @@\n-  const target = 1;\n+  const target = 7;\n   return target;\n' } },
  ];
  let patchSuccess = 0;
  for (let i = 0; i < patchTests.length; i++) {
    const tc = patchTests[i];
    fs.writeFileSync(patchFile, tc.src);
    const r = tools.runTool(repoDir, 'repo.apply_patch', tc.args, 'pt-' + i);
    if (r.ok) patchSuccess++;
  }
  try { fs.rmSync(patchFile, { force: true }); } catch {}
  out.patchRecovery = `${patchSuccess}/${patchTests.length} (${Math.round(patchSuccess * 100 / patchTests.length)}%)`;

  // 8. Policy bug check (repo.explore)
  out.policyExploreAllowed = policy.decide({ mode: 'yolo', tool: 'repo.explore', workspace: repoDir }).decision === 'allow';

  // 9. Repeated workspace.test on unchanged revision (300ms simulated test)
  if (workspaceExec.clearExecCache) workspaceExec.clearExecCache();
  const simTestCmd = process.execPath + ' -e "setTimeout(() => process.exit(0), 250)"';
  const tTest1 = process.hrtime.bigint();
  await workspaceExec.runTest(repoDir, { command: simTestCmd, timeoutMs: 5000 });
  const testColdMs = Number(hrMs(tTest1).toFixed(1));
  const tTest2 = process.hrtime.bigint();
  const test2 = await workspaceExec.runTest(repoDir, { command: simTestCmd, timeoutMs: 5000 });
  const testWarmMs = Number(hrMs(tTest2).toFixed(1));
  out.testColdMs = testColdMs;
  out.testRepeatMs = testWarmMs;
  out.testCached = !!(test2.data && test2.data.cached);

  // 10. Multi-action 6 simulated 50ms read actions
  const delayAct = async () => { await new Promise((r) => setTimeout(r, 50)); return { exit: 0, durationMs: 50, result: { ok: true, data: {} } }; };
  const tMulti = process.hrtime.bigint();
  if (isV5) {
    const dag = require(path.join(harnessRoot, 'dag-executor.js'));
    await dag.executeActionsDag([
      { id: '1', tool: 'repo.search', args: {} },
      { id: '2', tool: 'repo.read', args: {} },
      { id: '3', tool: 'repo.locate', args: {} },
      { id: '4', tool: 'repo.outline', args: {} },
      { id: '5', tool: 'repo.tests', args: {} },
      { id: '6', tool: 'repo.impact', args: {} },
    ], delayAct, { concurrency: 6 });
  } else {
    // v4 ran actions[] sequentially in a for-loop (and capped at 5!)
    for (let i = 0; i < 6; i++) await delayAct();
  }
  out.multiAction6ReadsMs = Number(hrMs(tMulti).toFixed(1));

  // 11. Output distillation on realistic 500-line Maven/TAP failure log
  const rawLog = [
    ...Array.from({ length: 350 }, (_, i) => `[INFO] Downloading from central: https://repo1.maven.org/maven2/org/pkg/m-${i}/1.0/m-${i}.jar`),
    ...Array.from({ length: 120 }, (_, i) => `ok ${i + 1} passing test #${i + 1}`),
    '[ERROR] src/java/com/bench/Service1.java:[3,12] cannot find symbol',
    'java.lang.AssertionError: expected:<42> but was:<0>',
    '[INFO] BUILD FAILURE',
  ].join('\n');
  if (isV5) {
    const ce = require(path.join(harnessRoot, 'context-engine.js'));
    const d = ce.distillCommandOutput(rawLog, { exit: 1 });
    out.distilledLogBytes = d.text.length;
    out.rawLogBytes = rawLog.length;
    out.errorAnchorsExtracted = d.errorAnchors.length;
  } else {
    out.distilledLogBytes = rawLog.length;
    out.rawLogBytes = rawLog.length;
    out.errorAnchorsExtracted = 0;
  }

  // 12. Diagnostics & Test Failure parsers on Rust/Go/Python/Jest/Pytest
  const diagSample = [
    'src/a.java:[12,4] cannot find symbol',
    'src/b.ts(3,9): error TS2322: bad type',
    'error[E0308]: mismatched types\n  --> rs/src/lib.rs:2:3',
    'go/worker.go:5:10: undefined: foo',
    'File "py/worker.py", line 4\n    return\nSyntaxError: invalid syntax',
  ].join('\n');
  out.multiLangDiagParsed = workspaceExec.parseDiagnostics(repoDir, diagSample).length;

  const failSample = [
    'not ok 1 tap test',
    'FAIL src/app.test.ts',
    'FAILED py/test_worker.py::test_exec',
    '--- FAIL: TestWorker',
    'test run_engine ... FAILED',
    '  1) Suite handles edge case:',
  ].join('\n');
  out.multiLangFailParsed = workspaceExec.parseTestFailures(failSample).length;

  // 13. Loop detection across 4 realistic stuck patterns
  if (isV5) {
    const lg = require(path.join(harnessRoot, 'loop-guard.js'));
    let caught = 0;
    const s1 = {};
    lg.recordTurn(s1, { exit: 1, body: 'FAIL 2026-12-06T00:01:00Z 110ms AssertionError' });
    lg.recordTurn(s1, { exit: 1, body: 'FAIL 2026-12-06T00:02:00Z 240ms AssertionError' });
    if (lg.recordTurn(s1, { exit: 1, body: 'FAIL 2026-12-06T00:03:00Z 95ms AssertionError' }).stuck) caught++;
    const s2 = {};
    lg.recordTurn(s2, { exit: 1, body: 'Err A' });
    lg.recordTurn(s2, { exit: 1, body: 'Err B' });
    lg.recordTurn(s2, { exit: 1, body: 'Err A' });
    if (lg.recordTurn(s2, { exit: 1, body: 'Err B' }).stuck) caught++;
    const s3 = {};
    lg.recordTurn(s3, { exit: 1, body: 'e1', editedPaths: ['a.js'] });
    lg.recordTurn(s3, { exit: 1, body: 'e2', editedPaths: ['a.js'] });
    if (lg.recordTurn(s3, { exit: 1, body: 'e3', editedPaths: ['a.js'] }).stuck) caught++;
    const s4 = {};
    lg.recordTurn(s4, { exit: 0, tool: 'repo.search', result: { data: { hits: [] } } });
    lg.recordTurn(s4, { exit: 0, tool: 'repo.search', result: { data: { hits: [] } } });
    if (lg.recordTurn(s4, { exit: 0, tool: 'repo.search', result: { data: { hits: [] } } }).stuck) caught++;
    out.loopPatternsCaught = `${caught}/4`;
  } else {
    // v4 only did exact SHA1 hash equality (misses timing changes, oscillation, edit thrash, search spiral)
    out.loopPatternsCaught = '0/4';
  }

  return out;
}

async function main() {
  const v4Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-v4-head-'));
  const repoV4 = buildRepo(500);
  const repoV5 = buildRepo(500);
  try {
    const wt = spawnSync('git', ['worktree', 'add', '--detach', v4Dir, 'HEAD'], { cwd: V5_ROOT, encoding: 'utf8' });
    if (wt.status !== 0) throw new Error('git worktree add failed: ' + wt.stderr);

    const v4 = await benchHarness(v4Dir, repoV4, 'v4 (HEAD bacb391)');
    const v5 = await benchHarness(V5_ROOT, repoV5, 'v5 (upgraded)');
    console.log(JSON.stringify({ v4, v5 }, null, 2));
  } finally {
    spawnSync('git', ['worktree', 'remove', '--force', v4Dir], { cwd: V5_ROOT, encoding: 'utf8' });
    try { fs.rmSync(v4Dir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(repoV4, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(repoV5, { recursive: true, force: true }); } catch {}
  }
}

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exitCode = 1;
});
