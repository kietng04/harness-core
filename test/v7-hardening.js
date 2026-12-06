'use strict';

/**
 * Regression suite for v7 full-codebase hardening across all modules.
 */

const assert = require('assert');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const ignore = require('../ignore');
const checkpoints = require('../checkpoints');
const hooks = require('../hooks');
const sessionIndex = require('../session-index');
const plan = require('../plan');
const rules = require('../rules');
const policy = require('../policy');
const workspaceExec = require('../workspace-exec');
const projectCommands = require('../project-commands');
const callHierarchy = require('../call-hierarchy');
const loopGuard = require('../loop-guard');
const { PersistentShell } = require('../shell-session');
const repoTools = require('../repo-tools');
const apiProvider = require('../api-provider');

let failed = 0;
function check(name, actual, expected) {
  try {
    assert.strictEqual(actual, expected);
  } catch {
    failed++;
    console.error('FAIL ' + name + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}

function truthy(name, cond) {
  if (!cond) {
    failed++;
    console.error('FAIL ' + name + ': expected truthy, got ' + JSON.stringify(cond));
  }
}

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
}

async function testIgnore() {
  const ws = mkTmp('v7-ignore-');
  try {
    // 1. Brace explosion cap
    const pat = '{a,b}'.repeat(8);
    const compiled = ignore.compileGlob(pat);
    truthy('ignore brace cap <= 64', compiled && compiled.regexes.length <= 64);

    // 2. Literal baseDir with regex chars (.github / v1[2])
    const sub = path.join(ws, 'v1[2]');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, '.gitignore'), '*.tmp\n');
    const matcher = ignore.createIgnoreMatcher(ws);
    truthy('ignore literal bracket baseDir match', matcher.ignores('v1[2]/a.tmp'));
    truthy('ignore bracket baseDir not wildcard', !matcher.ignores('v1/a.tmp'));

    // 3. Negation + parent dir exclusion semantics
    const ws2 = mkTmp('v7-ignore-neg-');
    try {
      fs.writeFileSync(path.join(ws2, '.gitignore'), 'build/\n!build/keep.txt\nkeepdir/\n!keepdir/\n*.log\n!good.log\n');
      const m2 = ignore.createIgnoreMatcher(ws2);
      check('parent excluded dir blocks child rescue without dir unignore', m2.ignores('build/keep.txt'), true);
      check('dirOnly negation re-includes directory and children', m2.ignores('keepdir/a.txt'), false);
      check('file negation un-ignores matching file', m2.ignores('good.log'), false);
      check('non-negated log stays ignored', m2.ignores('bad.log'), true);
    } finally {
      fs.rmSync(ws2, { recursive: true, force: true });
    }

    // 4. Ancestor .gitignore rebase
    const repo = mkTmp('v7-ignore-anc-');
    try {
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.gitignore'), '/dist/\n/packages/app/secret.txt\n');
      const appDir = path.join(repo, 'packages', 'app');
      fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
      const appMatcher = ignore.createIgnoreMatcher(appDir);
      check('ancestor anchored /dist does not falsely ignore child dist', appMatcher.ignores('dist/bundle.js'), false);
      check('ancestor anchored /packages/app/secret.txt hits child secret.txt', appMatcher.ignores('secret.txt'), true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }

    // 5. Instant cache invalidation when nested .cursorignore edits within <1500ms
    const nestedDir = path.join(ws, 'sub');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, '.cursorignore'), 'a.sec\n');
    const mA = ignore.getIgnoreMatcher(ws);
    check('nested cursorignore initial', mA.isCursorIgnored('sub/a.sec'), true);
    check('nested cursorignore initial b', mA.isCursorIgnored('sub/b.sec'), false);
    const nextMtime = Date.now() + 2000;
    fs.writeFileSync(path.join(nestedDir, '.cursorignore'), 'a.sec\nb.sec\n');
    try { fs.utimesSync(path.join(nestedDir, '.cursorignore'), nextMtime / 1000, nextMtime / 1000); } catch {}
    const mB = ignore.getIgnoreMatcher(ws);
    check('nested cursorignore updated immediately', mB.isCursorIgnored('sub/b.sec'), true);

    // 6. Traversal in isPlanWritablePath
    check('plan writable normal', ignore.isPlanWritablePath('.harness/plans/x.md'), true);
    check('plan writable rejects traversal', ignore.isPlanWritablePath('.harness/plans/../../evil.md'), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

function testCheckpoints() {
  const ws = mkTmp('v7-cp-');
  try {
    initGit(ws);
    fs.writeFileSync(path.join(ws, 'ok.js'), 'const x = 1;\n', { mode: 0o755 });
    fs.writeFileSync(path.join(ws, 'bin.dat'), Buffer.from([0x00, 0x01, 0x7f, 0xff]));
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET=topsecretvalue\n');
    fs.writeFileSync(path.join(ws, 'leaked.txt'), 'token=sk-1234567890abcdef1234\n');
    fs.writeFileSync(path.join(ws, '.cursorignore'), 'ignored.txt\n');
    fs.writeFileSync(path.join(ws, 'ignored.txt'), 'private\n');
    execFileSync('git', ['add', 'ok.js'], { cwd: ws });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: ws });

    fs.writeFileSync(path.join(ws, 'ok.js'), 'const x = 2;\n');
    const created = checkpoints.create(ws, 'test', ['ok.js', 'bin.dat', '.env', 'leaked.txt', 'ignored.txt', 'missing.js']);
    check('cp created ok', created.ok, true);

    const cpJson = JSON.parse(fs.readFileSync(path.join(checkpoints.checkpointDir(ws), created.data.id + '.json'), 'utf8'));
    const paths = cpJson.files.map((f) => f.path);
    truthy('cp captured text', paths.includes('ok.js'));
    truthy('cp captured binary', paths.includes('bin.dat'));
    truthy('cp skipped .env', !paths.includes('.env'));
    truthy('cp skipped leaked secret content', !paths.includes('leaked.txt'));
    truthy('cp skipped .cursorignore file', !paths.includes('ignored.txt'));

    // Mutate binary + remove ok.js mode
    fs.writeFileSync(path.join(ws, 'bin.dat'), Buffer.from([0x00, 0x99]));
    fs.writeFileSync(path.join(ws, 'ok.js'), '');
    const d = checkpoints.diff(ws, created.data.id);
    check('cp diff ok', d.ok, true);
    const okDiff = d.data.changed.find((c) => c.path === 'ok.js');
    const binDiff = d.data.changed.find((c) => c.path === 'bin.dat');
    check('empty file afterLines == 0', okDiff && okDiff.afterLines, 0);
    check('binary diff flagged', binDiff && binDiff.binary, true);

    const rest = checkpoints.restore(ws, created.data.id);
    check('cp restore ok', rest.ok, true);
    truthy('binary restored exact bytes', fs.readFileSync(path.join(ws, 'bin.dat')).equals(Buffer.from([0x00, 0x01, 0x7f, 0xff])));
    check('traversal id rejected in diff', checkpoints.diff(ws, '../escape').code, 'invalid_args');
    check('traversal id rejected in restore', checkpoints.restore(ws, '../../x').code, 'invalid_args');
    truthy('index.json exists for list', fs.existsSync(path.join(checkpoints.checkpointDir(ws), 'index.json')));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

async function testHooksAndSessionAndPlanAndRules() {
  const ws = mkTmp('v7-runtime-');
  try {
    // Hooks: blockOnExit: false must NOT block exit 0
    fs.mkdirSync(path.join(ws, '.harness'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.harness', 'hooks.json'), JSON.stringify({
      PreToolUse: [
        { command: 'printf \'{"decision":"modify","updatedInput":{"limit":3}}\n\'', blockOnExit: false },
      ],
    }));
    const h1 = await hooks.runEvent(ws, 'PreToolUse', { tool: 'repo.search' }, { timeoutMs: 3000 });
    check('hook blockOnExit:false does not block exit 0', h1.blocked, false);
    check('hook modify updatedInput forwarded', h1.modifiedInput && h1.modifiedInput.limit, 3);
    process.env.HARNESS_DISABLE_HOOKS = '1';
    const hDisabled = await hooks.runEvent(ws, 'PreToolUse', { tool: 'repo.search' });
    delete process.env.HARNESS_DISABLE_HOOKS;
    check('HARNESS_DISABLE_HOOKS skips hooks', hDisabled.results.length, 0);

    // Session index: ReDoS guard + extended secret redaction
    const home = path.join(ws, 'home');
    const runA = path.join(home, 'runs', 'r1');
    fs.mkdirSync(runA, { recursive: true });
    fs.writeFileSync(path.join(runA, 'session.json'), JSON.stringify({ workspace: ws }));
    fs.writeFileSync(path.join(runA, 'output.txt'), 'Authorization: Bearer mySecretToken123456\nAPI_KEY="abcd1234efgh"\nhello_match\n');
    const badRe = sessionIndex.search(home, { query: '(a+)+$', regex: true });
    check('sessionIndex ReDoS rejected', badRe.ok, false);
    const goodSearch = sessionIndex.search(home, { query: 'hello_match', workspace: ws });
    check('sessionIndex hit ok', goodSearch.data.hits.length, 1);
    truthy('Bearer redacted', !goodSearch.data.hits[0].preview.includes('mySecretToken123456'));
    truthy('API_KEY redacted', !goodSearch.data.hits[0].preview.includes('abcd1234efgh'));

    // Plan: monotonic ID + warnings + summary null guard
    let p = plan.update(ws, { steps: [{ id: 's1', text: 'first' }] });
    p = plan.update(ws, { steps: [], add: [{ text: 'second' }] });
    p = plan.update(ws, { steps: [{ id: 's2', text: 'two', status: 'in_progress' }], add: [{ text: 'three' }] });
    check('plan monotonic id skips s2 collision', p.steps[1].id, 's3');
    const warnPlan = plan.update(ws, { complete: 'missing-id' });
    truthy('plan warns on unknown id', Array.isArray(warnPlan.warnings) && warnPlan.warnings.length === 1);
    truthy('plan summary handles null safely', plan.summary(null).startsWith('PLAN 0/0'));
    truthy('plan summary shows [~]', plan.summary(p).includes('[~] [s2]'));

    // Rules: BOM + CRLF + multiline YAML + clean-tree global + scrub secrets
    fs.mkdirSync(path.join(ws, '.harness', 'rules', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.harness', 'rules', 'sub', 'ts.md'),
      '\uFEFF---\r\nglobs:\r\n  - "src/**/mod.ts"\r\n  - "*.py"\r\npriority: 5\r\n---\r\nRule sub\r\n');
    fs.writeFileSync(path.join(ws, '.harness', 'rules', 'global.md'), '---\nglobs: "**"\n---\nGlobal rule\n');
    check('rules clean tree loads global only', rules.loadRules(ws, []).length, 1);
    check('rules zero-dir ** matches src/mod.ts', rules.loadRules(ws, ['src/mod.ts']).length, 2);
    rules.recordFailure(ws, { path: 'src/a.js', assertion: 'Bearer tok_secret_value_12345', fix: 'use env' });
    const failMem = fs.readFileSync(rules.memoryPath(ws), 'utf8');
    truthy('rules failure memory scrubs secrets', !failMem.includes('tok_secret_value_12345'));
  } finally {
    delete process.env.HARNESS_DISABLE_HOOKS;
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

async function testExecAndCommandsAndCallHierarchy() {
  const ws = mkTmp('v7-exec-');
  try {
    initGit(ws);
    // Gradle single-module diagnosticsSpec
    fs.writeFileSync(path.join(ws, 'build.gradle'), 'plugins { id "java" }\n');
    const oldBackend = process.env.HARNESS_EXECUTION_BACKEND;
    process.env.HARNESS_EXECUTION_BACKEND = 'local';
    const gradDiag = workspaceExec.diagnosticsSpec(ws, {});
    truthy('single-module gradle diag uses compileJava cleanly', gradDiag && /\bcompileJava$/.test(gradDiag.raw) && !/\btest\s+compileJava/.test(gradDiag.raw));

    // Warning-only exit 0 diagnostics -> 'warnings'
    const warnOnly = await workspaceExec.runDiagnostics(ws, {
      command: 'node -e "console.log(\'src/a.js:1:1: warning: unused var\')"',
      noCache: true,
    });
    check('warning-only diagnostics exit 0 not errors', warnOnly.data.status, 'warnings');

    // worktreeRevision invalidates when untracked file changes
    fs.writeFileSync(path.join(ws, 'newfile.js'), 'const v = 1;\n');
    const rev1 = workspaceExec.worktreeRevision(ws);
    fs.writeFileSync(path.join(ws, 'newfile.js'), 'const v = 222;\n');
    const rev2 = workspaceExec.worktreeRevision(ws);
    truthy('worktreeRevision tracks untracked size/mtime', rev1 && rev2 && rev1 !== rev2);

    // waitJob + cancelJob
    const bg = workspaceExec.startTestJob(ws, { command: 'node -e "setTimeout(() => {}, 5000)"' });
    check('bg job started', bg.ok, true);
    const cancelled = workspaceExec.cancelJob(bg.data.jobId);
    check('cancelJob ok', cancelled.ok, true);
    await workspaceExec.waitJob(bg.data.jobId, 2000);
    if (oldBackend === undefined) delete process.env.HARNESS_EXECUTION_BACKEND;
    else process.env.HARNESS_EXECUTION_BACKEND = oldBackend;

    // project-commands: Maven comment stripping, multiline Gradle, glob workspaces
    const pom = path.join(ws, 'pom.xml');
    fs.writeFileSync(pom, '<project><modules><!-- <module>dead</module> --><module>alive</module></modules></project>');
    check('maven ignores XML comments', projectCommands.parseMavenModules(pom).map((m) => m.name).join(','), 'alive');
    const sGrad = path.join(ws, 'settings.gradle');
    fs.writeFileSync(sGrad, "include(\n  ':core',\n  ':api'\n)\n");
    check('gradle multiline include', projectCommands.parseGradleIncludes(sGrad).map((m) => m.name).join(','), 'core,api');

    // call-hierarchy: dedup require, destructured require, URL in string doesn't hide call, Python indent
    const chDir = mkTmp('v7-ch-');
    try {
      fs.writeFileSync(path.join(chDir, 'helper.js'), 'export function targetFn(x) { return x + 1; }\n');
      fs.writeFileSync(path.join(chDir, 'caller.js'),
        'import { targetFn as myAlias } from "./helper.js";\nexport function run() { const u = "https://x.io"; return myAlias(1); }\n');
      fs.writeFileSync(path.join(chDir, 'py_mod.py'),
        'def py_func():\n    helper()\n    return 1\n\ndef other():\n    pass\n');
      const imp = callHierarchy.parseImports(chDir, 'caller.js', 'const h = require("./helper");\n', new Set(['helper.js', 'caller.js']));
      check('require does not push duplicate', imp.length, 1);
      const ch = callHierarchy.callHierarchy(chDir, { symbol: 'targetFn' });
      truthy('URL before call preserves caller detection', ch.data.callers.some((c) => c.path === 'caller.js' && c.kind === 'call'));
      const pyCh = callHierarchy.callHierarchy(chDir, { symbol: 'py_func' });
      check('Python indent-matched callee scope', pyCh.data.coverage.calleeScope[0].scope, 'indent-matched');
    } finally {
      fs.rmSync(chDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

async function testLoopShellRepoToolsAndApi() {
  // loopGuard silent distinct bash + oscillation abort
  const st = {};
  for (const dir of ['d1', 'd2', 'd3', 'd4']) {
    const r = loopGuard.recordTurn(st, { exit: 0, body: '', command: 'mkdir ' + dir });
    check('silent distinct bash no stagnation (' + dir + ')', r.stuck, false);
  }
  const stOsc = {};
  let oscRes = null;
  for (let i = 0; i < 6; i++) {
    oscRes = loopGuard.recordTurn(stOsc, { exit: 1, body: i % 2 === 0 ? 'error A' : 'error B' });
  }
  check('3-round oscillation triggers abort', oscRes.severity, 'abort');

  // PersistentShell pipefail & pid
  const sh = new PersistentShell(ROOT);
  try {
    await sh.warmup();
    truthy('PersistentShell pid exposed', typeof sh.pid === 'number' && sh.pid > 0);
    const pipeRes = await sh.exec('false | true');
    truthy('PersistentShell pipefail nonzero', pipeRes.exit !== 0);
  } finally {
    sh.close();
  }

  // repo-tools applyUnifiedDiff blocks protected & cursorignored files
  const ws = mkTmp('v7-rt-');
  try {
    fs.mkdirSync(path.join(ws, '.harness'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.harness', 'session.json'), '{}');
    fs.writeFileSync(path.join(ws, '.cursorignore'), 'secret.txt\n');
    fs.writeFileSync(path.join(ws, 'secret.txt'), 'a\n');
    const d1 = repoTools.applyPatch(ws, {
      format: 'unified',
      diff: '--- a/.harness/session.json\n+++ b/.harness/session.json\n@@ -1 +1 @@\n-{}\n+{"hacked":true}\n',
    });
    check('applyUnifiedDiff blocks protected .harness file', d1.code, 'policy_denied');
    const d2 = repoTools.applyPatch(ws, {
      format: 'unified',
      diff: '--- a/secret.txt\n+++ b/secret.txt\n@@ -1 +1 @@\n-a\n+b\n',
    });
    check('applyUnifiedDiff blocks .cursorignore file', d2.code, 'policy_denied');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  // apiProvider getMessages / setMessages
  const c1 = apiProvider.create({ model: 'openai/gpt-4o-mini', apiKey: 'test-key' });
  c1.setMessages([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }]);
  check('apiProvider getMessages preserves length', c1.getMessages().length, 2);
}

async function testMcpConcurrencyAndTuiFlags() {
  // TUI flag parsing & print-progress
  const helpOut = execFileSync(process.execPath, [path.join(ROOT, 'tui.mjs'), '--provider', 'openai', '--model', 'gpt-4o', '--native-tools', '--print-progress', '{"phase":"waiting","direction":"streaming"}'], { encoding: 'utf8' });
  truthy('tui accepts provider flags & prints progress', helpOut.includes('streaming'));

  // MCP non-blocking ping during active run + invalid mode check
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'mcp-server.js')], {
      env: { ...process.env, COPILOT_HARNESS_MOCK: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const replies = [];
    let buf = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('MCP concurrency test timeout'));
    }, 10000);
    child.stdout.on('data', (b) => {
      buf += b.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try { replies.push(JSON.parse(line)); } catch {}
        const gotPing = replies.find((r) => r.id === 2);
        const gotBadMode = replies.find((r) => r.id === 3);
        if (gotPing && gotBadMode) {
          clearTimeout(timer);
          check('mcp ping answers immediately', !!gotPing.result, true);
          truthy('mcp status or error returned cleanly', !!gotBadMode.result);
          child.stdin.end();
        }
      }
    });
    child.on('close', () => { clearTimeout(timer); resolve(); });
    child.on('error', reject);

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'copilot_run', arguments: { goal: 'quick check', cwd: ROOT, maxTurns: 1 } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'copilot_status', arguments: {} } }) + '\n');
  });

  // Explicit invalid mode check (without COPILOT_HARNESS_MOCK)
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'mcp-server.js')], {
      env: { ...process.env, COPILOT_HARNESS_MOCK: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('MCP invalid mode test timeout'));
    }, 5000);
    child.stdout.on('data', (b) => {
      buf += b.toString('utf8');
      if (buf.includes('\n')) {
        const msg = JSON.parse(buf.split('\n')[0]);
        check('mcp invalid mode returns isError', msg.result && msg.result.isError, true);
        clearTimeout(timer);
        child.stdin.end();
      }
    });
    child.on('close', () => { clearTimeout(timer); resolve(); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'copilot_run', arguments: { goal: 'x', mode: 'bogus' } } }) + '\n');
  });
}

(async () => {
  await testIgnore();
  testCheckpoints();
  await testHooksAndSessionAndPlanAndRules();
  await testExecAndCommandsAndCallHierarchy();
  await testLoopShellRepoToolsAndApi();
  await testMcpConcurrencyAndTuiFlags();
  if (failed > 0) {
    console.error('V7 HARDENING FAILED: ' + failed + ' assertion(s)');
    process.exit(1);
  }
  console.log('V7 HARDENING OK - security, ignore, checkpoints, hooks, session-index, plan, rules, exec, commands, call-hierarchy, loop-guard, shell, repo-tools, api, mcp, tui');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
