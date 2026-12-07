#!/usr/bin/env node
'use strict';

/*
 * Comprehensive v10-max Adversarial Verification Suite
 *
 * Covers every v10-max module and boundary:
 *   1. mcp-server.js: 'isolated' mode, noNetwork/report/persistentShell/worktree
 *      flags & validation, HARNESS_MODE effective default, copilot_status sandbox probe,
 *      2-tool surface preservation.
 *   2. prompt-builder.js + copilot-dom.js + agent.js: zero circular requires,
 *      preserved agent.js exports, pure text/protocol helpers, DOM helpers.
 *   3. macos-scale:
 *      - context-ledger.js & repo-search.js APFS case-insensitive dedup/invalidation
 *        & file lookup on darwin while preserving exact on-disk casing.
 *      - code-intel.js C/C++ functions + typedef struct + header prototypes,
 *        TypeScript generic class/arrow/multiline method extraction,
 *        Go struct/interface + method receiver (Recv.Name) extraction.
 *      - patch-engine.js dryRun: true non-mutation across 6-tier/symbol/range/
 *        create/delete/unified-diff + syntax/policy/conflict failure paths.
 *   4. bench/eval-real-suite.js: --filter subset validation, unknown-id guard,
 *      and full 10-task base-fail / gold-pass validation.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const mcpServer = require('../mcp-server');
const osSandbox = require('../os-sandbox');
const promptBuilder = require('../prompt-builder');
const copilotDom = require('../copilot-dom');
const agentMod = require('../agent');
const ledger = require('../context-ledger');
const repoSearch = require('../repo-search');
const codeIntel = require('../code-intel');
const patchEngine = require('../patch-engine');

let failed = 0;
let passed = 0;

function check(label, cond, detail) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error('  FAIL [' + label + ']' + (detail ? ': ' + detail : ''));
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

// ============================================================================
// 1. mcp-server.js: v10 flags, validation, effectiveDefaultMode, sandbox probe
// ============================================================================
async function testMcpServer() {
  console.log('1. Testing mcp-server.js (isolated, flags, worktree, status probe)...');

  check(
    'mcp-allowed-modes',
    Array.isArray(mcpServer.ALLOWED_MODES)
      && mcpServer.ALLOWED_MODES.join(',') === 'preview,ask,yolo,readonly,isolated',
    JSON.stringify(mcpServer.ALLOWED_MODES)
  );

  check('mcp-two-tool-surface', Array.isArray(mcpServer.TOOLS) && mcpServer.TOOLS.length === 2);
  const toolNames = mcpServer.TOOLS.map((t) => t.name);
  check('mcp-tool-names', toolNames[0] === 'copilot_run' && toolNames[1] === 'copilot_status', toolNames.join(','));

  const runTool = mcpServer.TOOLS.find((t) => t.name === 'copilot_run');
  const props = runTool && runTool.inputSchema && runTool.inputSchema.properties;
  check('mcp-schema-mode-enum', props && props.mode && Array.isArray(props.mode.enum) && props.mode.enum.includes('isolated'));
  check('mcp-schema-noNetwork', props && props.noNetwork && props.noNetwork.type === 'boolean');
  check('mcp-schema-report', props && props.report && props.report.type === 'boolean');
  check('mcp-schema-persistentShell', props && props.persistentShell && props.persistentShell.type === 'boolean');
  check('mcp-schema-worktree', props && props.worktree && props.worktree.type === 'string' && props.worktree.minLength === 1);
  check('mcp-schema-no-additional', runTool.inputSchema.additionalProperties === false);

  // validateWorktree adversarial cases
  check('worktree-undef-ok', mcpServer.validateWorktree(undefined).ok === true);
  check('worktree-nonstring-fail', mcpServer.validateWorktree(123).ok === false);
  check('worktree-null-obj-fail', mcpServer.validateWorktree(null).ok === false);
  check('worktree-empty-fail', mcpServer.validateWorktree('').ok === false);
  check('worktree-ws-fail', mcpServer.validateWorktree('   \t ').ok === false);
  check('worktree-nul-fail', mcpServer.validateWorktree('/tmp/wt\x00bad').ok === false);
  check('worktree-newline-fail', mcpServer.validateWorktree('/tmp/wt\nbad').ok === false);
  check('worktree-esc-fail', mcpServer.validateWorktree('/tmp/wt\x1bbad').ok === false);
  check('worktree-del-fail', mcpServer.validateWorktree('/tmp/wt\x7fbad').ok === false);
  const wtValid = mcpServer.validateWorktree('  /tmp/my-wt  ');
  check('worktree-trim-ok', wtValid.ok === true && wtValid.value === '/tmp/my-wt', JSON.stringify(wtValid));

  // buildRunArgv emits all v10 flags cleanly
  const argvIsolated = mcpServer.buildRunArgv(
    {
      goal: 'fix bug',
      noNetwork: true,
      report: true,
      persistentShell: true,
      review: true,
      reviewRequired: true,
    },
    { cwd: '/tmp/proj', maxTurns: 15, mode: 'isolated', worktreePath: '/tmp/wt-1', mock: false }
  );
  check('argv-isolated', argvIsolated.includes('--isolated'));
  check('argv-no-network', argvIsolated.includes('--no-network'));
  check('argv-report', argvIsolated.includes('--report'));
  check('argv-persistent-shell', argvIsolated.includes('--persistent-shell'));
  const wtIdx = argvIsolated.indexOf('--worktree');
  check('argv-worktree', wtIdx !== -1 && argvIsolated[wtIdx + 1] === '/tmp/wt-1', JSON.stringify(argvIsolated));
  check('argv-goal-after-sep', argvIsolated[argvIsolated.length - 2] === '--' && argvIsolated[argvIsolated.length - 1] === 'fix bug');

  // effectiveDefaultMode reads HARNESS_MODE safely
  const prevMode = process.env.HARNESS_MODE;
  try {
    delete process.env.HARNESS_MODE;
    check('default-mode-unset', mcpServer.effectiveDefaultMode() === 'yolo');
    process.env.HARNESS_MODE = 'isolated';
    check('default-mode-isolated', mcpServer.effectiveDefaultMode() === 'isolated');
    process.env.HARNESS_MODE = 'READONLY';
    check('default-mode-case', mcpServer.effectiveDefaultMode() === 'readonly');
    process.env.HARNESS_MODE = 'bogus_mode';
    check('default-mode-bogus-fallback', mcpServer.effectiveDefaultMode() === 'yolo');

    // toolRun rejects invalid worktree / mode / provider without spawning child
    const badWtRes = await mcpServer.toolRun({ goal: 'x', cwd: ROOT, worktree: 'bad\x00path' });
    check('toolrun-bad-worktree-err', badWtRes && badWtRes.isError === true);
    const badWtEmpty = await mcpServer.toolRun({ goal: 'x', cwd: ROOT, worktree: '   ' });
    check('toolrun-empty-worktree-err', badWtEmpty && badWtEmpty.isError === true);
    const badModeRes = await mcpServer.toolRun({ goal: 'x', cwd: ROOT, mode: 'nonexistent' });
    check('toolrun-bad-mode-err', badModeRes && badModeRes.isError === true);

    // toolStatus includes live probeSandbox() fields & effective HARNESS_MODE
    process.env.HARNESS_MODE = 'isolated';
    const statusRes = await mcpServer.toolStatus();
    const statusText = statusRes && statusRes.content && statusRes.content[0] ? statusRes.content[0].text : '';
    const sbx = osSandbox.probeSandbox();
    check('status-harness-mode', statusText.includes('HARNESS_MODE: isolated (effective default: isolated)'), statusText);
    check(
      'status-sandbox-probe',
      statusText.includes('sandbox: available=' + Boolean(sbx.available))
        && statusText.includes('backend=' + (sbx.backend || 'none'))
        && statusText.includes('readProtect=' + Boolean(sbx.readProtect))
        && statusText.includes('networkBlock=' + Boolean(sbx.networkBlock)),
      statusText
    );
  } finally {
    if (prevMode === undefined) delete process.env.HARNESS_MODE;
    else process.env.HARNESS_MODE = prevMode;
  }
}

// ============================================================================
// 2. prompt-builder.js + copilot-dom.js + preserved agent.js exports
// ============================================================================
function testAgentModularization() {
  console.log('2. Testing prompt-builder.js, copilot-dom.js, and agent.js exports...');

  // Zero circular requires check (static + dynamic isolated subprocess)
  const pbSrc = fs.readFileSync(path.join(ROOT, 'prompt-builder.js'), 'utf8');
  const domSrc = fs.readFileSync(path.join(ROOT, 'copilot-dom.js'), 'utf8');
  check('pb-no-agent-require', !/require\s*\(\s*['"][^'"]*agent(?:\.js)?['"]\s*\)/.test(pbSrc));
  check('dom-no-agent-require', !/require\s*\(\s*['"][^'"]*agent(?:\.js)?['"]\s*\)/.test(domSrc));

  const isoCheck = spawnSync(
    process.execPath,
    [
      '-e',
      [
        'const pb = require("./prompt-builder");',
        'const dom = require("./copilot-dom");',
        'const loadedAgent = Object.keys(require.cache).some((k) => k.endsWith("/agent.js"));',
        'if (loadedAgent) { console.error("agent.js was loaded!"); process.exit(2); }',
        'const a = require("./agent");',
        'console.log(JSON.stringify({ pb: Object.keys(pb).length, dom: Object.keys(dom).length, agent: Object.keys(a).length }));',
      ].join(' '),
    ],
    { cwd: ROOT, encoding: 'utf8' }
  );
  check('isolated-no-circular-load', isoCheck.status === 0, isoCheck.stderr || isoCheck.stdout);

  // Preserved agent.js exports
  const expectedAgentExports = [
    'CFG', 'parseReply', 'checkPolicy', 'readonlyViolation', 'parsePlan',
    'resolveAttachment', 'scrubSecrets', 'isCopilotUrl', 'cleanBlock',
    'mergeRanges', 'parseArgv', 'usage', 'main',
  ];
  for (const key of expectedAgentExports) {
    check('agent-export-' + key, agentMod[key] !== undefined, 'missing export ' + key);
  }
  check('agent-delegates-parseReply', agentMod.parseReply === promptBuilder.parseReply);
  check('agent-delegates-cleanBlock', agentMod.cleanBlock === promptBuilder.cleanBlock);
  check('agent-delegates-mergeRanges', agentMod.mergeRanges === promptBuilder.mergeRanges);
  check('agent-delegates-parsePlan', agentMod.parsePlan === promptBuilder.parsePlan);
  check('agent-delegates-scrubSecrets', agentMod.scrubSecrets === promptBuilder.scrubSecrets);
  check('agent-delegates-isCopilotUrl', agentMod.isCopilotUrl === copilotDom.isCopilotUrl);

  // prompt-builder.js functional checks
  const cleaned = promptBuilder.cleanBlock('bash\r\nCopy code\necho\u00a0hi\u200b');
  check('pb-cleanBlock', cleaned === 'echo hi', JSON.stringify(cleaned));

  const parsedScript = promptBuilder.parseReply('echo hi\nls -la');
  check('pb-parseReply-script', parsedScript.kind === 'script' && parsedScript.script.includes('echo hi'), JSON.stringify(parsedScript));

  const parsedDone = promptBuilder.parseReply('DONE\nfinished everything');
  check('pb-parseReply-done', parsedDone.kind === 'done' && parsedDone.summary === 'finished everything', JSON.stringify(parsedDone));

  const parsedTool = promptBuilder.parseReply(JSON.stringify({ version: 1, tool: 'repo.search', args: { query: 'x' } }));
  check('pb-parseReply-tool', parsedTool.kind === 'tool' && parsedTool.action.tool === 'repo.search');

  const parsedEmpty = promptBuilder.parseReply('bash');
  check('pb-parseReply-lone-lang', parsedEmpty.kind === 'empty');

  check('pb-canonicalScript', promptBuilder.canonicalScript('# comment\necho 1   \n\necho 2') === 'echo 1\necho 2');
  check('pb-requestedSkill', promptBuilder.requestedSkill('# skill: mcp-app\necho ok') === 'mcp-app');

  const merged = promptBuilder.mergeRanges([
    [1, 10],
    [11, 20],
    [30, 40],
  ]);
  check('pb-mergeRanges', merged.length === 2 && merged[0][0] === 1 && merged[0][1] === 20 && merged[1][0] === 30, JSON.stringify(merged));

  const plan = promptBuilder.parsePlan('- [x] step 1\n- [ ] step 2\n- [X] step 3');
  check('pb-parsePlan', plan.done === 2 && plan.total === 3 && plan.remaining === 1, JSON.stringify(plan));

  check('pb-clampTail', promptBuilder.clampTail('0123456789', 4).endsWith('6789'));
  check('pb-clampMiddle', promptBuilder.clampMiddle('A'.repeat(100), 50).includes('middle omitted'));
  check('pb-scrubSecrets', !promptBuilder.scrubSecrets('API_KEY=supersecretvalue123').includes('supersecretvalue123'));

  const ocBlock = promptBuilder.extractOpenCodeBlock('Here you go:\n```bash\nls -la\n```');
  check('pb-extractOpenCodeBlock', ocBlock === 'ls -la', JSON.stringify(ocBlock));
  check('pb-extractOpenCodeBlock-rejects-prose', promptBuilder.extractOpenCodeBlock('Just some prose.') === '');

  // copilot-dom.js functional checks
  check('dom-SEL-composer', Array.isArray(copilotDom.SEL.composer) && copilotDom.SEL.composer.length > 0);
  check('dom-isCopilotUrl-true', copilotDom.isCopilotUrl('https://m365.cloud.microsoft/chat') === true);
  check('dom-isCopilotUrl-false', copilotDom.isCopilotUrl('https://example.com') === false);
  check('dom-draftMatch', copilotDom.draftMatch('hello   world', 'hello world') === true);

  // macOS /var vs /private/var symlink mismatch in OpenCode compatReads + external symlink containment
  const compatBase = makeTempDir('hc-v10-compat-');
  try {
    const realWs = path.join(compatBase, 'real-ws');
    const linkWs = path.join(compatBase, 'link-ws');
    const outsideDir = path.join(compatBase, 'outside');
    const homeDir = path.join(compatBase, 'home');
    fs.mkdirSync(path.join(realWs, 'src'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(realWs, 'src', 'hello.js'), 'exports.hello = 42;\n');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET\n');
    fs.symlinkSync(realWs, linkWs);
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(realWs, 'escape.txt'));

    const realHello = path.join(fs.realpathSync(realWs), 'src', 'hello.js');
    const fakeBin = path.join(compatBase, 'fake-opencode.js');
    const stateFile = path.join(compatBase, 'oc-turn.txt');
    fs.writeFileSync(
      fakeBin,
      [
        '#!/usr/bin/env node',
        'const fs = require("fs");',
        'const stateFile = ' + JSON.stringify(stateFile) + ';',
        'const realHello = ' + JSON.stringify(realHello) + ';',
        'const n = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, "utf8")) + 1 : 1;',
        'fs.writeFileSync(stateFile, String(n));',
        'const emit = (o) => console.log(JSON.stringify(o));',
        'emit({ type: "step_start", sessionID: "ses_compat_test" });',
        'if (n === 1) {',
        '  emit({ type: "tool_use", sessionID: "ses_compat_test", part: { id: "c1", tool: "read", state: { status: "completed", input: { filePath: realHello } } } });',
        '} else if (n === 2) {',
        '  emit({ type: "tool_use", sessionID: "ses_compat_test", part: { id: "c2", tool: "read", state: { status: "completed", input: { filePath: "escape.txt" } } } });',
        '} else {',
        '  emit({ type: "text", sessionID: "ses_compat_test", part: { text: "```bash\\nDONE\\nverified\\n```" } });',
        '}',
        'emit({ type: "step_finish", sessionID: "ses_compat_test", part: { tokens: { input: 10, output: 10 } } });',
      ].join('\n'),
      { mode: 0o755 }
    );

    const compatRun = spawnSync(
      process.execPath,
      [
        path.join(ROOT, 'agent.js'),
        '--provider', 'opencode',
        '--model', 'opencode/hy4-flash-free',
        '--workdir', linkWs,
        '--home', homeDir,
        '--yolo',
        '--json',
        '--max-turns', '5',
        '--no-attach',
        '--',
        'read hello.js',
      ],
      {
        cwd: ROOT,
        env: { ...process.env, OPENCODE_BIN: fakeBin },
        encoding: 'utf8',
      }
    );
    check('compat-read-symlink-exit0', compatRun.status === 0, compatRun.stdout + '\n' + compatRun.stderr);
    const out = compatRun.stdout || '';
    check('compat-read-real-path-allowed', out.includes('--- turn 1 ---') && /--- turn 1 ---[\s\S]*?exit=0/.test(out), out);
    check('compat-read-escape-denied', /--- turn 2 ---[\s\S]*?exit=125/.test(out), out);
  } finally {
    rmSafe(compatBase);
  }
}

// ============================================================================
// 3. macos-scale: APFS case-insensitivity, C/TS/Go code-intel, dryRun patches
// ============================================================================
function testMacosScale() {
  console.log('3. Testing macos-scale (APFS case-insensitivity, C/TS/Go intel, dryRun patch-engine)...');

  // 3a. context-ledger.js APFS case-insensitive dedup + invalidation on darwin
  const lState = ledger.ensure({});
  ledger.record(lState, 'Src/App.js', 'file', 'console.log(1);', 1);
  ledger.recordReadRange(lState, 'src/app.js', 1, 20, 'sha-abc', 1, 512);

  const prepSameCase = ledger.preparePrompt(lState, [{ id: 'src/app.js', text: 'console.log(1);' }], 'go', false);
  if (process.platform === 'darwin') {
    check('ledger-apfs-dedup-prompt', prepSameCase.sent.length === 0, 'expected deduped prompt item on darwin');
    const cachedHit = ledger.findCachedRead(lState, 'SRC/APP.JS', 1, 20, 'sha-abc');
    check('ledger-apfs-cached-read', cachedHit && cachedHit.path === 'src/app.js', JSON.stringify(cachedHit));
  }
  const invCount = ledger.invalidate(lState, ['SRC/APP.JS']);
  if (process.platform === 'darwin') {
    check('ledger-apfs-invalidate-count', invCount >= 1, 'invCount=' + invCount);
    check('ledger-apfs-read-evicted', ledger.findCachedRead(lState, 'src/app.js', 1, 20, 'sha-abc') === null);
    const prepAfterInv = ledger.preparePrompt(lState, [{ id: 'src/app.js', text: 'console.log(1);' }], 'go', false);
    check('ledger-apfs-resends-after-inv', prepAfterInv.sent.length === 1);
  }

  // 3b. repo-search.js APFS case-insensitive lookup preserving exact on-disk casing
  const ws = makeTempDir('hc-v10-apfs-');
  try {
    fs.mkdirSync(path.join(ws, 'Src', 'SubDir'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'Src', 'SubDir', 'WidgetCore.js'), 'export function widgetCoreAlpha() { return 42; }\n');
    fs.writeFileSync(path.join(ws, 'README.md'), '# Widget\n');

    const walked = repoSearch.walk(ws);
    check('repo-walk-preserves-casing', walked.some((f) => f.rel === 'Src/SubDir/WidgetCore.js'), JSON.stringify(walked));

    if (process.platform === 'darwin') {
      const scopedWalk = repoSearch.walk(ws, ['src/subdir']);
      check(
        'repo-walk-ci-scope-exact-casing',
        scopedWalk.length === 1 && scopedWalk[0].rel === 'Src/SubDir/WidgetCore.js',
        JSON.stringify(scopedWalk)
      );

      const rd = repoSearch.read(ws, { path: 'src/subdir/widgetcore.js' });
      check(
        'repo-read-ci-ok',
        rd.ok === true && rd.data.path === 'Src/SubDir/WidgetCore.js' && rd.data.text.includes('widgetCoreAlpha'),
        JSON.stringify(rd)
      );

      repoSearch.ensureTrigramIndex(ws);
      fs.writeFileSync(path.join(ws, 'Src', 'SubDir', 'WidgetCore.js'), 'export function widgetCoreBeta() { return 99; }\n');
      repoSearch.updateTrigramFiles(ws, ['src/subdir/widgetcore.js']);
      const idx = repoSearch.ensureTrigramIndex(ws);
      check(
        'repo-trigram-preserves-disk-casing',
        Boolean(idx.index && idx.index.files['Src/SubDir/WidgetCore.js']) && !idx.index.files['src/subdir/widgetcore.js'],
        JSON.stringify(idx && idx.index && Object.keys(idx.index.files || {}))
      );
    }
  } finally {
    rmSafe(ws);
  }

  // 3c. code-intel.js C/C++, TypeScript, and Go extraction
  const cSrc = [
    '#ifndef RING_H',
    '#define RING_H',
    'typedef struct RingQueue {',
    '  int capacity;',
    '  int size;',
    '} RingQueue;',
    '',
    'typedef struct ForwardNode ForwardNode;',
    '',
    'int rq_init(RingQueue *q, int cap) {',
    '  if (!q || cap <= 0) return 0;',
    '  q->capacity = cap;',
    '  q->size = 0;',
    '  return 1;',
    '}',
    '#endif',
    '',
  ].join('\n');
  const cHeaderSyms = codeIntel.extractFileIntel('include/ring.h', 'bool rq_push(RingQueue *q, int val);\n' + cSrc).symbols;
  const cNames = cHeaderSyms.map((s) => s.name);
  check('ci-c-typedef-struct', cNames.includes('RingQueue'), JSON.stringify(cNames));
  check('ci-c-forward-typedef', cNames.includes('ForwardNode'), JSON.stringify(cNames));
  check('ci-c-func', cNames.includes('rq_init'), JSON.stringify(cNames));
  check('ci-c-header-proto', cNames.includes('rq_push'), JSON.stringify(cNames));

  const tsSrc = [
    'export interface Store<T> {',
    '  get(key: string): T | undefined;',
    '}',
    '',
    'export class MemoryCache<T extends { id: string }> implements Store<T> {',
    '  private items = new Map<string, T>();',
    '  get(key: string): T | undefined {',
    '    return this.items.get(key);',
    '  }',
    '  async setBatch<K extends string>(',
    '    entries: Array<[K, T]>',
    '  ): Promise<number> {',
    '    return entries.length;',
    '  }',
    '}',
    '',
    'export const createLimiter = <Cfg extends { cap: number }>(cfg: Cfg): number => {',
    '  return cfg.cap;',
    '};',
    '',
  ].join('\n');
  const tsSyms = codeIntel.extractFileIntel('src/cache.ts', tsSrc).symbols;
  const tsNames = tsSyms.map((s) => s.name);
  check('ci-ts-interface', tsNames.includes('Store'), JSON.stringify(tsNames));
  check('ci-ts-generic-class', tsNames.includes('MemoryCache'), JSON.stringify(tsNames));
  const memCls = tsSyms.find((s) => s.name === 'MemoryCache');
  check('ci-ts-generic-class-span', memCls && memCls.endLine >= 14, JSON.stringify(memCls));
  check('ci-ts-method-get', tsNames.includes('get'), JSON.stringify(tsNames));
  check('ci-ts-multiline-generic-method', tsNames.includes('setBatch'), JSON.stringify(tsNames));
  check('ci-ts-generic-arrow-fn', tsNames.includes('createLimiter'), JSON.stringify(tsNames));

  const goSrc = [
    'package queue',
    '',
    'type (',
    '  Handler interface {',
    '    Serve(ctx string) error',
    '  }',
    '  RingBuffer[T any] struct {',
    '    data []T',
    '  }',
    ')',
    '',
    'func (r *RingBuffer[T]) Push(v T) int {',
    '  r.data = append(r.data, v)',
    '  return len(r.data)',
    '}',
    '',
    'func NewRing[T any]() *RingBuffer[T] {',
    '  return &RingBuffer[T]{}',
    '}',
    '',
  ].join('\n');
  const goSyms = codeIntel.extractFileIntel('pkg/queue.go', goSrc).symbols;
  const goNames = goSyms.map((s) => s.name);
  check('ci-go-interface', goNames.includes('Handler'), JSON.stringify(goNames));
  check('ci-go-iface-method', goNames.includes('Serve'), JSON.stringify(goNames));
  check('ci-go-generic-struct', goNames.includes('RingBuffer'), JSON.stringify(goNames));
  const pushSym = goSyms.find((s) => s.name === 'Push');
  check('ci-go-method-receiver', pushSym && pushSym.receiver === 'RingBuffer', JSON.stringify(pushSym));
  check('ci-go-func', goNames.includes('NewRing'), JSON.stringify(goNames));

  // Verify symbolMap / lookupSymbol indexes Recv.Name in a real temp workspace
  const goWs = makeTempDir('hc-v10-gointel-');
  try {
    fs.mkdirSync(path.join(goWs, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(goWs, 'pkg', 'queue.go'), goSrc);
    const recvHits = codeIntel.lookupSymbol(repoSearch, goWs, 'RingBuffer.Push');
    check(
      'ci-go-symbolMap-receiver',
      Array.isArray(recvHits) && recvHits.length === 1 && recvHits[0].receiver === 'RingBuffer',
      JSON.stringify(recvHits)
    );
  } finally {
    rmSafe(goWs);
  }

  // 3d. patch-engine.js dryRun: true non-mutation across all modes + error paths
  const pWs = makeTempDir('hc-v10-patch-');
  try {
    fs.mkdirSync(path.join(pWs, 'src'), { recursive: true });
    fs.mkdirSync(path.join(pWs, '.git'), { recursive: true });
    fs.writeFileSync(path.join(pWs, '.git', 'config'), '[core]\n\tbare = false\n');
    fs.writeFileSync(path.join(pWs, '.env'), 'SECRET=keep\n');
    const origApp = 'function add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n';
    const appPath = path.join(pWs, 'src', 'app.js');
    fs.writeFileSync(appPath, origApp);
    const outsideSecret = makeTempDir('hc-v10-outside-');
    fs.writeFileSync(path.join(outsideSecret, 'escape.js'), 'x\n');
    fs.symlinkSync(path.join(outsideSecret, 'escape.js'), path.join(pWs, 'src', 'link.js'));

    // Find/replace dryRun
    const drFind = patchEngine.applyPatch(pWs, {
      changes: [{ path: 'src/app.js', find: 'return a + b;', replace: 'return Number(a) + Number(b);' }],
      dryRun: true,
    });
    check('dryrun-find-ok', drFind.ok === true && drFind.dryRun === true);
    check('dryrun-find-diff', typeof drFind.previewDiff === 'string' && drFind.previewDiff.includes('Number(a)'));
    check('dryrun-find-files', Array.isArray(drFind.changedFiles) && drFind.changedFiles[0] === 'src/app.js');
    check('dryrun-find-stats', drFind.stats && drFind.stats.files === 1 && drFind.stats.additions >= 1);
    check('dryrun-find-no-disk-mutation', fs.readFileSync(appPath, 'utf8') === origApp);
    check('dryrun-no-harness-dir-created', !fs.existsSync(path.join(pWs, '.harness')));

    // Symbol replace + Line range dryRun
    const drSymbol = patchEngine.applyPatch(pWs, {
      changes: [{ path: 'src/app.js', symbol: 'add', replace: 'function add(a, b) {\n  return a + b + 1;\n}' }],
      dryRun: true,
    });
    check('dryrun-symbol-ok', drSymbol.ok === true && drSymbol.dryRun === true && drSymbol.previewDiff.includes('a + b + 1'));
    check('dryrun-symbol-no-mutation', fs.readFileSync(appPath, 'utf8') === origApp);

    const drRange = patchEngine.applyPatch(pWs, {
      changes: [{ path: 'src/app.js', from: 2, to: 2, replace: '  return (a | 0) + (b | 0);' }],
      dryRun: true,
    });
    check('dryrun-range-ok', drRange.ok === true && drRange.dryRun === true && drRange.previewDiff.includes('(a | 0)'));
    check('dryrun-range-no-mutation', fs.readFileSync(appPath, 'utf8') === origApp);

    // Create + Delete dryRun
    const drCreate = patchEngine.applyPatch(pWs, {
      changes: [{ path: 'src/newfile.js', create: true, text: 'module.exports = 1;\n' }],
      dryRun: true,
    });
    check('dryrun-create-ok', drCreate.ok === true && drCreate.dryRun === true);
    check('dryrun-create-not-written', !fs.existsSync(path.join(pWs, 'src', 'newfile.js')));

    const drDelete = patchEngine.applyPatch(pWs, {
      changes: [{ path: 'src/app.js', delete: true }],
      dryRun: true,
    });
    check('dryrun-delete-ok', drDelete.ok === true && drDelete.dryRun === true);
    check('dryrun-delete-still-exists', fs.existsSync(appPath) && fs.readFileSync(appPath, 'utf8') === origApp);

    // Unified diff dryRun
    const diffText = [
      '--- a/src/app.js',
      '+++ b/src/app.js',
      '@@ -1,3 +1,3 @@',
      ' function add(a, b) {',
      '-  return a + b;',
      '+  return a + b + 0;',
      ' }',
      '',
    ].join('\n');
    const drDiff = patchEngine.applyDiff(pWs, diffText, { dryRun: true });
    check('dryrun-diff-ok', drDiff.ok === true && drDiff.dryRun === true && drDiff.previewDiff.includes('a + b + 0'));
    check('dryrun-diff-no-mutation', fs.readFileSync(appPath, 'utf8') === origApp);

    // DryRun catches syntax errors without mutating disk
    const drSyntax = patchEngine.applyPatch(pWs, {
      changes: [{ path: 'src/app.js', find: 'return a + b;', replace: 'return (((' }],
      dryRun: true,
    });
    check('dryrun-syntax-fails', drSyntax.ok === false && drSyntax.dryRun === true && drSyntax.code === 'syntax_error');
    check('dryrun-syntax-no-mutation', fs.readFileSync(appPath, 'utf8') === origApp);

    // DryRun enforces policy (.env secret, .git protected, symlink escape)
    const drEnv = patchEngine.applyPatch(pWs, {
      changes: [{ path: '.env', find: 'keep', replace: 'leak' }],
      dryRun: true,
    });
    check('dryrun-policy-env-denied', drEnv.ok === false && drEnv.dryRun === true && drEnv.code === 'policy_denied');

    const drGit = patchEngine.applyPatch(pWs, {
      changes: [{ path: '.git/config', find: 'false', replace: 'true' }],
      dryRun: true,
    });
    check('dryrun-policy-git-denied', drGit.ok === false && drGit.dryRun === true && drGit.code === 'policy_denied');

    const drSymlink = patchEngine.applyPatch(pWs, {
      changes: [{ path: 'src/link.js', find: 'x', replace: 'y' }],
      dryRun: true,
    });
    check('dryrun-symlink-escape-denied', drSymlink.ok === false && drSymlink.dryRun === true && drSymlink.code === 'out_of_scope');

    // DryRun conflict failure
    const drConflict = patchEngine.applyPatch(pWs, {
      changes: [{ path: 'src/app.js', find: 'NON_EXISTENT_NEEDLE', replace: 'z' }],
      dryRun: true,
    });
    check('dryrun-conflict-fails', drConflict.ok === false && drConflict.dryRun === true);
    check('dryrun-still-no-harness-dir', !fs.existsSync(path.join(pWs, '.harness')));

    rmSafe(outsideSecret);
  } finally {
    rmSafe(pWs);
  }
}

// ============================================================================
// 4. bench/eval-real-suite.js: --filter & 10-task validation
// ============================================================================
function testEvalRealSuite() {
  console.log('4. Testing bench/eval-real-suite.js (--filter & 10-task validation)...');

  const subset = spawnSync(
    process.execPath,
    ['bench/eval-real-suite.js', '--filter', 'ts-rate-limiter,c-ring-queue', '--validate'],
    { cwd: ROOT, encoding: 'utf8' }
  );
  check(
    'eval-filter-subset-ok',
    subset.status === 0 && subset.stdout.includes('EVAL SUITE VALIDATION OK (2/2 fail on base, 2/2 pass on gold)'),
    subset.stdout + '\n' + subset.stderr
  );

  const badFilter = spawnSync(
    process.execPath,
    ['bench/eval-real-suite.js', '--filter', 'does-not-exist', '--validate'],
    { cwd: ROOT, encoding: 'utf8' }
  );
  check('eval-filter-unknown-fails', badFilter.status !== 0 && (badFilter.stderr || '').includes('unknown task id'));

  const full = spawnSync(
    process.execPath,
    ['bench/eval-real-suite.js', '--validate'],
    { cwd: ROOT, encoding: 'utf8' }
  );
  check(
    'eval-full-10-validate-ok',
    full.status === 0 && full.stdout.includes('EVAL SUITE VALIDATION OK (10/10 fail on base, 10/10 pass on gold)'),
    full.stdout + '\n' + full.stderr
  );
}

async function main() {
  await testMcpServer();
  testAgentModularization();
  testMacosScale();
  testEvalRealSuite();

  if (failed > 0) {
    console.error('V10-MAX FAILED (' + failed + ' failed, ' + passed + ' passed)');
    process.exit(1);
  }
  console.log('V10-MAX OK (' + passed + ' assertions) - mcp-cursor, agent-mod, macos-scale, eval-suite');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
