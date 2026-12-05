#!/usr/bin/env node
'use strict';

/*
 * Comprehensive v6 HYPER-ENGINE Verification Suite:
 *   1. Lazy-load Playwright CLI fast startup
 *   2. Fast ASCII tokenizer parity + HCT3 binary trigram + nanosecond walk reactivity
 *   3. Warm Persistent Index Daemon (`index-daemon.js`) + fs.watch live invalidation
 *   4. Hybrid Semantic + Engineering Concept Graph + RRF search (`semantic-index.js`)
 *   5. Symbol-level patching (`{ symbol, replace }`) + Multi-file atomic transactions
 *      (in-memory zero-write rejection on syntax error + auto-rollback on verify fail)
 *   6. Zero-dep Persistent LSP Client (`lsp-client.js`) over real stdio JSON-RPC mock LSP
 *   7. Native Tool Calling (OpenAI / Anthropic 3-point KV cache + thinking / Gemini)
 *      + SSE Speculative Tool Prefetch overlapping LLM decode with tool I/O
 *   8. Prefix-Stable Prompt Split + Adaptive Reasoning Router
 *   9. Persistent Shell Session (`shell-session.js`) state retention + timeout respawn
 *  10. Verifier-Guided Best-of-N Parallel Patch Racer (`subagents.raceSubagents`)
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
const patchEngine = require('../patch-engine');
const indexDaemon = require('../index-daemon');
const semanticIndex = require('../semantic-index');
const lspClient = require('../lsp-client');
const apiProvider = require('../api-provider');
const contextEngine = require('../context-engine');
const shellSession = require('../shell-session');
const subagents = require('../subagents');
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-v6-'));
  let daemonHandle = null;
  let shell = null;
  let sseServer = null;

  try {
    process.env.HARNESS_EXECUTION_BACKEND = 'local';

    /* ------------------------------------------- 1. Lazy Playwright Startup */
    const bootRepo = path.join(root, 'boot');
    fs.mkdirSync(bootRepo, { recursive: true });
    fs.writeFileSync(path.join(bootRepo, 'app.js'), 'export function main() { return 1; }\n');
    const tBoot = Date.now();
    const cliMap = spawnSync(process.execPath, [AGENT, '--workdir', bootRepo, '--map'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15000,
    });
    const bootMs = Date.now() - tBoot;
    check('lazy cli map exit', cliMap.status, 0);
    includes('lazy cli map output', cliMap.stdout, 'rankedFiles');
    check('lazy cli fast (<2500ms)', bootMs < 2500, true);
    console.log('  cli --map cold boot=' + bootMs + 'ms');

    /* ------------------- 2. ASCII Fast Tokenizer + HCT3 Binary Trigram + Walk */
    const sampleAscii = 'export async function handleXMLHttpRequest(user_id, retryCount) { return parseToken_v2(); }';
    const toks = repoSearch.tokenize(sampleAscii);
    check('ascii tok camel', toks.includes('retry') && toks.includes('count'), true);
    check('ascii tok acronym', toks.includes('xml') && toks.includes('http'), true);
    check('ascii tok snake', toks.includes('user_id') && toks.includes('user'), true);

    const searchRepo = path.join(root, 'search-repo');
    fs.mkdirSync(path.join(searchRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(searchRepo, 'src', 'a.js'), 'export const alphaToken = 123;\n');
    const triRes = repoSearch.ensureTrigramIndex(searchRepo);
    check('hct3 ensure ok', triRes.complete, true);
    const triRaw = fs.readFileSync(repoSearch.trigramPath(searchRepo));
    check('hct3 magic header', triRaw.subarray(0, 4).toString('ascii'), 'HCT3');
    repoSearch.resetTrigramCache();
    const g1 = repoSearch.search(searchRepo, { query: 'alphaToken', match: 'literal', limit: 5 });
    check('hct3 reload hit', g1.ok && g1.data.hits.length === 1, true);
    // Walk reactivity on synchronous add/delete
    fs.writeFileSync(path.join(searchRepo, 'src', 'b.js'), 'export const betaToken = 456;\n');
    const g2 = repoSearch.search(searchRepo, { query: 'betaToken', match: 'literal', limit: 5 });
    check('walk mtimeNs caught add', g2.ok && g2.data.hits.length === 1, true);

    /* ----------------------------------------- 3. Warm Persistent Index Daemon */
    const dRepo = path.join(root, 'daemon-repo');
    fs.mkdirSync(path.join(dRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dRepo, 'src', 'engine.js'), 'export function processOrder(id) { return id * 2; }\n');
    daemonHandle = await indexDaemon.startDaemon(dRepo, { idleMs: 60000, watch: true });
    const ping = await indexDaemon.queryDaemon(dRepo, 'ping');
    check('daemon ping ok', ping.ok && ping.data.pong, true);
    const dGrep = await indexDaemon.queryDaemon(dRepo, 'grep', { query: 'processOrder', match: 'literal', limit: 5 });
    check('daemon grep hit', dGrep.ok && dGrep.data.hits.length === 1, true);
    const dMap = await indexDaemon.queryDaemon(dRepo, 'map', { query: 'processOrder' });
    check('daemon map ok', dMap.ok && dMap.data.rankedFiles.length >= 1, true);
    const dOut = await indexDaemon.queryDaemon(dRepo, 'outline', { path: 'src/engine.js' });
    check('daemon outline ok', dOut.ok && dOut.data.symbols[0].name, 'processOrder');
    await daemonHandle.close();
    daemonHandle = null;

    /* -------------------------- 4. Hybrid Semantic + Engineering Concept RRF */
    const semRepo = path.join(root, 'sem-repo');
    fs.mkdirSync(path.join(semRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(semRepo, 'src', 'billing.js'), [
      'export async function submitPayment(orderId, clientKey) {',
      '  // Ensure idempotency to prevent duplicate charge on network timeout',
      '  if (await ledger.hasIdempotentRecord(clientKey)) return ledger.get(clientKey);',
      '  return gateway.chargeWithBackoff(orderId);',
      '}',
    ].join('\n'));
    fs.writeFileSync(path.join(semRepo, 'src', 'utils.js'), 'export function formatDate(d) { return d.toISOString(); }\n');
    const semRes = repoSearch.search(semRepo, { query: 'prevent double charge on retry', strategy: 'semantic', limit: 3 });
    check('semantic search ok', semRes.ok, true);
    check('semantic top hit billing', semRes.data.hits[0] && semRes.data.hits[0].path, 'src/billing.js');
    const hybRes = repoSearch.search(semRepo, { query: 'prevent double charge on retry', strategy: 'hybrid', limit: 3 });
    check('hybrid rrf top hit billing', hybRes.ok && hybRes.data.hits[0] && hybRes.data.hits[0].path, 'src/billing.js');
    const rrfFused = semanticIndex.fuseRRF([[{ path: 'a.js', from: 1, to: 10, reason: 'bm25' }], [{ path: 'a.js', from: 1, to: 10, reason: 'sem' }]], { limit: 2 });
    includes('rrf merge reason', rrfFused[0].reason, 'rrf');

    /* -------------------- 5. Symbol-Level Patch + Atomic Multi-File Transaction */
    const txRepo = path.join(root, 'tx-repo');
    fs.mkdirSync(path.join(txRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(txRepo, 'src', 'math.js'), [
      'function add(a, b) {',
      '  return a + b;',
      '}',
      'function mul(a, b) {',
      '  return a * b;',
      '}',
      'module.exports = { add, mul };',
    ].join('\n'));
    fs.writeFileSync(path.join(txRepo, 'src', 'consumer.js'), [
      "const { add, mul } = require('./math');",
      'module.exports = () => add(2, 3) + mul(2, 3);',
    ].join('\n'));

    // 5a. Symbol-level patch
    const symPatch = await repoTools.runToolAsync(txRepo, 'repo.apply_patch', {
      changes: [{ path: 'src/math.js', symbol: 'add', replace: 'function add(a, b) {\n  return (a + b) * 10;\n}' }],
    });
    check('symbol patch ok', symPatch.ok, true);
    includes('symbol patch applied', fs.readFileSync(path.join(txRepo, 'src', 'math.js'), 'utf8'), '(a + b) * 10');

    // 5b. Transaction pre-flight abort (syntax error in file 2 -> ZERO writes to file 1!)
    const beforeMath = fs.readFileSync(path.join(txRepo, 'src', 'math.js'), 'utf8');
    const txSyntaxAbort = await repoTools.runToolAsync(txRepo, 'repo.apply_transaction', {
      changes: [
        { path: 'src/math.js', symbol: 'mul', replace: 'function mul(a, b) {\n  return a * b * 2;\n}' },
        { path: 'src/consumer.js', find: 'add(2, 3)', replace: 'add(2, 3' }, // broken syntax!
      ],
    });
    check('tx syntax abort rejected', txSyntaxAbort.ok, false);
    check('tx syntax code', txSyntaxAbort.code, 'transaction_aborted');
    check('tx zero-write preserved math.js', fs.readFileSync(path.join(txRepo, 'src', 'math.js'), 'utf8'), beforeMath);

    // 5c. Transaction auto-rollback when verifyCommand fails
    const txRb = await repoTools.runToolAsync(txRepo, 'repo.apply_transaction', {
      changes: [
        { path: 'src/math.js', symbol: 'mul', replace: 'function mul(a, b) {\n  return 999;\n}' },
      ],
      verifyCommand: process.execPath + ' -e "process.exit(1)"',
    });
    check('tx verify fail rolled back', txRb.ok, false);
    check('tx rollback code', txRb.code, 'transaction_rolled_back');
    check('tx rollback restored file', fs.readFileSync(path.join(txRepo, 'src', 'math.js'), 'utf8'), beforeMath);

    // 5d. Transaction commit when verify passes
    const txOk = await repoTools.runToolAsync(txRepo, 'repo.apply_transaction', {
      changes: [
        { path: 'src/math.js', symbol: 'mul', replace: 'function mul(a, b) {\n  return a * b + 1;\n}' },
      ],
      verifyCommand: process.execPath + ' -e "const fn = require(\'./src/consumer\'); if (fn() !== 57) process.exit(1)"',
    });
    check('tx commit ok', txOk.ok && txOk.data.transaction === true, true);

    /* ------------------------------- 6. Real Stdio JSON-RPC LSP Client Pool */
    const lspWork = path.join(root, 'lsp-work');
    fs.mkdirSync(lspWork, { recursive: true });
    const mockLspScript = path.join(root, 'mock-lsp.js');
    fs.writeFileSync(mockLspScript, `
const fs = require('fs');
let buf = Buffer.alloc(0);
function send(msg) {
  const b = Buffer.from(JSON.stringify(msg), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + b.length + '\\r\\n\\r\\n', 'ascii'), b]));
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf('\\r\\n\\r\\n');
    if (sep < 0) break;
    const hdr = buf.subarray(0, sep).toString('ascii');
    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);
    if (!m) { buf = buf.subarray(sep + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) break;
    const obj = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8'));
    buf = buf.subarray(sep + 4 + len);
    if (obj.method === 'initialize') send({ jsonrpc: '2.0', id: obj.id, result: { capabilities: {} } });
    else if (obj.method === 'shutdown') send({ jsonrpc: '2.0', id: obj.id, result: null });
    else if (obj.method === 'exit') process.exit(0);
    else if (obj.method === 'textDocument/didOpen' || obj.method === 'textDocument/didChange') {
      const text = obj.params.textDocument ? (obj.params.textDocument.text || '') : (obj.params.contentChanges && obj.params.contentChanges[0].text || '');
      const diags = text.includes('BROKEN_TYPE') ? [{
        range: { start: { line: 0, character: 6 }, end: { line: 0, character: 17 } },
        severity: 1, code: 'TS2304', message: 'Cannot find name BROKEN_TYPE'
      }] : [];
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: obj.params.textDocument.uri, diagnostics: diags } });
    } else if (obj.method === 'textDocument/definition') {
      send({ jsonrpc: '2.0', id: obj.id, result: [{ uri: obj.params.textDocument.uri, range: { start: { line: 2, character: 4 }, end: { line: 2, character: 10 } } }] });
    } else if (obj.method === 'textDocument/hover') {
      send({ jsonrpc: '2.0', id: obj.id, result: { contents: { kind: 'markdown', value: 'function demo(): number' } } });
    }
  }
});
`);
    fs.writeFileSync(path.join(lspWork, 'index.ts'), 'const x: number = 1;\n\nexport function demo() { return x; }\n');
    const lspCfg = { serverCmd: [process.execPath, mockLspScript] };
    const lspPatch = await repoTools.runToolAsync(lspWork, 'repo.apply_patch', {
      changes: [{ path: 'index.ts', find: 'const x: number = 1;', replace: 'const x: BROKEN_TYPE = 1;' }],
      lspDiagnostics: true,
    }, { ...lspCfg, actionId: 'lsp-1' });
    check('lsp post-patch caught error 0-turn', lspPatch.ok && lspPatch.data.lspDiagnostics && lspPatch.data.lspDiagnostics[0].code, 'TS2304');
    const lspDef = await repoTools.runToolAsync(lspWork, 'lsp.query', { action: 'definition', path: 'index.ts', line: 1, column: 1 }, lspCfg);
    check('lsp definition ok', lspDef.ok && lspDef.data.locations[0].line, 3);
    const lspHover = await lspClient.queryLsp(lspWork, { action: 'hover', path: 'index.ts', line: 3, column: 17 }, lspCfg);
    includes('lsp hover ok', lspHover.ok && lspHover.data.hover.contents.value, 'function demo()');
    await lspClient.sharedPool.shutdownAll();

    /* -------------------- 7. Native Tool Calling + Speculative SSE Prefetch */
    // Simulate a slow streaming LLM (200ms between tool #1 completion and stream end)
    // and verify speculative prefetch starts & completes read tool #1 DURING the stream!
    let streamDoneAt = 0;
    let specExecAt = 0;
    sseServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_r1', function: { name: 'repo_read', arguments: '{"path":"src/a.js"' } }] } }] }) + '\n\n');
        setTimeout(() => {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ',"from":1,"to":1}' } }] } }] }) + '\n\n');
        }, 25);
        setTimeout(() => {
          streamDoneAt = Date.now();
          res.write('data: ' + JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 80 } },
          }) + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        }, 180);
      });
    });
    await new Promise((r) => sseServer.listen(0, '127.0.0.1', r));
    const sseBase = 'http://127.0.0.1:' + sseServer.address().port + '/v1';
    const specClient = apiProvider.create({
      model: 'openai/gpt-5',
      baseUrl: sseBase,
      apiKey: 'test-key',
      nativeTools: true,
    });
    let specResult = null;
    const sseRes = await specClient.send('inspect src/a.js', {
      promptCacheKey: 'kv-abc',
      reasoningEffort: 'low',
      onToolCallReady: (call) => {
        specExecAt = Date.now();
        specResult = repoTools.runTool(searchRepo, call.tool, call.args);
      },
    });
    check('speculative fired before stream end', specExecAt > 0 && specExecAt < streamDoneAt, true);
    check('speculative tool succeeded', specResult && specResult.ok, true);
    check('sse returned toolCalls', sseRes.toolCalls.length, 1);
    check('sse parsed cacheHitRatio', sseRes.tokens.cacheHitRatio > 0.7, true);
    sseServer.closeAllConnections();
    await new Promise((r) => sseServer.close(r));
    sseServer = null;

    /* --------------------- 8. Prefix-Stable Prompt Split + Adaptive Reasoning */
    const sec1 = [
      { id: 'protocol', text: 'STATIC PROTOCOL' },
      { id: 'instructions', text: 'STATIC INSTR' },
      { id: 'auto-orientation', text: 'STATIC MAP' },
      { id: 'turn', text: 'TURN 1' },
      { id: 'last', text: 'LAST RESULT A' },
    ];
    const sec2 = [
      { id: 'protocol', text: 'STATIC PROTOCOL' },
      { id: 'instructions', text: 'STATIC INSTR' },
      { id: 'auto-orientation', text: 'STATIC MAP' },
      { id: 'turn', text: 'TURN 2' },
      { id: 'last', text: 'LAST RESULT B DIFFERENT' },
    ];
    const sp1 = contextEngine.splitPrefixStablePrompt(sec1, 'msg1');
    const sp2 = contextEngine.splitPrefixStablePrompt(sec2, 'msg2');
    check('kv staticHash identical across turns', sp1.staticHash, sp2.staticHash);
    check('adaptive low on fast turn', apiProvider.chooseTurnProfile({ turn: 2, last: { exit: 0 } }).effort, 'low');
    check('adaptive high after test failure', apiProvider.chooseTurnProfile({ turn: 2, lastFailedTest: { assertion: 'x' } }).effort, 'high');

    /* -------------------- 9. Persistent Shell Session + Recovery */
    shell = new shellSession.PersistentShell(txRepo);
    await shell.warmup();
    const sh1 = await shell.exec('cd src && export HARNESS_TEST_VAR=hyper6');
    check('persistent shell cd/export exit', sh1.exit, 0);
    const sh2 = await shell.exec('pwd && echo "$HARNESS_TEST_VAR"');
    check('persistent shell preserved state', sh2.exit === 0 && sh2.output.includes('src') && sh2.output.includes('hyper6'), true);
    const shTimeout = await shell.exec('sleep 5', { timeoutMs: 250 });
    check('persistent shell timeout exit 124', shTimeout.exit, 124);
    const shRecover = await shell.exec('echo recovered');
    check('persistent shell respawned cleanly', shRecover.exit === 0 && shRecover.output.includes('recovered'), true);
    shell.close();
    shell = null;

    /* -------------------- 10. Verifier-Guided Best-of-N Parallel Patch Racing */
    const raceRepo = path.join(root, 'race-repo');
    fs.mkdirSync(raceRepo, { recursive: true });
    fs.writeFileSync(path.join(raceRepo, 'calc.js'), 'exports.answer = () => 0;\n');
    git(['init', '-q'], raceRepo);
    git(['config', 'user.email', 'race@example.com'], raceRepo);
    git(['config', 'user.name', 'Race'], raceRepo);
    git(['add', '.'], raceRepo);
    git(['commit', '-qm', 'init'], raceRepo);

    const raceRes = await subagents.raceSubagents(raceRepo, {
      verifyCommand: process.execPath + ' -e "if (require(\'./calc\').answer() !== 42) process.exit(1)"',
      autoApply: true,
      strategies: [
        {
          id: 'wrong-fix',
          runner: async (snapRoot) => {
            fs.writeFileSync(path.join(snapRoot, 'calc.js'), 'exports.answer = () => 7;\n');
            return { ok: true, summary: 'tried 7' };
          },
        },
        {
          id: 'fast-winner',
          runner: async (snapRoot) => {
            await new Promise((r) => setTimeout(r, 20));
            fs.writeFileSync(path.join(snapRoot, 'calc.js'), 'exports.answer = () => 42;\n');
            return { ok: true, summary: 'fixed to 42' };
          },
        },
        {
          id: 'slow-loser',
          runner: async (snapRoot, _s, signal) => {
            await new Promise((r) => {
              const t = setTimeout(r, 4000);
              if (signal) signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
            });
            return { ok: false, summary: 'aborted' };
          },
        },
      ],
    });
    check('race ok', raceRes.ok, true);
    check('race winner id', raceRes.data.winner && raceRes.data.winner.id, 'fast-winner');
    check('race autoApplied', raceRes.data.applied, true);
    check('race cancelled slow loser', raceRes.data.cancelledCount >= 1, true);
    includes('race workspace updated', fs.readFileSync(path.join(raceRepo, 'calc.js'), 'utf8'), '42');
    check('policy allows repo.apply_transaction', policy.decide({ mode: 'yolo', tool: 'repo.apply_transaction', workspace: raceRepo }).decision, 'allow');
    check('policy allows lsp.query', policy.decide({ mode: 'yolo', tool: 'lsp.query', workspace: raceRepo }).decision, 'allow');
    check('policy allows agent.race', policy.decide({ mode: 'yolo', tool: 'agent.race', workspace: raceRepo }).decision, 'allow');

    if (failures) {
      console.error('\nV6 HYPER FAILED: ' + failures + ' assertion(s)');
      process.exitCode = 1;
    } else {
      console.log('V6 HYPER OK - lazy boot, fast-tok, HCT3 binary, daemon, semantic RRF, atomic tx + symbol patch, LSP 0-turn diags, SSE speculative prefetch, persistent shell, Best-of-N race');
    }
  } finally {
    if (daemonHandle) { try { await daemonHandle.close(); } catch {} }
    if (shell) { try { shell.close(); } catch {} }
    if (sseServer) { try { sseServer.closeAllConnections(); sseServer.close(); } catch {} }
    try { await lspClient.sharedPool.shutdownAll(); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
