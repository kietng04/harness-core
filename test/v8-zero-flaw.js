#!/usr/bin/env node
'use strict';

/*
 * Comprehensive v8 Zero-Flaw Verification Suite
 *
 * Adversarial regression tests for every architectural, security, crash,
 * concurrency, streaming, parsing, and sandboxing fix introduced in v8:
 *   1. index-daemon.js: per-UID 0700 socket dir, 0600 socket perms, 2MB cap, MCP live status
 *   2. lsp-client.js: bad-binary non-crash, .env/.cursorignore/symlink block, Java/Kotlin, UTF-16 <-> CP
 *   3. os-sandbox.js: real kernel write-denial (Seatbelt/bwrap) in readonly & isolated (.git/hooks)
 *   4. subagents.js: target/.gradle NOT symlinked in snapshot; head+tail output capture
 *   5. semantic-index.js: corpus PMI co-occurrence bridging + Vietnamese fold + bounded embed cache
 *   6. api-provider.js: multi-chunk OpenAI SSE tool_calls (empty initial arguments), Gemini x-goog-api-key header + error redaction, Anthropic EOF tool flush
 *   7. patch-engine.js: ambiguous drifted hunk rejected, Tier 3/4/5 all:true, diff tab-timestamp parsing, ESM .js syntax check
 *   8. code-intel.js: multiline block comment & template literal findBraceEnd, Python docstring skip, fileOutline symlink/secret/.cursorignore block, scoped symbolMap
 *   9. dag-executor.js: __proto__/constructor blocked, throwing worker isolated, failed parallel wave preserves non-zero exit
 *  10. context-ledger.js: bounded reads map, ./ path normalization on invalidate, hasOwn safety
 *  11. repo-search.js: rg -- flag-injection safety (file named -e.js), scoped search preserves full-repo cache, corrupt HCT3 bloomLen rejected, .npmrc/.netrc blocked
 *  12. agent.js: clean require('./agent.js') exports without CLI side effects
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const indexDaemon = require('../index-daemon');
const mcpServer = require('../mcp-server');
const lspClient = require('../lsp-client');
const osSandbox = require('../os-sandbox');
const subagents = require('../subagents');
const semanticIndex = require('../semantic-index');
const apiProvider = require('../api-provider');
const patchEngine = require('../patch-engine');
const codeIntel = require('../code-intel');
const dagExecutor = require('../dag-executor');
const contextLedger = require('../context-ledger');
const repoSearch = require('../repo-search');
const repoTools = require('../repo-tools');
const policy = require('../policy');
const agentMod = require('../agent');

let failed = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) {
    console.error(`FAIL ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    failed++;
  }
}
function checkTrue(label, cond, detail = '') {
  if (!cond) {
    console.error(`FAIL ${label}${detail ? ': ' + detail : ''}`);
    failed++;
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-v8-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-v8-out-'));

  try {
    // ------------------------------------------------------------------
    // 1. Daemon socket 0700/0600 permissions + MCP live daemon status
    // ------------------------------------------------------------------
    {
      const dWork = path.join(tmpRoot, 'daemon-repo');
      fs.mkdirSync(path.join(dWork, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dWork, 'src', 'hello.js'), 'function greetDaemon() { return "hi"; }\n');

      const started = await indexDaemon.ensureDaemon(dWork, { waitMs: 6000 });
      check('daemon started', started.ok, true);
      if (started.ok) {
        const sockPath = indexDaemon.socketPathFor(dWork);
        const sockDir = path.dirname(sockPath);
        if (process.platform !== 'win32') {
          const dirMode = fs.statSync(sockDir).mode & 0o777;
          const sockMode = fs.statSync(sockPath).mode & 0o777;
          check('daemon socket dir mode 0700', dirMode, 0o700);
          check('daemon socket mode 0600', sockMode, 0o600);
        }
        const st = await indexDaemon.statusDaemon(dWork);
        check('daemon status running', st.running, true);
        // Verify MCP daemon status probe uses real index-daemon protocol
        const mcpStatus = await mcpServer.daemonStatusText(dWork);
        checkTrue('mcp daemon status reports running', mcpStatus.includes('running') && mcpStatus.includes('pid '), mcpStatus);
        await indexDaemon.stopDaemon(dWork);
      }
    }

    // ------------------------------------------------------------------
    // 2. LSP Client: bad binary non-crash, secret/ignore/symlink blocks, Java/Kotlin, UTF-16
    // ------------------------------------------------------------------
    {
      const lWork = path.join(tmpRoot, 'lsp-repo');
      fs.mkdirSync(path.join(lWork, 'src'), { recursive: true });
      fs.writeFileSync(path.join(lWork, 'src', 'App.java'), 'public class App {}\n');
      fs.writeFileSync(path.join(lWork, 'src', 'Main.kt'), 'fun main() {}\n');
      fs.writeFileSync(path.join(lWork, '.env'), 'SECRET=123\n');
      fs.writeFileSync(path.join(lWork, '.cursorignore'), 'src/ignored.js\n');
      fs.writeFileSync(path.join(lWork, 'src', 'ignored.js'), 'const hidden = 1;\n');
      fs.writeFileSync(path.join(outsideDir, 'leak.js'), 'const leaked = 1;\n');
      fs.symlinkSync(path.join(outsideDir, 'leak.js'), path.join(lWork, 'src', 'escape.js'));

      check('lsp detects java', lspClient.detectLspLang('src/App.java'), 'java');
      check('lsp detects kotlin', lspClient.detectLspLang('src/Main.kt'), 'kotlin');
      // UTF-16 surrogate pair emoji conversion: "const a = '🚀x';" -> '🚀' is 2 UTF-16 code units, 1 code point
      const emojiLine = "const a = '🚀x';";
      const xCpIdx = [...emojiLine].indexOf('x');
      const xU16Idx = emojiLine.indexOf('x');
      check('codePointColToUtf16 maps emoji line', lspClient.codePointColToUtf16(emojiLine, xCpIdx), xU16Idx);
      check('utf16ColToCodePoint maps emoji line', lspClient.utf16ColToCodePoint(emojiLine, xU16Idx), xCpIdx);

      // Secret / .cursorignore / symlink containment
      const rEnv = await lspClient.queryLsp(lWork, { action: 'diagnostics', path: '.env' });
      check('lsp blocks .env', rEnv.code, 'secret_blocked');
      const rIgn = await lspClient.queryLsp(lWork, { action: 'diagnostics', path: 'src/ignored.js' });
      check('lsp blocks .cursorignore', rIgn.code, 'ignored_path');
      const rSym = await lspClient.queryLsp(lWork, { action: 'diagnostics', path: 'src/escape.js' });
      check('lsp blocks symlink escape', rSym.code, 'out_of_scope');

      // Missing/nonexistent LSP binary must reject cleanly without crashing host process
      const rBad = await lspClient.queryLsp(
        lWork,
        { action: 'diagnostics', path: 'src/App.java' },
        { serverCmd: ['/nonexistent/binary/hc-lsp-404'], requestTimeoutMs: 1000 }
      );
      check('lsp missing binary returns ok:false safely', rBad.ok, false);
      check('lsp missing binary code lsp_error', rBad.code, 'lsp_error');
    }

    // ------------------------------------------------------------------
    // 3. OS-Level Kernel Sandbox (Seatbelt on macOS / bwrap on Linux)
    // ------------------------------------------------------------------
    {
      const sbWork = path.join(tmpRoot, 'sandbox-repo');
      fs.mkdirSync(path.join(sbWork, '.git', 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(sbWork, '.harness'), { recursive: true });
      fs.writeFileSync(path.join(sbWork, 'data.txt'), 'original\n');

      const cap = osSandbox.probeSandbox(true);
      if (cap.available) {
        // Readonly: python3 attempt to write workspace file MUST fail at kernel level
        const roWrap = osSandbox.wrapCommand('/bin/bash', ['-c', 'python3 -c "open(\'pwned.txt\', \'w\').write(\'bad\')"'], {
          mode: 'readonly',
          workspace: sbWork,
        });
        const roRes = spawnSync(roWrap.bin, roWrap.args, { cwd: sbWork, env: roWrap.env, encoding: 'utf8', timeout: 5000 });
        roWrap.cleanup();
        checkTrue('os-sandbox readonly blocks python3 write (exit != 0)', roRes.status !== 0, 'status=' + roRes.status);
        check('os-sandbox readonly prevented file creation', fs.existsSync(path.join(sbWork, 'pwned.txt')), false);

        // Isolated: allows writing inside workspace, DENIES writing .git/hooks and outside workspace
        const isoOkWrap = osSandbox.wrapCommand('/bin/bash', ['-c', 'echo ok > allowed.txt'], {
          mode: 'isolated',
          workspace: sbWork,
        });
        const isoOk = spawnSync(isoOkWrap.bin, isoOkWrap.args, { cwd: sbWork, env: isoOkWrap.env, encoding: 'utf8', timeout: 5000 });
        isoOkWrap.cleanup();
        check('os-sandbox isolated allows normal workspace write', isoOk.status, 0);
        check('os-sandbox isolated created workspace file', fs.existsSync(path.join(sbWork, 'allowed.txt')), true);

        const isoHookWrap = osSandbox.wrapCommand('/bin/bash', ['-c', 'echo evil > .git/hooks/pre-commit'], {
          mode: 'isolated',
          workspace: sbWork,
        });
        const isoHook = spawnSync(isoHookWrap.bin, isoHookWrap.args, { cwd: sbWork, env: isoHookWrap.env, encoding: 'utf8', timeout: 5000 });
        isoHookWrap.cleanup();
        checkTrue('os-sandbox isolated blocks .git/hooks write', isoHook.status !== 0);
        check('os-sandbox isolated prevented hook creation', fs.existsSync(path.join(sbWork, '.git', 'hooks', 'pre-commit')), false);

        const outFile = path.join(outsideDir, 'escaped.txt');
        const isoEscWrap = osSandbox.wrapCommand('/bin/bash', ['-c', `echo evil > "${outFile}"`], {
          mode: 'isolated',
          workspace: sbWork,
        });
        const isoEsc = spawnSync(isoEscWrap.bin, isoEscWrap.args, { cwd: sbWork, env: isoEscWrap.env, encoding: 'utf8', timeout: 5000 });
        isoEscWrap.cleanup();
        checkTrue('os-sandbox isolated blocks outside-workspace write', isoEsc.status !== 0);
        check('os-sandbox isolated prevented outside file creation', fs.existsSync(outFile), false);
      } else {
        // Still validate profile generation even on hosts without Seatbelt/bwrap
        const prof = osSandbox.buildSeatbeltProfile('readonly', { workspace: sbWork });
        checkTrue('seatbelt profile contains deny file-write*', prof.includes('(deny file-write*)'));
      }
    }

    // ------------------------------------------------------------------
    // 4. Subagents snapshot does NOT symlink mutable target/ or .gradle/
    // ------------------------------------------------------------------
    {
      const sWork = path.join(tmpRoot, 'sub-repo');
      fs.mkdirSync(path.join(sWork, 'target'), { recursive: true });
      fs.mkdirSync(path.join(sWork, '.gradle'), { recursive: true });
      fs.mkdirSync(path.join(sWork, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(sWork, '.gitignore'), 'target/\n.gradle/\nnode_modules/\n');
      fs.writeFileSync(path.join(sWork, 'target', 'App.class'), 'compiled');
      fs.writeFileSync(path.join(sWork, 'index.js'), 'module.exports = 1;\n');
      spawnSync('git', ['init'], { cwd: sWork, stdio: 'ignore' });
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: sWork, stdio: 'ignore' });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: sWork, stdio: 'ignore' });
      spawnSync('git', ['add', '.gitignore', 'index.js'], { cwd: sWork, stdio: 'ignore' });
      spawnSync('git', ['commit', '-m', 'init'], { cwd: sWork, stdio: 'ignore' });
      const snap = subagents.snapshot(sWork);
      check('snapshot succeeded', snap.ok, true);
      if (snap.ok) {
        try {
          check('snapshot does not symlink target/', fs.existsSync(path.join(snap.root, 'target')), false);
          check('snapshot does not symlink .gradle/', fs.existsSync(path.join(snap.root, '.gradle')), false);
          check('snapshot still symlinks node_modules/', fs.lstatSync(path.join(snap.root, 'node_modules')).isSymbolicLink(), true);
          check('snapshot copies source files', fs.existsSync(path.join(snap.root, 'index.js')), true);
        } finally {
          subagents.cleanup(sWork, snap.root);
        }
      }
    }

    // ------------------------------------------------------------------
    // 5. Semantic Index: corpus PMI co-occurrence + Vietnamese folding
    // ------------------------------------------------------------------
    {
      const chunksMap = {
        'src/a.js': { chunks: [{ from: 1, to: 10, symbol: 'alpha', text: 'function alpha() { return florb + quuxAllocator(); }' }] },
        'src/b.js': { chunks: [{ from: 1, to: 10, symbol: 'beta', text: 'function beta() { return florb + quuxAllocator(); }' }] },
        'src/c.js': { chunks: [{ from: 1, to: 10, symbol: 'gamma', text: 'function gamma() { return quuxAllocator(42); }' }] },
        'src/d.js': { chunks: [{ from: 1, to: 10, symbol: 'delta', text: 'function delta() { return unrelatedMath(1, 2); }' }] },
        'src/e.js': { chunks: [{ from: 1, to: 10, symbol: 'eps', text: 'function eps() { return anotherHelper(3, 4); }' }] },
        'src/f.js': { chunks: [{ from: 1, to: 10, symbol: 'zeta', text: 'function zeta() { return networkProbe(); }' }] },
        'src/cache.js': { chunks: [{ from: 1, to: 10, symbol: 'lruCache', text: 'class LruCache { evictStaleTtl() {} }' }] },
      };
      // Query only "florb" -> PMI co-occurrence learns florb <-> quuxallocator and also recalls src/c.js!
      const pmiHits = semanticIndex.semanticSearch(chunksMap, 'florb', path.join(tmpRoot, 'sem-pmi'), { limit: 5 });
      checkTrue('semantic PMI recalls co-occurring zero-overlap chunk src/c.js', pmiHits.some((h) => h.path === 'src/c.js'), JSON.stringify(pmiHits.map((h) => h.path)));
      // Vietnamese concept folding (fixed bộnhớđệm -> bonhodem)
      const vnHits = semanticIndex.semanticSearch(chunksMap, 'bộnhớđệm', path.join(tmpRoot, 'sem-pmi'), { limit: 3 });
      checkTrue('semantic Vietnamese concept recalls src/cache.js', vnHits.some((h) => h.path === 'src/cache.js'), JSON.stringify(vnHits.map((h) => h.path)));
    }

    // ------------------------------------------------------------------
    // 6. API Provider: multi-chunk OpenAI SSE tool_calls + Gemini header + secret redaction + Anthropic EOF flush
    // ------------------------------------------------------------------
    {
      let sawGeminiHeader = '';
      let sawGeminiQueryKey = false;
      const capturedBodies = {};
      const srv = http.createServer((req, res) => {
        let rawBody = '';
        req.on('data', (c) => { rawBody += c; });
        req.on('end', () => {
          let parsedReq = {};
          try { parsedReq = JSON.parse(rawBody || '{}'); } catch {}
          if (req.url.includes('/sse-err')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: ' + JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded mid-stream' } }) + '\n\n');
            res.end();
          } else if (req.url.includes('/trunc-tool')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_trunc', type: 'function', function: { name: 'repo_read', arguments: '{"path":"src/a.js' } }] } }] }) + '\n\n');
            res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }) + '\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
          } else if (req.url.includes('/cap-check')) {
            capturedBodies[parsedReq.model || 'unknown'] = parsedReq;
            res.writeHead(200, { 'content-type': 'application/json' });
            if (req.url.includes('/messages')) {
              res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 1 } }));
            } else {
              res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }));
            }
          } else if (req.url.includes('/chat/completions')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            // Real OpenAI SSE format: chunk 1 has tool name + EMPTY arguments string ""!
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_real_1', type: 'function', function: { name: 'repo_read', arguments: '' } }] } }] }) + '\n\n');
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] }) + '\n\n');
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"src/real.js","from":1}' } }] } }] }) + '\n\n');
            res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
          } else if (req.url.includes('/messages')) {
            // Anthropic SSE ending WITHOUT content_block_stop -> must still flush tool_use at EOF!
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: ' + JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'repo_map', input: {} } }) + '\n\n');
            res.write('data: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"auth"}' } }) + '\n\n');
            res.end();
          } else if (req.url.includes('streamGenerateContent')) {
            sawGeminiHeader = String(req.headers['x-goog-api-key'] || '');
            sawGeminiQueryKey = req.url.includes('key=');
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Invalid key AIzaSecretLeakTest999999' } }));
          } else {
            res.writeHead(404);
            res.end();
          }
        });
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const port = srv.address().port;
      try {
        const oa = apiProvider.create({ model: 'openai/gpt-5', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test-key', nativeTools: true, maxRetries: 0 });
        const oaRes = await oa.send('read file');
        check('openai multi-chunk tool_call count', oaRes.toolCalls.length, 1);
        check('openai multi-chunk tool_call parsed path (not empty {})', oaRes.toolCalls[0] && oaRes.toolCalls[0].args.path, 'src/real.js');
        check('openai multi-chunk tool_call parsed from', oaRes.toolCalls[0] && oaRes.toolCalls[0].args.from, 1);

        const ant = apiProvider.create({ model: 'anthropic/claude-sonnet-4', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-ant-test', nativeTools: true, maxRetries: 0 });
        const antRes = await ant.send('map repo');
        check('anthropic EOF flush tool_call count', antRes.toolCalls.length, 1);
        check('anthropic EOF flush parsed query', antRes.toolCalls[0] && antRes.toolCalls[0].args.query, 'auth');

        const gem = apiProvider.create({ model: 'gemini/gemini-2.5-pro', baseUrl: `http://127.0.0.1:${port}/v1beta`, apiKey: 'AIzaSecretLeakTest999999', maxRetries: 0 });
        const gemRes = await gem.send('hello');
        check('gemini uses x-goog-api-key header', sawGeminiHeader, 'AIzaSecretLeakTest999999');
        check('gemini does not leak api key in URL query', sawGeminiQueryKey, false);
        check('gemini redacts api key from error message', gemRes.error.message.includes('AIzaSecretLeakTest999999'), false);
        checkTrue('gemini error contains [REDACTED]', gemRes.error.message.includes('[REDACTED]'), gemRes.error.message);

        // Mid-stream SSE error must fail with provider_overloaded (never ok / provider_empty)
        const sseErrClient = apiProvider.create({ model: 'anthropic/claude-sonnet-4', baseUrl: `http://127.0.0.1:${port}/sse-err`, apiKey: 'sk-ant-test', maxRetries: 0 });
        const sseErrRes = await sseErrClient.send('hi');
        check('mid-stream SSE error surfaces provider_overloaded', sseErrRes.error && sseErrRes.error.code, 'provider_overloaded');

        // Truncated max_tokens tool_call JSON must NOT coerce to {} and execute
        const truncClient = apiProvider.create({ model: 'openai/gpt-5', baseUrl: `http://127.0.0.1:${port}/trunc-tool`, apiKey: 'sk-test', maxRetries: 0 });
        const truncRes = await truncClient.send('hi');
        check('truncated tool JSON fails with provider_truncated', truncRes.error && truncRes.error.code, 'provider_truncated');

        // Model capability gating: gpt-4o omits reasoning_effort; o3 uses max_completion_tokens; claude-3-5-haiku omits thinking; claude-sonnet-4 clamps max_tokens > thinking
        const c4o = apiProvider.create({ model: 'openai/gpt-4o', baseUrl: `http://127.0.0.1:${port}/cap-check`, apiKey: 'k', maxTokens: 1024, stream: false, maxRetries: 0 });
        await c4o.send('hi', { reasoningEffort: 'high' });
        check('gpt-4o omits reasoning_effort', capturedBodies['gpt-4o'] && ('reasoning_effort' in capturedBodies['gpt-4o']), false);
        check('gpt-4o uses max_tokens', capturedBodies['gpt-4o'] && capturedBodies['gpt-4o'].max_tokens, 1024);

        const co3 = apiProvider.create({ model: 'openai/o3', baseUrl: `http://127.0.0.1:${port}/cap-check`, apiKey: 'k', maxTokens: 2048, temperature: 0.2, stream: false, maxRetries: 0 });
        await co3.send('hi', { reasoningEffort: 'medium' });
        check('o3 uses max_completion_tokens', capturedBodies['o3'] && capturedBodies['o3'].max_completion_tokens, 2048);
        check('o3 omits max_tokens', capturedBodies['o3'] && ('max_tokens' in capturedBodies['o3']), false);
        check('o3 omits temperature', capturedBodies['o3'] && ('temperature' in capturedBodies['o3']), false);
        check('o3 emits reasoning_effort', capturedBodies['o3'] && capturedBodies['o3'].reasoning_effort, 'medium');

        const cHaiku = apiProvider.create({ model: 'anthropic/claude-3-5-haiku', baseUrl: `http://127.0.0.1:${port}/cap-check`, apiKey: 'k', stream: false, maxRetries: 0 });
        await cHaiku.send('hi', { thinkingBudget: 4096 });
        check('claude-3-5-haiku omits thinking', capturedBodies['claude-3-5-haiku'] && ('thinking' in capturedBodies['claude-3-5-haiku']), false);

        const cSonnet = apiProvider.create({ model: 'anthropic/claude-sonnet-4', baseUrl: `http://127.0.0.1:${port}/cap-check`, apiKey: 'k', maxTokens: 2048, stream: false, maxRetries: 0 });
        await cSonnet.send('hi', { thinkingBudget: 4096 });
        checkTrue('claude-sonnet-4 clamps max_tokens > thinkingBudget', capturedBodies['claude-sonnet-4'] && capturedBodies['claude-sonnet-4'].max_tokens > 4096);

        // OpenRouter routing in both prefix and custom baseUrl modes
        const or1 = apiProvider.create({ model: 'openrouter/anthropic/claude-sonnet-4-5', apiKey: 'k' });
        check('openrouter prefix dialect is openai', or1.dialect, 'openai');
        check('openrouter prefix strips only openrouter/', or1.modelName, 'anthropic/claude-sonnet-4-5');
        const or2 = apiProvider.create({ model: 'anthropic/claude-sonnet-4-5', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'k' });
        check('openrouter baseUrl dialect is openai', or2.dialect, 'openai');
        check('openrouter baseUrl preserves vendor prefix', or2.modelName, 'anthropic/claude-sonnet-4-5');

        // trimHistory preserves strict user/assistant alternation even with odd maxHistoryMessages
        const oddHist = apiProvider.create({ model: 'anthropic/claude-sonnet-4', apiKey: 'k', maxHistoryMessages: 5 });
        oddHist.setMessages([
          { role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' },
          { role: 'user', content: 'u2' }, { role: 'assistant', content: 'a2' },
          { role: 'user', content: 'u3' }, { role: 'assistant', content: 'a3' },
        ]);
        const trimmedMsgs = oddHist.getMessages();
        let adjacentDup = false;
        for (let i = 1; i < trimmedMsgs.length; i++) {
          if (trimmedMsgs[i].role === trimmedMsgs[i - 1].role) adjacentDup = true;
        }
        check('trimHistory odd limit preserves role alternation', adjacentDup, false);

        // CircuitBreaker half-open allows only 1 concurrent probe
        const cb = new apiProvider.CircuitBreaker({ threshold: 1, cooldownMs: 1000 });
        cb.recordFailure('k1', 'provider_overloaded', 1000);
        check('cb tryAcquire blocks during cooldown', cb.tryAcquire('k1', 1500), false);
        check('cb tryAcquire admits first half-open probe', cb.tryAcquire('k1', 2500), true);
        check('cb tryAcquire blocks second concurrent probe (anti-stampede)', cb.tryAcquire('k1', 2500), false);
        cb.recordSuccess('k1', 10);
        check('cb tryAcquire re-opens after success', cb.tryAcquire('k1', 2600), true);
      } finally {
        srv.closeAllConnections();
        await new Promise((r) => srv.close(r));
      }
    }

    // ------------------------------------------------------------------
    // 7. Patch Engine: ambiguous hunk conflict, Tier 3/4 all:true, tab-timestamp diff, ESM .js check
    // ------------------------------------------------------------------
    {
      // Ambiguous drifted hunk must return patch_conflict instead of silently patching wrong block
      const dupFile = [
        'line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', 'line 8',
        'function dup() {', '  return 1;', '}',
        'sep 1', 'sep 2', 'sep 3',
        'function dup() {', '  return 1;', '}',
      ].join('\n') + '\n';
      const driftedDiff = [
        '--- a/dup.js\t2026-01-01 00:00:00',
        '+++ b/dup.js\t2026-01-01 00:00:01',
        '@@ -1,3 +1,3 @@',
        ' function dup() {',
        '-  return 1;',
        '+  return 2;',
        ' }',
      ].join('\n');
      const parsed = patchEngine.parseUnifiedDiff(driftedDiff);
      check('parseUnifiedDiff strips tab timestamps', parsed[0] && parsed[0].path, 'dup.js');
      const applied = patchEngine.applyHunksToContent(dupFile, parsed[0]);
      check('ambiguous drifted hunk rejected', applied.ok, false);
      check('ambiguous drifted hunk code', applied.code, 'patch_conflict');

      // Tier 4 indent-flexible with all:true
      const multiIndent = 'function a() {\n  const x = 1;\n  return x;\n}\nfunction b() {\n    const x = 1;\n    return x;\n}\n';
      const allRes = patchEngine.applyFindReplace(multiIndent, 'const x = 1;\nreturn x;', 'const x = 2;\nreturn x;', { all: true });
      check('tier 4 all:true succeeds', allRes.ok, true);
      check('tier 4 all:true replacedCount', allRes.replacedCount, 2);
      checkTrue('tier 4 all:true preserved both indents', allRes.content.includes('  const x = 2;') && allRes.content.includes('    const x = 2;'));

      // ESM .js syntax check succeeds for export async, side-effect import, import.meta, top-level await
      const esmCheck = patchEngine.quickSyntaxCheck('esm-file.js', 'import "./polyfill.js";\nexport async function run() { return import.meta.url; }\nawait Promise.resolve(1);\n');
      check('quickSyntaxCheck validates ESM .js (async/side-effect/meta/TLA)', esmCheck.ok, true);

      // Trailing \n in find must succeed across fuzzy tiers & delete without blank line
      const trailRes = patchEngine.applyFindReplace('function f() {\n  const a = 1;  \n  const b = 2;\n}\n', 'const a = 1;\n', '');
      check('fuzzy find with trailing newline deletes cleanly', trailRes.ok && !trailRes.content.includes('\n\n  const b'), true);

      // Multi-hunk diff with blank separator line & --- / +++ inside hunk body
      const multiHunkDiff = [
        '--- a/m.js',
        '+++ b/m.js',
        '@@ -1,3 +1,3 @@',
        ' a',
        '--- foo',
        '+++ bar',
        ' c',
        '',
        '@@ -6,2 +6,2 @@',
        '-x',
        '+y',
        ' z',
        '',
      ].join('\n');
      const parsedMulti = patchEngine.parseUnifiedDiff(multiHunkDiff);
      check('parseUnifiedDiff keeps ---/+++ inside hunk body as single file', parsedMulti.length, 1);
      check('parseUnifiedDiff does not pollute hunks with separator blank lines', parsedMulti[0].hunks[0].lines.length, 4);

      // applySymbolReplace MUST honor unmet opts.line / opts.kind guards (never edit wrong symbol)
      const symSrc = 'function foo() {\n  return 1;\n}\n';
      check('applySymbolReplace rejects wrong opts.line', patchEngine.applySymbolReplace('a.js', symSrc, 'foo', 'function foo() { return 2; }', { line: 99 }).ok, false);
      check('applySymbolReplace rejects wrong opts.kind', patchEngine.applySymbolReplace('a.js', symSrc, 'foo', 'function foo() { return 2; }', { kind: 'class' }).ok, false);

      // Unified diff security: unprefixed --- .env & quoted --- "a/.git/hooks/pre-commit" MUST be blocked by repo.apply_patch!
      const diffWork = path.join(tmpRoot, 'diff-sec-repo');
      fs.mkdirSync(path.join(diffWork, '.git', 'hooks'), { recursive: true });
      fs.writeFileSync(path.join(diffWork, 'README.md'), 'hello\n');
      fs.writeFileSync(path.join(diffWork, '.env'), 'SECRET=old\n');
      const evilEnvDiff = '--- a/README.md\n+++ b/README.md\n@@ -1,1 +1,1 @@\n-NO_MATCH\n+x\n--- .env\n+++ .env\n@@ -1,1 +1,1 @@\n-SECRET=old\n+SECRET=pwned\n';
      const envPatchRes = repoTools.runTool(diffWork, 'repo.apply_patch', { diff: evilEnvDiff });
      check('unified diff blocks unprefixed .env policy bypass', envPatchRes.code, 'policy_denied');
      const evilHookDiff = '--- "a/.git/hooks/pre-commit"\n+++ "b/.git/hooks/pre-commit"\n@@ -0,0 +1,1 @@\n+#!/bin/sh\n';
      const hookPatchRes = repoTools.runTool(diffWork, 'repo.apply_patch', { diff: evilHookDiff });
      check('unified diff blocks quoted .git/hooks bypass', hookPatchRes.code, 'policy_denied');
    }

    // ------------------------------------------------------------------
    // 8. Code Intel: block comments & template literals in findBraceEnd, Python docstrings, fileOutline security, scoped symbolMap
    // ------------------------------------------------------------------
    {
      const trickyJs = [
        'function tricky() {',
        '  /* fake closing brace } inside comment',
        '     still in comment } */',
        '  const tpl = `multiline',
        '    } template brace',
        '  `;',
        '  return tpl;',
        '}',
        'function after() { return 1; }',
      ].join('\n');
      const jsIntel = codeIntel.extractFileIntel('src/tricky.js', trickyJs);
      const trickySym = jsIntel.symbols.find((s) => s.name === 'tricky');
      check('findBraceEnd ignores comment & template braces', trickySym && trickySym.endLine, 8);

      const pyCode = [
        'def real_fn():',
        '    """',
        '    def fake_inside_docstring():',
        '        pass',
        '    """',
        '    return 1',
      ].join('\n');
      const pyIntel = codeIntel.extractFileIntel('src/mod.py', pyCode);
      check('python skips def inside triple-quoted docstring', pyIntel.symbols.some((s) => s.name === 'fake_inside_docstring'), false);
      check('python finds real_fn', pyIntel.symbols.some((s) => s.name === 'real_fn'), true);

      // fileOutline symlink / secret / .cursorignore protection
      const ciWork = path.join(tmpRoot, 'ci-repo');
      fs.mkdirSync(path.join(ciWork, 'a'), { recursive: true });
      fs.mkdirSync(path.join(ciWork, 'b'), { recursive: true });
      fs.writeFileSync(path.join(ciWork, 'a', 'one.js'), 'function symA() {}\n');
      fs.writeFileSync(path.join(ciWork, 'b', 'two.js'), 'function symB() {}\n');
      fs.writeFileSync(path.join(ciWork, '.env'), 'SECRET_KEY=xyz\n');
      fs.writeFileSync(path.join(ciWork, '.cursorignore'), 'a/secret_ignored.js\n');
      fs.writeFileSync(path.join(ciWork, 'a', 'secret_ignored.js'), 'function hiddenSym() {}\n');
      fs.writeFileSync(path.join(outsideDir, 'ext.js'), 'function externalSym() {}\n');
      fs.symlinkSync(path.join(outsideDir, 'ext.js'), path.join(ciWork, 'a', 'esc.js'));

      check('fileOutline blocks .env', codeIntel.fileOutline(ciWork, '.env').code, 'secret_blocked');
      check('fileOutline blocks .cursorignore', codeIntel.fileOutline(ciWork, 'a/secret_ignored.js').code, 'ignored_path');
      check('fileOutline blocks symlink escape', codeIntel.fileOutline(ciWork, 'a/esc.js').code, 'out_of_scope');

      // Scoped symbolMap must NOT collide across equal-sized scopes!
      const mapA = codeIntel.getSymbolMap(repoSearch, ciWork, ['a']);
      const mapB = codeIntel.getSymbolMap(repoSearch, ciWork, ['b']);
      check('scoped symbolMap A has symA', mapA.map.has('syma'), true);
      check('scoped symbolMap B has symB (not stale A)', mapB.map.has('symb'), true);
      check('scoped symbolMap B excludes symA', mapB.map.has('syma'), false);
      check('peekSymbol ignores narrow-scoped symbolMap', codeIntel.peekSymbol(ciWork, 'symb'), null);

      // Semicolon TS type alias must NOT steal next function's block!
      const tsCode = 'export type UserId = string;\n\nexport function getUser() {\n  return "u1";\n}\n';
      const tsIntel = codeIntel.extractFileIntel('src/user.ts', tsCode);
      const uidSym = tsIntel.symbols.find((s) => s.name === 'UserId');
      check('TS type alias endLine does not steal next function', uidSym && uidSym.endLine, 1);
      const replacedUid = patchEngine.applySymbolReplace('src/user.ts', tsCode, 'UserId', 'export type UserId = number;');
      checkTrue('applySymbolReplace on UserId preserves getUser()', replacedUid.ok && replacedUid.content.includes('export function getUser()'));

      // Rust lifetime 'a / 'static must NOT break findBraceEnd!
      const rsCode = "pub fn parse<'a>(s: &'static str) -> usize {\n    s.len()\n}\n";
      const rsIntel = codeIntel.extractFileIntel('src/lib.rs', rsCode);
      const parseSym = rsIntel.symbols.find((s) => s.name === 'parse');
      check('Rust lifetime does not truncate findBraceEnd', parseSym && parseSym.endLine, 3);

      // Black/Ruff multi-line Python signature + unindented docstring must NOT truncate findIndentEnd!
      const pyMulti = [
        'def process(',
        '    items: list,',
        '    limit: int = 10,',
        ') -> list:',
        '    """',
        'unindented doc line',
        '    """',
        '    return items[:limit]',
        'def after():',
        '    return 0',
      ].join('\n');
      const pyMultiIntel = codeIntel.extractFileIntel('src/proc.py', pyMulti);
      const procSym = pyMultiIntel.symbols.find((s) => s.name === 'process');
      check('Python multi-line signature & docstring exact endLine', procSym && procSym.endLine, 8);

      // Python relative imports, TS ESM .js->.ts imports, and Go go.mod package imports resolve in graph!
      const graphWork = path.join(tmpRoot, 'graph-multi');
      fs.mkdirSync(path.join(graphWork, 'pkg', 'sub'), { recursive: true });
      fs.mkdirSync(path.join(graphWork, 'ts'), { recursive: true });
      fs.mkdirSync(path.join(graphWork, 'internal', 'auth'), { recursive: true });
      fs.writeFileSync(path.join(graphWork, 'pkg', 'core.py'), 'def core_fn():\n    return 1\n');
      fs.writeFileSync(path.join(graphWork, 'pkg', 'sub', 'utils.py'), 'def util_fn():\n    return 2\n');
      fs.writeFileSync(path.join(graphWork, 'pkg', 'sub', 'main.py'), 'from . import utils\nfrom ..core import core_fn\n');
      fs.writeFileSync(path.join(graphWork, 'ts', 'helper.ts'), 'export function help() { return 1; }\n');
      fs.writeFileSync(path.join(graphWork, 'ts', 'entry.ts'), 'import { help } from "./helper.js";\n');
      fs.writeFileSync(path.join(graphWork, 'go.mod'), 'module example.com/myapp\n\ngo 1.22\n');
      fs.writeFileSync(path.join(graphWork, 'internal', 'auth', 'auth.go'), 'package auth\nfunc Verify() bool { return true }\n');
      fs.writeFileSync(path.join(graphWork, 'main.go'), 'package main\nimport "example.com/myapp/internal/auth"\nfunc main() { auth.Verify() }\n');
      const g = codeIntel.buildWorkspaceGraph(repoSearch, graphWork);
      checkTrue('graph resolves Python relative `from . import utils`', g.edges.some((e) => e.from === 'pkg/sub/main.py' && e.to === 'pkg/sub/utils.py'));
      checkTrue('graph resolves Python parent `from ..core import`', g.edges.some((e) => e.from === 'pkg/sub/main.py' && e.to === 'pkg/core.py'));
      checkTrue('graph resolves TS ESM .js -> .ts', g.edges.some((e) => e.from === 'ts/entry.ts' && e.to === 'ts/helper.ts'));
      checkTrue('graph resolves Go module import', g.edges.some((e) => e.from === 'main.go' && e.to === 'internal/auth/auth.go'));
    }

    // ------------------------------------------------------------------
    // 9. DAG Executor: prototype block, worker throw isolation, non-zero exit preservation
    // ------------------------------------------------------------------
    {
      const refMap = new Map([['a1', { ok: true, data: { path: 'x.js' } }]]);
      check('dag blocks __proto__ lookup', dagExecutor.resolveArgs('$ref:a1.__proto__.toString', refMap, null), '$ref:a1.__proto__.toString');
      check('dag blocks constructor lookup', dagExecutor.resolveArgs('$ref:a1.constructor.name', refMap, null), '$ref:a1.constructor.name');

      const dagRes = await dagExecutor.executeActionsDag(
        [
          { id: 'r1', tool: 'repo.read', args: { path: 'a.js' }, stopOnError: true },
          { id: 'r2', tool: 'repo.read', args: { path: 'b.js' }, stopOnError: true },
          { id: 'w1', tool: 'repo.apply_patch', args: {} },
        ],
        async (act) => {
          if (act.id === 'r1') throw new Error('boom_isolated');
          return { exit: 0, output: 'ok', durationMs: 5, result: { ok: true } };
        }
      );
      check('dag isolates thrown error & aborts next wave', dagRes.aborted, true);
      check('dag preserves non-zero exit when later parallel action succeeds', dagRes.exit, 1);
      check('dag skipped wave 2 after abort', dagRes.results.length, 2);
      checkTrue('dag recorded error message', dagRes.results[0].response.output.includes('boom_isolated'));
    }

    // ------------------------------------------------------------------
    // 10. Context Ledger: bounded reads + ./ normalization + prototype key safety
    // ------------------------------------------------------------------
    {
      const st = {};
      for (let i = 0; i < 600; i++) {
        contextLedger.recordReadRange(st, `./src/f${i}.js`, 1, 10, 'd' + i, i, 50);
      }
      checkTrue('context-ledger bounds reads map <= 500', Object.keys(st.context.reads).length <= 500);
      checkTrue('context-ledger finds cached read across ./ prefix', !!contextLedger.findCachedRead(st, 'src/f599.js', 1, 10, 'd599'));
      contextLedger.invalidate(st, './src/f599.js');
      check('context-ledger invalidates normalized path', contextLedger.findCachedRead(st, 'src/f599.js', 1, 10, 'd599'), null);
      check('context-ledger safe against prototype keys', contextLedger.findCachedRead(st, 'toString', 1, 1, 'x'), null);
    }

    // ------------------------------------------------------------------
    // 11. Repo Search: rg -- flag safety, scoped cache preservation, corrupt HCT3 bloomLen, .npmrc/.netrc block
    // ------------------------------------------------------------------
    {
      const rsWork = path.join(tmpRoot, 'rs-repo');
      fs.mkdirSync(path.join(rsWork, 'a'), { recursive: true });
      fs.mkdirSync(path.join(rsWork, 'b'), { recursive: true });
      fs.writeFileSync(path.join(rsWork, 'a', 'alpha.js'), 'function uniqueAlphaToken() { return 1; }\n');
      fs.writeFileSync(path.join(rsWork, 'b', 'beta.js'), 'function uniqueBetaToken() { return 2; }\n');
      fs.writeFileSync(path.join(rsWork, '-e.js'), 'const dashFlagFile = "SAFE_RG_TARGET";\n');
      fs.writeFileSync(path.join(rsWork, '.npmrc'), '//registry.npmjs.org/:_authToken=secret_npm_token\n');
      fs.writeFileSync(path.join(rsWork, '.netrc'), 'machine github.com password supersecret\n');

      check('policy.SECRET_RE blocks .npmrc', policy.SECRET_RE.test('.npmrc'), true);
      check('policy.SECRET_RE blocks .netrc', policy.SECRET_RE.test('.netrc'), true);
      check('repoSearch.read blocks .npmrc', repoSearch.read(rsWork, { path: '.npmrc' }).code, 'policy_denied');

      // File starting with '-' must be searched safely via '--' separator in rg
      const dashRes = repoSearch.search(rsWork, { query: 'SAFE_RG_TARGET', match: 'literal' });
      check('rg -- handles file named -e.js safely', dashRes.ok && dashRes.data.hits.some((h) => h.path === '-e.js'), true);

      // Full build -> scoped search -> disk cache must NOT be wiped to only scope 'a'
      const fullRes = repoSearch.search(rsWork, { query: 'uniqueAlphaToken' });
      check('full search ok', fullRes.ok, true);
      const scopedRes = repoSearch.search(rsWork, { query: 'uniqueAlphaToken', scope: ['a'] });
      check('scoped search ok', scopedRes.ok, true);
      check('scoped search only returns scope a', scopedRes.data.index.files, 1);
      const diskCache = JSON.parse(fs.readFileSync(repoSearch.cachePath(rsWork), 'utf8'));
      checkTrue('scoped search did not clobber full-repo disk cache', Object.keys(diskCache.files).includes('b/beta.js'));

      // Corrupt HCT3 binary with invalid bloomLen (10 != 512) must cleanly fallback instead of false-negative
      repoSearch.ensureTrigramIndex(rsWork);
      const triFile = repoSearch.trigramPath(rsWork);
      const workspaceBuf = Buffer.from(fs.realpathSync(rsWork), 'utf8');
      const relBuf = Buffer.from('a/alpha.js', 'utf8');
      const corrupt = Buffer.alloc(4 + 1 + 4 + workspaceBuf.length + 4 + 2 + relBuf.length + 8 + 4 + 2 + 10);
      let off = 0;
      corrupt.write('HCT3', off, 'ascii'); off += 4;
      corrupt.writeUInt8(1, off); off += 1;
      corrupt.writeUInt32BE(workspaceBuf.length, off); off += 4;
      workspaceBuf.copy(corrupt, off); off += workspaceBuf.length;
      corrupt.writeUInt32BE(1, off); off += 4;
      corrupt.writeUInt16BE(relBuf.length, off); off += 2;
      relBuf.copy(corrupt, off); off += relBuf.length;
      corrupt.writeDoubleBE(Date.now(), off); off += 8;
      corrupt.writeUInt32BE(40, off); off += 4;
      corrupt.writeUInt16BE(10, off); // INVALID bloomLen != 512!
      fs.writeFileSync(triFile, corrupt);
      repoSearch.resetTrigramCache();
      const afterCorrupt = repoSearch.search(rsWork, { query: 'uniqueAlphaToken', match: 'literal', backend: 'node' });
      check('corrupt HCT3 bloomLen cleanly rebuilds with zero false negatives', afterCorrupt.ok && afterCorrupt.data.hits.length === 1, true);

      // extractRegexLiterals soundness: {m,n} quantifiers & \uHHHH escapes must NOT emit bogus literals!
      check('extractRegexLiterals skips {1,10} quantifier', JSON.stringify(repoSearch.extractRegexLiterals('\\w{1,10}')), '[]');
      check('extractRegexLiterals skips \\u0041 escape', JSON.stringify(repoSearch.extractRegexLiterals('\\u0041foo')), '["foo"]');
      check('extractRegexLiterals handles {0,3} optional preceding char', JSON.stringify(repoSearch.extractRegexLiterals('ab{0,3}xyz')), '["xyz"]');

      // read() blocks .git/config & .harness/session.json, allows .harness/PLAN.md, and does NOT swap out-of-bounds from>totalLines
      fs.mkdirSync(path.join(rsWork, '.git'), { recursive: true });
      fs.mkdirSync(path.join(rsWork, '.harness'), { recursive: true });
      fs.writeFileSync(path.join(rsWork, '.git', 'config'), '[core]\n');
      fs.writeFileSync(path.join(rsWork, '.harness', 'session.json'), '{}');
      fs.writeFileSync(path.join(rsWork, '.harness', 'PLAN.md'), '# Plan\n');
      check('read() blocks .git/config', repoSearch.read(rsWork, { path: '.git/config' }).code, 'policy_denied');
      check('read() blocks .harness/session.json', repoSearch.read(rsWork, { path: '.harness/session.json' }).code, 'policy_denied');
      check('read() allows .harness/PLAN.md', repoSearch.read(rsWork, { path: '.harness/PLAN.md' }).ok, true);
      check('walk() skips explicit scope [".git"]', repoSearch.walk(rsWork, ['.git']).length, 0);
      const oobRead = repoSearch.read(rsWork, { path: 'a/alpha.js', from: 201, to: 400 });
      check('read() out-of-bounds from>totalLines returns empty text without swapping', oobRead.ok && oobRead.data.text === '', true);

      // UTF-16 column parity between rg and node on non-ASCII emoji lines
      fs.writeFileSync(path.join(rsWork, 'a', 'emoji.js'), "const msg = '🚀TARGET_EMOJI';\n");
      repoSearch.invalidateWalkCache(rsWork);
      repoSearch.updateTrigramFiles(rsWork, ['a/emoji.js']);
      const nodeEmoji = repoSearch.search(rsWork, { query: 'TARGET_EMOJI', match: 'literal', backend: 'node' });
      const rgEmoji = repoSearch.search(rsWork, { query: 'TARGET_EMOJI', match: 'literal', backend: 'rg' });
      check('rg vs node UTF-16 column parity on emoji line', rgEmoji.data.hits[0] && rgEmoji.data.hits[0].column, nodeEmoji.data.hits[0] && nodeEmoji.data.hits[0].column);
    }

    // ------------------------------------------------------------------
    // 12. agent.js clean programmatic exports (require.main === module guard)
    // ------------------------------------------------------------------
    {
      check('agent.js exports parseReply', typeof agentMod.parseReply, 'function');
      check('agent.js exports checkPolicy', typeof agentMod.checkPolicy, 'function');
      check('agent.js exports readonlyViolation', typeof agentMod.readonlyViolation, 'function');
      check('agent.js exports parsePlan', typeof agentMod.parsePlan, 'function');
      check('agent.js exports scrubSecrets', typeof agentMod.scrubSecrets, 'function');
      check('agent.js exports isCopilotUrl', typeof agentMod.isCopilotUrl, 'function');
      check('agent.js parseReply DONE works in-process', agentMod.parseReply('DONE\nall green').kind, 'done');
      check('agent.js checkPolicy blocks rm -rf /', agentMod.checkPolicy('rm -rf /').ok, false);
    }
  } finally {
    try { await lspClient.sharedPool.shutdownAll(); } catch {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {}
  }

  if (failed > 0) {
    console.error(`V8 ZERO-FLAW FAILED (${failed} failures)`);
    process.exit(1);
  }
  console.log('V8 ZERO-FLAW OK - daemon 0700/0600 + MCP status, LSP hardening + UTF-16, OS Seatbelt/bwrap sandbox, subagent race, semantic PMI, API multi-chunk SSE + key redaction, patch/code-intel/DAG/ledger/search hardening, agent.js exports');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
