#!/usr/bin/env node
'use strict';

/*
 * Comprehensive test suite for harness-core v5 supercharge upgrades:
 *   1. Inverted BM25F + regex literal trigram prefilter + hashline reads
 *   2. Multi-language Code Intelligence (JS/TS, Java, Python, Go, Rust),
 *      PageRank repo.map, repo.outline, Java call hierarchy
 *   3. 6-tier surgical patch-engine + self-healing unified diff + syntax check
 *      + near-miss diagnostics + dryRun + hashline verification
 *   4. Native streaming API provider (OpenAI / Anthropic Prompt Caching / Gemini),
 *      429 retry-after backoff, CircuitBreaker, and live agent.js E2E via HTTP SSE
 *   5. Parallel DAG action scheduler + $ref / $prev variable piping
 *   6. Zero-turn auto-orientation, output distillation, context-ledger read dedup
 *   7. Semantic loop guard (normalized stagnation, oscillation, edit thrash, search spiral)
 *   8. Targeted test filtering, revision caching, background job dedup,
 *      multi-language diagnostics & test failure parsers, checkpoint diff, policy fix
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const AGENT = path.join(ROOT, 'agent.js');

const repoSearch = require('../repo-search');
const repoTools = require('../repo-tools');
const codeIntel = require('../code-intel');
const patchEngine = require('../patch-engine');
const apiProvider = require('../api-provider');
const dagExecutor = require('../dag-executor');
const contextEngine = require('../context-engine');
const contextLedger = require('../context-ledger');
const loopGuard = require('../loop-guard');
const workspaceExec = require('../workspace-exec');
const checkpoints = require('../checkpoints');
const policy = require('../policy');

let failures = 0;
function check(name, actual, expected) {
  if (actual !== expected) {
    failures++;
    console.error('FAIL ' + name + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}
function includes(name, haystack, needle) {
  check(name, String(haystack || '').includes(needle), true);
}

function spawnAsync(cmd, args, opts) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, opts);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b) => { stdout += b.toString('utf8'); });
    child.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, opts.timeout || 30000);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-v5-'));
  try {
    process.env.HARNESS_EXECUTION_BACKEND = 'local';

    /* -------------------------------------- 1 & 2. Search + Multi-Lang Intel */
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'src', 'com', 'demo'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'py'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'go'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'rs', 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });

    fs.writeFileSync(path.join(repo, 'src', 'core.js'), [
      'export function computeScore(items) {',
      '  return items.reduce((a, b) => a + b, 0);',
      '}',
      'export class ScoreEngine {',
      '  evaluate(x) {',
      '    return computeScore(x);',
      '  }',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'app.js'), [
      "import { computeScore, ScoreEngine } from './core';",
      'export function runApp(list) {',
      '  const eng = new ScoreEngine();',
      '  return eng.evaluate(list) + computeScore(list);',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'src', 'com', 'demo', 'JsonReader.java'), [
      'package com.demo;',
      'public class JsonReader {',
      '  public String readToken(int offset) {',
      '    return parseScalar(offset);',
      '  }',
      '  private String parseScalar(int n) {',
      '    return "tok:" + n;',
      '  }',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'test', 'JsonReaderTest.java'), [
      'package com.demo;',
      'import com.demo.JsonReader;',
      'public class JsonReaderTest {',
      '  public void testRead() {',
      '    JsonReader r = new JsonReader();',
      '    r.readToken(1);',
      '  }',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'py', 'parser.py'), [
      'import os',
      'class TokenParser:',
      '    def parse_stream(self, data):',
      '        return data.strip()',
      '',
      'def helper_parse(x):',
      '    return x',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'go', 'worker.go'), [
      'package worker',
      'import "fmt"',
      'type Pool struct { Size int }',
      'func (p *Pool) Execute(id int) string {',
      '  return fmt.Sprint(id)',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(repo, 'rs', 'src', 'lib.rs'), [
      'pub struct Engine { pub count: usize }',
      'pub fn run_engine(e: &Engine) -> usize {',
      '  e.count',
      '}',
    ].join('\n'));

    git(['init', '-q'], repo);
    git(['config', 'user.email', 'v5@example.com'], repo);
    git(['config', 'user.name', 'V5'], repo);
    git(['add', '.'], repo);
    git(['commit', '-qm', 'base'], repo);

    // Regex literal extraction
    const lits = repoSearch.extractRegexLiterals('computeScore\\s*\\(');
    check('regex literal extraction', lits[0], 'computeScore');
    check('regex alternation safe empty', repoSearch.extractRegexLiterals('foo|bar').length, 0);

    const regexSearch = repoSearch.search(repo, { query: 'computeScore\\s*\\(', match: 'regex', limit: 10 });
    check('regex search ok', regexSearch.ok, true);
    check('regex search hits', regexSearch.data.hits.length >= 2, true);
    check('regex prefilter active', regexSearch.data.index && regexSearch.data.index.regexPrefilter, true);
    check('regex index.used stays false', regexSearch.data.index && regexSearch.data.index.used, false);

    // Hashline read
    const hRead = repoSearch.read(repo, { path: 'src/core.js', from: 1, to: 3, hashlines: true });
    check('hashlines ok', hRead.ok, true);
    check('hashlines format', /^1:[0-9a-f]{2}\|export function computeScore/.test(hRead.data.text), true);

    // Multi-language outline
    const javaOutline = repoTools.runTool(repo, 'repo.outline', { path: 'src/com/demo/JsonReader.java' });
    check('java outline ok', javaOutline.ok, true);
    check('java outline lang', javaOutline.data.language, 'java');
    check('java outline has readToken', javaOutline.data.symbols.some((s) => s.name === 'readToken'), true);

    const pyOutline = repoTools.runTool(repo, 'repo.outline', { path: 'py/parser.py' });
    check('python outline has parse_stream', pyOutline.data.symbols.some((s) => s.name === 'parse_stream'), true);

    const goOutline = repoTools.runTool(repo, 'repo.outline', { path: 'go/worker.go' });
    check('go outline has Execute', goOutline.data.symbols.some((s) => s.name === 'Execute'), true);

    const rsOutline = repoTools.runTool(repo, 'repo.outline', { path: 'rs/src/lib.rs' });
    check('rust outline has run_engine', rsOutline.data.symbols.some((s) => s.name === 'run_engine'), true);

    // PageRank repo.map
    const mapRes = repoTools.runTool(repo, 'repo.map', { query: 'ScoreEngine' });
    check('map ok', mapRes.ok, true);
    check('map has rankedFiles', Array.isArray(mapRes.data.rankedFiles) && mapRes.data.rankedFiles.length >= 3, true);
    check('map ranks core.js high', mapRes.data.rankedFiles.slice(0, 2).some((f) => f.path === 'src/core.js'), true);

    // Java call hierarchy!
    const javaLoc = repoTools.runTool(repo, 'repo.locate', { symbol: 'readToken' });
    check('java locate ok', javaLoc.ok, true);
    check('java locate caller in test', javaLoc.data.callers.some((c) => c.path === 'test/JsonReaderTest.java'), true);
    check('java locate callee parseScalar', javaLoc.data.callees.some((c) => c.symbol === 'parseScalar'), true);

    // Policy check for previously-missing repo.explore + new tools
    check('policy allows repo.explore', policy.decide({ mode: 'readonly', tool: 'repo.explore', workspace: repo }).decision, 'allow');
    check('policy allows repo.outline', policy.decide({ mode: 'readonly', tool: 'repo.outline', workspace: repo }).decision, 'allow');
    check('policy allows checkpoint.diff', policy.decide({ mode: 'readonly', tool: 'checkpoint.diff', workspace: repo }).decision, 'allow');

    /* -------------------------------------------- 3. Self-Healing Patch Engine */
    // Tier 2: CRLF normalization
    const crlfRes = patchEngine.applyFindReplace('line1\r\nline2\r\nline3\r\n', 'line2\nline3', 'LINE2\nLINE3');
    check('patch crlf strategy', crlfRes.strategy, 'eol');
    check('patch crlf preserves eol', crlfRes.content, 'line1\r\nLINE2\r\nLINE3\r\n');

    // Tier 3: trailing whitespace
    const trimRes = patchEngine.applyFindReplace('const x = 1;   \nconst y = 2;\n', 'const x = 1;\nconst y = 2;', 'const x = 9;\nconst y = 2;');
    check('patch trimmed strategy', trimRes.strategy, 'trimmed');
    includes('patch trimmed applied', trimRes.content, 'const x = 9;');

    // Tier 4: indentation-flexible + auto-reindent
    const indentSrc = 'function f() {\n    if (ok) {\n        return 1;\n    }\n}\n';
    const indentRes = patchEngine.applyFindReplace(indentSrc, 'if (ok) {\n    return 1;\n}', 'if (ok) {\n    return 42;\n}');
    check('patch indent strategy', indentRes.strategy, 'indent');
    includes('patch indent reindented', indentRes.content, '        return 42;');

    // Tier 6: anchor-bounded block match
    const anchorSrc = 'function run() {\n  const step1 = init();\n  const step2 = calc(step1);\n  const step3 = finish(step2);\n  return step3;\n}\n';
    const anchorFind = 'function run() {\n  const step1 = init();\n  const step2 = calc(step1 );\n  const step3 = finish(step2);\n  return step3;\n}';
    const anchorRes = patchEngine.applyFindReplace(anchorSrc, anchorFind, 'function run() {\n  return 0;\n}');
    check('patch anchor/ws applied', anchorRes.ok, true);

    // Near-miss actionable hints on failure
    const missRes = patchEngine.applyFindReplace(indentSrc, 'if (totallyDifferent) {\n  return 999;\n}', 'x');
    check('patch miss ok=false', missRes.ok, false);
    check('patch miss has hints', Array.isArray(missRes.hints) && missRes.hints.length >= 1, true);

    // Hashline verified range edit + dryRun + syntax check via repoTools
    const line1Hash = repoSearch.lineHash2('export function computeScore(items) {');
    const badHashEdit = repoTools.runTool(repo, 'repo.apply_patch', {
      changes: [{ path: 'src/core.js', from: 1, to: 1, startHash: '00', text: '// bad' }],
    });
    check('hashline mismatch rejected', badHashEdit.code, 'stale_revision');

    const dryEdit = repoTools.runTool(repo, 'repo.apply_patch', {
      dryRun: true,
      changes: [{ path: 'src/core.js', from: 1, to: 1, startHash: line1Hash, text: 'export function computeScore(nums) {' }],
    });
    check('dryRun ok', dryEdit.ok && dryEdit.data.dryRun, true);
    includes('dryRun preview', dryEdit.data.changes[0].preview, 'nums');
    includes('dryRun did not write', fs.readFileSync(path.join(repo, 'src', 'core.js'), 'utf8'), 'items');

    // Syntax check on broken JSON edit
    fs.writeFileSync(path.join(repo, 'data.json'), '{"a": 1}\n');
    const brokenJson = repoTools.runTool(repo, 'repo.apply_patch', {
      changes: [{ path: 'data.json', find: '{"a": 1}', replace: '{"a": }' }],
    });
    check('syntax error reported on patch', Array.isArray(brokenJson.data.syntaxErrors) && brokenJson.data.syntaxErrors.length === 1, true);
    repoTools.runTool(repo, 'repo.rollback', { journal: brokenJson.data.journal });

    // Self-healing unified diff with completely wrong hunk line numbers!
    const badHeaderDiff = [
      'diff --git a/src/core.js b/src/core.js',
      '--- a/src/core.js',
      '+++ b/src/core.js',
      '@@ -99,3 +99,3 @@',
      ' export class ScoreEngine {',
      '-  evaluate(x) {',
      '+  evaluate(values) {',
      '     return computeScore(x);',
      '',
    ].join('\n');
    const healedDiff = repoTools.runTool(repo, 'repo.apply_patch', { format: 'unified', diff: badHeaderDiff });
    check('self-healing unified diff ok', healedDiff.ok, true);
    includes('self-healing unified diff applied', fs.readFileSync(path.join(repo, 'src', 'core.js'), 'utf8'), 'evaluate(values)');
    repoTools.runTool(repo, 'repo.rollback', { journal: healedDiff.data.journal });

    /* ------------------------------------ 4. Native Streaming API Provider */
    let apiHits = 0;
    let sawCacheControl = false;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString('utf8'); });
      req.on('end', () => {
        apiHits++;
        if (req.url.includes('/chat/completions')) {
          // Simulate one transient 429 with Retry-After on first call
          if (apiHits === 1) {
            res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
            res.end(JSON.stringify({ error: { message: 'rate limit' } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '```bash\nDONE\n' } }] }) + '\n\n');
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'api streaming ok\n```' } }] }) + '\n\n');
          res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 80 } } }) + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        if (req.url.includes('/messages')) {
          const parsed = JSON.parse(body || '{}');
          if (Array.isArray(parsed.system) && parsed.system[0] && parsed.system[0].cache_control) {
            sawCacheControl = true;
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: ' + JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 120, cache_read_input_tokens: 90, cache_creation_input_tokens: 30 } } }) + '\n\n');
          res.write('data: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: '```bash\nDONE\nanthropic ok\n```' } }) + '\n\n');
          res.write('data: ' + JSON.stringify({ type: 'message_delta', usage: { output_tokens: 15 } }) + '\n\n');
          res.end();
          return;
        }
        if (req.url.includes(':streamGenerateContent')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: '```bash\nDONE\ngemini ok\n```' }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 } }) + '\n\n');
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const baseUrl = 'http://127.0.0.1:' + port + '/v1';

    try {
      const deltas = [];
      const oa = apiProvider.create({ model: 'openai/gpt-test', baseUrl, apiKey: 'test-key', maxRetries: 2 });
      const oaRes = await oa.send('hello', { onDelta: (d) => deltas.push(d.text) });
      check('openai retry+stream ok', !oaRes.error, true);
      check('openai retried 429', apiHits, 2);
      check('openai deltas streamed', deltas.length, 2);
      check('openai cacheRead parsed', oaRes.tokens.cacheRead, 80);

      const ant = apiProvider.create({ model: 'anthropic/claude-test', baseUrl, apiKey: 'test-key' });
      const antRes = await ant.send('hello');
      check('anthropic stream ok', !antRes.error, true);
      check('anthropic prompt cache header', sawCacheControl, true);
      check('anthropic cacheRead parsed', antRes.tokens.cacheRead, 90);

      const gem = apiProvider.create({ model: 'gemini/gemini-test', baseUrl: 'http://127.0.0.1:' + port + '/v1beta', apiKey: 'test-key' });
      const gemRes = await gem.send('hello');
      check('gemini stream ok', !gemRes.error, true);
      includes('gemini text', gemRes.text, 'gemini ok');

      // CircuitBreaker test
      const cb = new apiProvider.CircuitBreaker({ threshold: 2, cooldownMs: 5000 });
      cb.recordFailure('m1', 'provider_rate_limit', 1000);
      check('cb closed after 1', cb.isOpen('m1', 1100), false);
      cb.recordFailure('m1', 'provider_rate_limit', 1200);
      check('cb open after 2', cb.isOpen('m1', 1500), true);
      check('cb half-open after cooldown', cb.isOpen('m1', 7000), false);

      // Full agent.js E2E with --provider api!
      const apiHome = path.join(root, 'api-home');
      const e2e = await spawnAsync(process.execPath, [
        AGENT, '--provider', 'api', '--model', 'openai/gpt-test', '--api-base', baseUrl,
        '--api-key', 'test-key', '--workdir', repo, '--yolo', '--json', '--events',
        '--max-turns', '3', '--', 'smoke test native api',
      ], {
        cwd: ROOT,
        timeout: 30000,
        env: { ...process.env, HARNESS_HOME: apiHome },
      });
      const m = String(e2e.stdout || '').match(/^__HARNESS_RESULT__(\{.*\})$/m);
      const e2eRes = m ? JSON.parse(m[1]) : null;
      check('agent --provider api exit', e2e.status, 0);
      check('agent --provider api status', e2eRes && e2eRes.status, 'done');
      includes('agent --provider api delta event', e2e.stdout, '"type":"provider.delta"');
    } finally {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close();
    }

    /* ---------------------------- 5. Parallel DAG Scheduler + Variable Piping */
    let active = 0;
    let peak = 0;
    const dag = await dagExecutor.executeActionsDag([
      { id: 's1', tool: 'repo.search', args: { query: 'a' } },
      { id: 's2', tool: 'repo.search', args: { query: 'b' } },
      { id: 's3', tool: 'repo.read', args: { path: 'src/core.js' } },
      { id: 'dep', tool: 'repo.outline', args: { path: '$ref:s1.data.topPath' } },
      { id: 'write', tool: 'repo.apply_patch', args: { path: '${{dep.data.resolved}}' } },
    ], async (act) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 35));
      active--;
      if (act.id === 's1') return { exit: 0, durationMs: 35, result: { ok: true, data: { topPath: 'src/app.js' } } };
      if (act.id === 'dep') return { exit: 0, durationMs: 35, result: { ok: true, data: { resolved: act.args.path } } };
      return { exit: 0, durationMs: 35, result: { ok: true, data: { received: act.args } } };
    }, { concurrency: 6 });
    check('dag parallel peak >= 3', peak >= 3, true);
    check('dag waves count', dag.waves, 3);
    check('dag $ref piped', dag.results[3].resolvedArgs.path, 'src/app.js');
    check('dag ${{}} template piped', dag.results[4].resolvedArgs.path, 'src/app.js');
    check('dag saved parallel ms', dag.parallelSavedMs > 20, true);

    /* --------------------- 6. Auto-Orientation, Distillation & Read Dedup */
    const orientCode = contextEngine.buildAutoOrientation(repo, 'Fix bug in JsonReader.readToken');
    includes('auto-orientation finds JsonReader.java', orientCode, 'JsonReader.java');
    includes('auto-orientation finds JsonReaderTest.java', orientCode, 'JsonReaderTest.java');
    const orientTrivial = contextEngine.buildAutoOrientation(repo, 'run pwd and echo ok');
    check('auto-orientation empty for trivial goal', orientTrivial, '');

    const noisyMaven = [
      ...Array.from({ length: 80 }, (_, i) => '[INFO] Downloading from central: https://repo/pkg-' + i + '.jar'),
      '[ERROR] src/com/demo/JsonReader.java:[3,10] cannot find symbol',
      'java.lang.AssertionError: expected:<5> but was:<4>',
      '[INFO] BUILD FAILURE',
    ].join('\n');
    const distilled = contextEngine.distillCommandOutput(noisyMaven, { exit: 1 });
    check('distiller saved chars', distilled.savedChars > 1500, true);
    includes('distiller preserves error', distilled.text, 'cannot find symbol');
    check('distiller extracts anchor', distilled.errorAnchors.some((a) => a.path.includes('JsonReader.java') && a.line === 3), true);

    const ledgerState = { context: contextLedger.create() };
    contextLedger.recordReadRange(ledgerState, 'src/core.js', 1, 20, 'sha256:abc', 1, 400);
    const cachedRead = contextLedger.findCachedRead(ledgerState, 'src/core.js', 1, 20, 'sha256:abc');
    check('read dedup cache hit', cachedRead && cachedRead.turn, 1);
    contextLedger.invalidate(ledgerState, ['src/core.js']);
    check('read dedup invalidated on edit', contextLedger.findCachedRead(ledgerState, 'src/core.js', 1, 20, 'sha256:abc'), null);

    /* -------------------------------------------------- 7. Semantic Loop Guard */
    const lgState = {};
    loopGuard.recordTurn(lgState, { exit: 1, body: 'FAIL at 2026-12-06T00:01:00Z in 112ms: AssertionError' });
    loopGuard.recordTurn(lgState, { exit: 1, body: 'FAIL at 2026-12-06T00:02:00Z in 389ms: AssertionError' });
    const lg3 = loopGuard.recordTurn(lgState, { exit: 1, body: 'FAIL at 2026-12-06T00:03:00Z in 94ms: AssertionError' });
    check('loop guard detects timing-normalized stagnation', lg3.stuck && lg3.kind === 'stagnation', true);

    const oscState = {};
    loopGuard.recordTurn(oscState, { exit: 1, body: 'Error A' });
    loopGuard.recordTurn(oscState, { exit: 1, body: 'Error B' });
    loopGuard.recordTurn(oscState, { exit: 1, body: 'Error A' });
    const osc = loopGuard.recordTurn(oscState, { exit: 1, body: 'Error B' });
    check('loop guard detects A-B-A-B oscillation', osc.stuck && osc.kind === 'oscillation', true);

    const thrashState = {};
    loopGuard.recordTurn(thrashState, { exit: 1, body: 'e1', editedPaths: ['src/core.js'] });
    loopGuard.recordTurn(thrashState, { exit: 1, body: 'e2', editedPaths: ['src/core.js'] });
    const thrash = loopGuard.recordTurn(thrashState, { exit: 1, body: 'e3', editedPaths: ['src/core.js'], latestCheckpointId: 'cp-test1' });
    check('loop guard detects edit thrash', thrash.stuck && thrash.kind === 'edit_thrash', true);
    includes('loop guard cites checkpoint', thrash.advice, 'cp-test1');

    /* --------- 8. Test Filter, Revision Cache, Multi-Lang Parsers & CP Diff */
    const rsDiag = workspaceExec.parseDiagnostics(repo, 'error[E0308]: mismatched types\n  --> rs/src/lib.rs:2:3\n');
    check('rust diagnostic parsed', rsDiag.length === 1 && rsDiag[0].file === 'rs/src/lib.rs' && rsDiag[0].line === 2, true);
    const goDiag = workspaceExec.parseDiagnostics(repo, 'go/worker.go:5:10: undefined: foo\n');
    check('go diagnostic parsed', goDiag.length === 1 && goDiag[0].file === 'go/worker.go', true);
    const pyDiag = workspaceExec.parseDiagnostics(repo, 'File "py/parser.py", line 4\n    return\nSyntaxError: bad syntax\n');
    check('python diagnostic parsed', pyDiag.length === 1 && pyDiag[0].file === 'py/parser.py', true);

    const multiFail = workspaceExec.parseTestFailures([
      'FAIL src/app.test.ts',
      'FAILED py/test_parser.py::test_stream',
      '--- FAIL: TestPool',
      'test run_engine ... FAILED',
    ].join('\n'));
    check('multi-lang test failures parsed', multiFail.length, 4);

    // Revision cache on workspace.test
    workspaceExec.clearExecCache();
    const cmd = process.execPath + ' -e "setTimeout(() => process.exit(0), 60)"';
    const t1 = await workspaceExec.runTest(repo, { command: cmd, timeoutMs: 5000 });
    check('test cold not cached', !t1.data.cached, true);
    const t2 = await workspaceExec.runTest(repo, { command: cmd, timeoutMs: 5000 });
    check('test warm cached', t2.data.cached, true);
    check('test warm instant', t2.data.durationMs, 0);

    // Background job dedup
    const slowCmd = process.execPath + ' -e "setTimeout(() => process.exit(0), 400)"';
    const j1 = workspaceExec.startTestJob(repo, { command: slowCmd, timeoutMs: 5000 });
    const j2 = workspaceExec.startTestJob(repo, { command: slowCmd, timeoutMs: 5000 });
    check('bg job dedup same id', j1.data.jobId === j2.data.jobId && j2.data.reused === true, true);
    await workspaceExec.waitJob(j1.data.jobId, 5000);

    // Checkpoint diff
    const cp = checkpoints.create(repo, 'v5 test', ['src/core.js']);
    fs.appendFileSync(path.join(repo, 'src', 'core.js'), '\n// added line\n');
    const cpDiff = checkpoints.diff(repo, cp.data.id);
    check('checkpoint diff detects change', cpDiff.ok && cpDiff.data.changed.length === 1 && cpDiff.data.changed[0].deltaLines > 0, true);
    checkpoints.restore(repo, cp.data.id);

    // CLI --outline and --map
    const cliOutline = spawnSync(process.execPath, [AGENT, '--outline', 'src/core.js', '--workdir', repo], { cwd: ROOT, encoding: 'utf8' });
    check('cli --outline exit', cliOutline.status, 0);
    includes('cli --outline symbol', cliOutline.stdout, 'ScoreEngine');

    const cliMap = spawnSync(process.execPath, [AGENT, '--map', 'ScoreEngine', '--workdir', repo], { cwd: ROOT, encoding: 'utf8' });
    check('cli --map exit', cliMap.status, 0);
    includes('cli --map rankedFiles', cliMap.stdout, 'rankedFiles');

    if (failures) {
      console.error('\nV5 SUPERCHARGE FAILED: ' + failures + ' assertion(s)');
      process.exitCode = 1;
    } else {
      console.log('V5 SUPERCHARGE OK - inverted BM25, multi-lang intel, 6-tier patch, native streaming API, parallel DAG, distillation, loop guard, exec cache');
    }
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exitCode = 1;
});
