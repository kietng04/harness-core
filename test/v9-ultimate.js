#!/usr/bin/env node
'use strict';

/*
 * Comprehensive v9 Ultimate Verification Suite
 *
 * Adversarial regression tests covering every v9 upgrade:
 *   1. os-sandbox.js + workspace-exec.js + shell-session.js + hooks.js:
 *      HOST_SECRET_READ_PATHS, extraDenyReadPaths real read-denial on Seatbelt,
 *      network: false blocking TCP while allowing AF_UNIX, probeSandbox(),
 *      and readonly kernel write-denial inside runTest / PersistentShell / hooks.
 *   2. api-provider.js:
 *      Native multi-turn tool call/result protocol across OpenAI, Anthropic, Gemini;
 *      strict alternation & tool_use/tool_result preservation; trimHistory() never
 *      orphaning tool responses or splitting pairs; sendToolResults().
 *   3. run-metrics.js:
 *      Phase tracking (llmWaitMs/toolExecMs/testRunMs/verifyMs/reviewMs),
 *      recordToolStat(), summarizeMetrics(), formatMetricsReport().
 *   4. repo-search.js & code-intel.js:
 *      Configurable HARNESS_MAX_WALK_FILES & priority directory ordering;
 *      JS/TS barrel re-exports & namespaces, Rust impl & macro_rules!,
 *      Python module constants & @decorator preservation, Java inline annotations.
 *   5. Modular architecture:
 *      cli-args.js (--isolated, --no-network, --report, --), verifier.js
 *      (loadVerificationSpec, parseReviewReply, extractReviewDecision),
 *      edge-cdp.js exports, and backward-compatible agent.js exports.
 *   6. opencode-provider.js & project-commands.js:
 *      tool_use parsing (id/tool/status/input/output) and standalone
 *      Python unittest / Rust rustc / Java javac auto-detection.
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const osSandbox = require('../os-sandbox');
const workspaceExec = require('../workspace-exec');
const { PersistentShell } = require('../shell-session');
const hooks = require('../hooks');
const apiProvider = require('../api-provider');
const runMetrics = require('../run-metrics');
const repoSearch = require('../repo-search');
const codeIntel = require('../code-intel');
const cliArgs = require('../cli-args');
const verifier = require('../verifier');
const edgeCdp = require('../edge-cdp');
const opencodeProvider = require('../opencode-provider');
const projectCommands = require('../project-commands');
const agentMod = require('../agent');

let failed = 0;

function check(label, cond, detail) {
  if (!cond) {
    failed++;
    console.error('  FAIL [' + label + ']' + (detail ? ': ' + detail : ''));
  }
}

function mkTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function rmTmp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function testOsSandboxAndCoverage() {
  const probe = osSandbox.probeSandbox();
  check('os-sandbox probe object', probe && typeof probe === 'object' && 'readProtect' in probe && 'networkBlock' in probe);
  check('os-sandbox HOST_SECRET_READ_PATHS',
    Array.isArray(osSandbox.HOST_SECRET_READ_PATHS)
    && osSandbox.HOST_SECRET_READ_PATHS.includes('.ssh')
    && osSandbox.HOST_SECRET_READ_PATHS.includes('.aws')
    && osSandbox.HOST_SECRET_READ_PATHS.includes('.gnupg')
    && osSandbox.HOST_SECRET_READ_PATHS.includes('.npmrc'));

  const ws = mkTmp('hc-v9-sb-ws-');
  const homeDir = mkTmp('hc-v9-sb-home-');
  const secretDir = mkTmp('hc-v9-sb-secret-');
  try {
    const profile = osSandbox.buildSeatbeltProfile('isolated', {
      network: false,
      workspace: ws,
      harnessHome: homeDir,
      extraDenyReadPaths: [secretDir],
    });
    check('seatbelt profile denies secretDir read', profile.includes('(deny file-read*') && profile.includes(secretDir));
    check('seatbelt profile blocks IP networking', profile.includes('(deny network-outbound (remote ip))') && profile.includes('(deny network-bind (local ip))'));

    if (probe.available && probe.backend === 'seatbelt') {
      const secretFile = path.join(secretDir, 'token.txt');
      fs.writeFileSync(secretFile, 'TOP_SECRET_V9');

      // 1. Real read denial inside Seatbelt
      const wrappedRead = osSandbox.wrapCommand('/bin/cat', [secretFile], {
        mode: 'isolated',
        workspace: ws,
        harnessHome: homeDir,
        extraDenyReadPaths: [secretDir],
      });
      check('wrapCommand sets sandboxed=true', wrappedRead.sandboxed === true);
      const readRes = spawnSync(wrappedRead.bin, wrappedRead.args, { encoding: 'utf8' });
      check('seatbelt blocks reading denied secret file', readRes.status !== 0 && !String(readRes.stdout || '').includes('TOP_SECRET_V9'),
        'status=' + readRes.status + ' out=' + readRes.stdout);

      // 2. Real --no-network TCP block + AF_UNIX preserved
      const wrappedNet = osSandbox.wrapCommand(process.execPath, [
        '-e',
        'const net=require("net"); const s=net.createConnection({host:"127.0.0.1",port:9}); s.on("error",(e)=>{console.log("TCP_ERR:"+e.code); process.exit(e.code==="EPERM"?42:41);}); setTimeout(()=>process.exit(0),1500);',
      ], {
        mode: 'isolated',
        network: false,
        workspace: ws,
        harnessHome: homeDir,
      });
      const netRes = spawnSync(wrappedNet.bin, wrappedNet.args, { encoding: 'utf8' });
      check('seatbelt --no-network blocks TCP connect (EPERM)', netRes.status === 42 || /TCP_ERR:(EPERM|EACCES)/.test(netRes.stdout + netRes.stderr),
        'status=' + netRes.status + ' out=' + netRes.stdout + ' err=' + netRes.stderr);

      const sockPath = path.join(ws, 'ipc.sock');
      const wrappedUnix = osSandbox.wrapCommand(process.execPath, [
        '-e',
        'const net=require("net"); const srv=net.createServer((c)=>c.end("OK")).listen(' + JSON.stringify(sockPath) + ', ()=>{ const cl=net.createConnection(' + JSON.stringify(sockPath) + '); cl.on("data",(d)=>{ console.log("UNIX:"+d.toString()); cl.destroy(); srv.close(); }); });',
      ], {
        mode: 'isolated',
        network: false,
        workspace: ws,
        harnessHome: homeDir,
      });
      const unixRes = spawnSync(wrappedUnix.bin, wrappedUnix.args, { encoding: 'utf8' });
      check('seatbelt --no-network keeps AF_UNIX working', unixRes.status === 0 && String(unixRes.stdout).includes('UNIX:OK'),
        'status=' + unixRes.status + ' out=' + unixRes.stdout + ' err=' + unixRes.stderr);
    }
  } finally {
    rmTmp(ws);
    rmTmp(homeDir);
    rmTmp(secretDir);
  }
}

async function testSandboxExecutionModules() {
  const probe = osSandbox.probeSandbox();
  if (!probe.available) return;

  const ws = mkTmp('hc-v9-exec-');
  const homeDir = mkTmp('hc-v9-exec-home-');
  try {
    // 1. workspace-exec runTest in readonly sandbox blocks writes
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({
      name: 'sb-test',
      scripts: { test: 'node -e "require(\'fs\').writeFileSync(\'blocked.txt\', \'nope\')"' },
    }));
    const wtRes = await workspaceExec.runTest(ws, {
      command: 'npm test',
      sandboxMode: 'readonly',
      harnessHome: homeDir,
    });
    check('workspaceExec readonly blocks write', !fs.existsSync(path.join(ws, 'blocked.txt')) && (!wtRes.ok || wtRes.data.status !== 'passed'));

    // 2. PersistentShell in readonly sandbox runs read command and blocks writes
    const ps = new PersistentShell(ws, {
      sandboxMode: 'readonly',
      harnessHome: homeDir,
    });
    try {
      const okRead = await ps.exec('echo SHELL_READ_OK');
      check('PersistentShell readonly reads cleanly', okRead.exit === 0 && okRead.output.includes('SHELL_READ_OK'));
      const blockedWrite = await ps.exec('touch blocked_shell.txt');
      check('PersistentShell readonly blocks write', blockedWrite.exit !== 0 && !fs.existsSync(path.join(ws, 'blocked_shell.txt')));
    } finally {
      ps.close();
    }

    // 3. hooks.runEvent in readonly sandbox blocks hook write
    fs.mkdirSync(path.join(ws, '.harness'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.harness', 'hooks.json'), JSON.stringify({
      PreToolUse: [{ command: 'node -e "require(\'fs\').writeFileSync(\'hook_wrote.txt\', \'x\')"' }],
    }));
    const hkRes = await hooks.runEvent(ws, 'PreToolUse', { tool: 'bash' }, {
      sandboxMode: 'readonly',
      harnessHome: homeDir,
    });
    check('hooks readonly blocks write', hkRes.results.length === 1 && !fs.existsSync(path.join(ws, 'hook_wrote.txt')));
  } finally {
    rmTmp(ws);
    rmTmp(homeDir);
  }
}

async function testApiProviderMultiTurnTools() {
  const sampleMsgs = [
    { role: 'user', content: 'Read src/a.js' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'tc_1', name: 'repo__read', tool: 'repo.read', args: { path: 'src/a.js' } }],
    },
    {
      role: 'tool',
      toolResults: [{ id: 'tc_1', name: 'repo__read', tool: 'repo.read', content: '{"ok":true}', isError: false }],
    },
    { role: 'user', content: 'Continue.' },
  ];

  // 1. OpenAI
  const oai = apiProvider.buildOpenAiRequest('https://api.example.com/v1', 'k', 'gpt-4o', 'SYS', sampleMsgs, {
    tools: apiProvider.HARNESS_TOOL_SCHEMAS,
  });
  check('openai assistant tool_calls', oai.body.messages[2].role === 'assistant' && oai.body.messages[2].tool_calls[0].id === 'tc_1' && oai.body.messages[2].content === null);
  check('openai tool role response', oai.body.messages[3].role === 'tool' && oai.body.messages[3].tool_call_id === 'tc_1' && oai.body.messages[3].content === '{"ok":true}');

  // 2. Anthropic (tool + following user merged into one user turn with [tool_result, text])
  const ant = apiProvider.buildAnthropicRequest('https://api.example.com/v1', 'k', 'claude-sonnet-4-5', 'SYS', sampleMsgs, {
    tools: apiProvider.HARNESS_TOOL_SCHEMAS,
    promptCache: true,
  });
  const aMsg1 = ant.body.messages[1];
  const aMsg2 = ant.body.messages[2];
  check('anthropic assistant tool_use', aMsg1.role === 'assistant' && Array.isArray(aMsg1.content) && aMsg1.content[0].type === 'tool_use' && aMsg1.content[0].id === 'tc_1');
  check('anthropic merged user [tool_result, text]', aMsg2.role === 'user' && Array.isArray(aMsg2.content) && aMsg2.content[0].type === 'tool_result' && aMsg2.content[1].type === 'text');

  // 3. Gemini
  const gem = apiProvider.buildGeminiRequest('https://generativelanguage.googleapis.com/v1beta', 'k', 'gemini-2.5-pro', 'SYS', sampleMsgs, {
    tools: apiProvider.HARNESS_TOOL_SCHEMAS,
  });
  check('gemini functionCall part', gem.body.contents[1].role === 'model' && gem.body.contents[1].parts[0].functionCall.name === 'repo__read');
  check('gemini functionResponse part', gem.body.contents[2].role === 'user' && gem.body.contents[2].parts[0].functionResponse.name === 'repo__read');

  // 4. sendToolResults() + trimHistory() never splits assistant(toolCalls) / tool
  let sentBodies = [];
  let callNum = 0;
  const client = apiProvider.create({
    model: 'openai/gpt-4o',
    apiKey: 'test-key',
    maxHistoryMessages: 6,
    fetch: async (_url, init) => {
      sentBodies.push(JSON.parse(init.body));
      callNum++;
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        text: async () => JSON.stringify({
          choices: [{
            message: {
              content: '',
              tool_calls: [{ id: 'c_' + callNum, function: { name: 'repo__read', arguments: '{"path":"a.js"}' } }],
            },
          }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      };
    },
  });

  await client.send('start', { stream: false });
  for (let i = 1; i <= 5; i++) {
    await client.sendToolResults([{ id: 'c_' + i, tool: 'repo.read', content: 'data_' + i }], { stream: false });
  }
  const hist = client.getMessages();
  check('trimHistory bounded', hist.length <= 6, 'len=' + hist.length);
  for (let i = 0; i < hist.length; i++) {
    if (hist[i].role === 'tool') {
      check('trimHistory never orphans tool msg at i=' + i, i > 0 && hist[i - 1].role === 'assistant' && Array.isArray(hist[i - 1].toolCalls));
    }
  }
  check('sendToolResults included tool role in HTTP body', sentBodies[sentBodies.length - 1].messages.some((m) => m.role === 'tool'));
}

function testRunMetrics() {
  const s = { startedAt: Date.now() - 500, turn: 3, metrics: runMetrics.initMetrics(Date.now() - 500), context: { savedBytes: 1234, dedupedReads: 2 } };
  runMetrics.recordPhase(s, 'llmWaitMs', 300);
  runMetrics.recordPhase(s, 'execMs', 120);
  runMetrics.recordToolStat(s, 'workspace.test', 80, true, { sandboxed: true });
  runMetrics.recordToolStat(s, 'repo.read', 20, false);
  s.metrics.tokens.input = 1000;
  s.metrics.tokens.cacheRead = 500;
  const sum = runMetrics.summarizeMetrics(s);
  check('runMetrics summarizes phases & testRunMs', sum.llmWaitMs === 300 && sum.testRunMs === 80 && sum.sandboxedCalls === 1 && sum.toolExecMs === 100);
  check('runMetrics cacheHitRatio', Math.abs(sum.cacheHitRatio - 0.333) < 0.01, 'ratio=' + sum.cacheHitRatio);
  const report = runMetrics.formatMetricsReport({ ...s, status: 'done', metrics: sum });
  check('runMetrics formatMetricsReport includes phases & tools', report.includes('llm=') && report.includes('workspace.test') && report.includes('sandboxed=1'));
}

function testMonorepoAndCodeIntel() {
  const ws = mkTmp('hc-v9-intel-');
  const prevWalk = process.env.HARNESS_MAX_WALK_FILES;
  try {
    fs.mkdirSync(path.join(ws, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(path.join(ws, 'docs', 'doc' + i + '.md'), '# doc');
      fs.writeFileSync(path.join(ws, 'src', 'mod' + i + '.js'), 'export const x' + i + ' = ' + i + ';');
    }
    process.env.HARNESS_MAX_WALK_FILES = '100';
    repoSearch.invalidateWalkCache();
    const walked = repoSearch.walk(ws, ['.'], 8);
    check('walk prioritizes src/ over docs/', walked.length === 12 && walked[0].rel.startsWith('src/'), 'first=' + (walked[0] && walked[0].rel));

    const jsIntel = codeIntel.extractFileIntel('src/index.ts', [
      "export { alpha, beta as renamedBeta } from './a';",
      "export * as utils from './u';",
      'export namespace MyNs {',
      '  export function helper() { return 1; }',
      '}',
    ].join('\n'));
    const jsNames = jsIntel.symbols.map((s) => s.name + ':' + s.kind);
    check('codeIntel JS barrel re-exports & namespace',
      jsNames.includes('alpha:reexport') && jsNames.includes('renamedBeta:reexport')
      && jsNames.includes('utils:reexport') && jsNames.includes('MyNs:namespace'),
      jsNames.join(','));

    const rsIntel = codeIntel.extractFileIntel('src/lib.rs', [
      '#[macro_export]',
      'macro_rules! make_map {',
      '  () => {};',
      '}',
      'pub struct Cache;',
      'impl Display for Cache {',
      '  fn fmt(&self) {}',
      '}',
    ].join('\n'));
    const rsNames = rsIntel.symbols.map((s) => s.name + ':' + s.kind);
    check('codeIntel Rust macro_rules & impl', rsNames.includes('make_map:macro') && rsNames.includes('Cache:impl'), rsNames.join(','));

    const pyIntel = codeIntel.extractFileIntel('pkg/svc.py', [
      'MAX_RETRIES = 3',
      'class Svc:',
      '    @staticmethod',
      '    def ping():',
      '        return True',
    ].join('\n'));
    const ping = pyIntel.symbols.find((s) => s.name === 'ping');
    check('codeIntel Python const & @decorator',
      pyIntel.symbols.some((s) => s.name === 'MAX_RETRIES' && s.kind === 'const')
      && ping && Array.isArray(ping.decorators) && ping.decorators.includes('staticmethod'));

    const javaIntel = codeIntel.extractFileIntel('src/Api.java', [
      '@Service public class Api {',
      '  @Override public String render() {',
      '    return "ok";',
      '  }',
      '}',
    ].join('\n'));
    check('codeIntel Java inline annotations',
      javaIntel.symbols.some((s) => s.name === 'Api') && javaIntel.symbols.some((s) => s.name === 'render'));
  } finally {
    if (prevWalk === undefined) delete process.env.HARNESS_MAX_WALK_FILES;
    else process.env.HARNESS_MAX_WALK_FILES = prevWalk;
    repoSearch.invalidateWalkCache();
    rmTmp(ws);
  }
}

function testModularAndEvalFixes() {
  // 1. cli-args
  const parsed = cliArgs.parseArgv(['--isolated', '--no-network', '--report', '--max-turns=15', '--', '--literal-goal']);
  check('cli-args parses v9 flags & --', parsed.flags.has('--isolated') && parsed.flags.has('--no-network')
    && parsed.flags.has('--report') && parsed.values['--max-turns'] === '15' && parsed.goal === '--literal-goal');
  check('cli-args usage lists v9 flags', cliArgs.usage().includes('--no-network') && cliArgs.usage().includes('--report') && cliArgs.usage().includes('v9'));

  // 2. verifier & edge-cdp & agent exports
  const revOk = verifier.extractReviewDecision('REVIEW\n{"verdict":"ok","revision":"r1","findings":[]}', 'r1', 'required');
  const revBad = verifier.extractReviewDecision('not review', 'r1', 'required');
  check('verifier extractReviewDecision', revOk.allowDone === true && revBad.allowDone === false);
  check('edgeCdp exports complete', typeof edgeCdp.loadPlaywright === 'function' && typeof edgeCdp.patchEdgeCDP === 'function' && typeof edgeCdp.startMockBrowser === 'function');
  for (const fn of ['CFG', 'parseReply', 'checkPolicy', 'readonlyViolation', 'parsePlan', 'resolveAttachment', 'scrubSecrets', 'isCopilotUrl', 'cleanBlock', 'mergeRanges', 'parseArgv', 'usage', 'main']) {
    check('agent.js export ' + fn, fn in agentMod);
  }

  // 3. opencode-provider tool_use summarization
  const sum = opencodeProvider.summarize([
    { type: 'tool_use', part: { callID: 'c1', type: 'tool', tool: 'read', state: { status: 'error', input: { filePath: 'src/a.js' } } } },
  ]);
  check('opencode summarize parses tool_use input', sum.toolCalls.length === 1 && sum.toolCalls[0].tool === 'read' && sum.toolCalls[0].input.filePath === 'src/a.js');

  // 4. project-commands standalone unittest / rustc / javac detection
  const pyDir = mkTmp('hc-v9-py-');
  const rsDir = mkTmp('hc-v9-rs-');
  const javaDir = mkTmp('hc-v9-java-');
  try {
    fs.mkdirSync(path.join(pyDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(pyDir, 'tests', 'test_sample.py'), 'import unittest\n');
    const pyCmds = projectCommands.collectProjectCommands(pyDir);
    check('projectCommands detects standalone Python unittest', pyCmds.commands.some((c) => c.kind === 'unittest' && c.command.includes('unittest')));

    fs.mkdirSync(path.join(rsDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(rsDir, 'src', 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }');
    const rsCmds = projectCommands.collectProjectCommands(rsDir);
    check('projectCommands detects standalone Rust rustc --test', rsCmds.commands.some((c) => c.kind === 'rustc' && c.command.includes('rustc --test')));

    fs.mkdirSync(path.join(javaDir, 'test', 'com', 'app'), { recursive: true });
    fs.writeFileSync(path.join(javaDir, 'test', 'com', 'app', 'DemoTest.java'), 'package com.app;\npublic class DemoTest { public static void main(String[] a){} }\n');
    const javaCmds = projectCommands.collectProjectCommands(javaDir);
    check('projectCommands detects standalone Java javac/java', javaCmds.commands.some((c) => c.kind === 'javac' && c.command.includes('com.app.DemoTest')));
  } finally {
    rmTmp(pyDir);
    rmTmp(rsDir);
    rmTmp(javaDir);
  }
}

async function main() {
  testOsSandboxAndCoverage();
  await testSandboxExecutionModules();
  await testApiProviderMultiTurnTools();
  testRunMetrics();
  testMonorepoAndCodeIntel();
  testModularAndEvalFixes();

  if (failed > 0) {
    console.error('V9 ULTIMATE FAILED: ' + failed + ' check(s)');
    process.exit(1);
  }
  console.log('V9 ULTIMATE OK - OS read/network/full-exec sandbox, native multi-turn tools, run metrics, monorepo/code-intel, modular agent.js, opencode/standalone commands');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
