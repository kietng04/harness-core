'use strict';

/*
 * Benchmark plumbing for SWE-PolyBench Verified.
 *
 * The agent only ever sees a clean checkout of the dataset's base commit and
 * the issue text. The hidden test patch and the solution patch stay in
 * bench/private/ and are applied by the grader in a separate checkout.
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const BENCH = path.join(ROOT, 'bench');
const CACHE = path.join(BENCH, 'cache');
const RUNS = path.join(BENCH, 'runs');
const PRIVATE = path.join(BENCH, 'private');
const TOOLS = path.join(BENCH, 'tools');
const NODE16 = path.join(TOOLS, 'node-v16.20.2-darwin-arm64', 'bin');
const JAVA11 = '/opt/homebrew/opt/openjdk@11/libexec/openjdk.jdk/Contents/Home';

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function loadTasks() {
  return readJson(path.join(BENCH, 'tasks.json'));
}

function taskById(tasks, id) {
  return (tasks.tasks || []).find((t) => t.id === id) || null;
}

function repoSlug(repo) {
  return repo.replace('/', '__');
}

function bareRepo(repo) {
  return path.join(CACHE, 'repos', repoSlug(repo) + '.git');
}

function childEnv(extra = {}) {
  const pathParts = [NODE16, path.join(JAVA11, 'bin'), process.env.PATH || ''];
  return {
    ...process.env,
    JAVA_HOME: JAVA11,
    PATH: pathParts.filter(Boolean).join(path.delimiter),
    CI: '1',
    ...extra,
  };
}

function runCapture(command, args, options = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let child;
    const cap = options.maxBytes || 32 * 1024 * 1024;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      child = spawn(command, args, {
        cwd: options.cwd || ROOT,
        env: options.env || childEnv(),
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ code: null, signal: null, stdout, stderr: String(e.message), timedOut, durationMs: 0 });
      return;
    }
    child.stdout.on('data', (b) => {
      if (stdout.length < cap) stdout += b.toString('utf8');
    });
    child.stderr.on('data', (b) => {
      if (stderr.length < cap) stderr += b.toString('utf8');
    });
    const timer = options.timeoutMs ? setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']);
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, options.timeoutMs) : null;
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      finish({ code: null, signal: null, stdout, stderr: String(e.message), timedOut, durationMs: Date.now() - started });
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      finish({ code, signal, stdout, stderr, timedOut, durationMs: Date.now() - started });
    });
  });
}

function git(args, cwd, options = {}) {
  return runCapture('git', args, { cwd, ...options });
}

async function ensureBareRepo(repo) {
  const target = bareRepo(repo);
  if (fs.existsSync(path.join(target, 'HEAD'))) return target;
  ensureDir(path.dirname(target));
  const res = await runCapture('git', ['clone', '--bare', '-q',
    'https://github.com/' + repo + '.git', target], { timeoutMs: 15 * 60 * 1000 });
  if (res.code !== 0) {
    throw new Error('git clone --bare ' + repo + ' failed: ' + (res.stderr || res.stdout).slice(-2000));
  }
  return target;
}

async function sanitizeGit(dir, commit) {
  // The dataset's Dockerfile removes future refs for a reason: the fix commit
  // is often reachable from a branch/tag in the clone. Leaving it in place lets
  // the model read the gold patch with `git log/show` instead of solving.
  let current = '';
  try {
    const r = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir);
    current = String(r.stdout || '').trim();
  } catch {}
  await git(['remote', 'remove', 'origin'], dir);
  const refs = await git(['for-each-ref', '--format=%(refname)'], dir);
  for (const ref of String(refs.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    if (ref === 'refs/heads/' + current) continue;
    await git(['update-ref', '-d', ref], dir);
  }
  await git(['branch', '--unset-upstream'], dir);
  await git(['reflog', 'expire', '--expire=now', '--all'], dir);
  await git(['gc', '--prune=now', '--quiet'], dir);
  const branch = '_benchmark';
  await git(['checkout', '-q', '-B', branch], dir);
  return branch;
}

async function cloneAt(repo, commit, dir) {
  const bare = await ensureBareRepo(repo);
  fs.rmSync(dir, { recursive: true, force: true });
  ensureDir(path.dirname(dir));
  const clone = await git(['clone', '-q', bare, dir], ROOT);
  if (clone.code !== 0) throw new Error('clone failed: ' + clone.stderr.slice(-2000));
  const checkout = await git(['checkout', '-q', commit], dir);
  if (checkout.code !== 0) throw new Error('checkout ' + commit + ' failed: ' + checkout.stderr.slice(-2000));
  await git(['config', 'user.email', 'benchmark@example.com'], dir);
  await git(['config', 'user.name', 'Benchmark'], dir);
  await sanitizeGit(dir, commit);
  const excludes = [
    '.harness/',
    'node_modules/',
    'target/',
    'build/',
    'dist/',
    '.opencode/',
    '*.log',
  ].join('\n') + '\n';
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), excludes);
  return dir;
}

function testPatchPath(task) {
  return path.join(PRIVATE, task.testPatch);
}

function solutionPatchPath(task) {
  return path.join(PRIVATE, task.solutionPatch);
}

function testPatchText(task) {
  return fs.readFileSync(testPatchPath(task), 'utf8');
}

function mavenModule(task) {
  for (const line of testPatchText(task).split('\n')) {
    if (!line.startsWith('+++ b/')) continue;
    const p = line.slice(6);
    const idx = p.indexOf('/src/test/');
    if (idx > 0) return p.slice(0, idx);
    if (p.startsWith('src/test/')) return '';
  }
  return '';
}

function testClasses(task) {
  const classes = new Set();
  for (const name of task.f2p || []) {
    const i = name.lastIndexOf('.');
    if (i > 0) classes.add(name.slice(0, i));
  }
  return Array.from(classes);
}

function buildTestCommand(task) {
  if (task.language === 'Java') {
    const module = mavenModule(task);
    const classes = testClasses(task).join(',');
    const args = ['-q'];
    if (module) args.push('-pl', module, '-am');
    if (classes) {
      args.push('-Dtest=' + classes);
      args.push('-DfailIfNoTests=false');
      args.push('-Dsurefire.failIfNoSpecifiedTests=false');
    }
    args.push('test');
    return { command: 'mvn', args, cwd: '.', label: 'mvn ' + args.join(' ') };
  }
  if (task.language === 'JavaScript' || task.language === 'TypeScript') {
    return {
      command: 'npm',
      args: ['test', ...(task.testArgs || [])],
      cwd: '.',
      label: 'npm test' + ((task.testArgs || []).length ? ' ' + task.testArgs.join(' ') : ''),
    };
  }
  throw new Error('unsupported language: ' + task.language);
}

function nodeModulesCache(task) {
  return path.join(CACHE, 'node_modules', task.id, 'node_modules');
}

async function ensureNodeModules(task, workspace) {
  if (!['JavaScript', 'TypeScript'].includes(task.language)) return null;
  const cache = nodeModulesCache(task);
  if (!fs.existsSync(path.join(cache, '.benchmark-installed'))) {
    // Install once in a throwaway checkout so package-lock changes never leak
    // into the agent's git diff.
    const prep = workspace + '.prep';
    await cloneAt(task.repo, task.baseCommit, prep);
    const res = await runCapture('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--force'], {
      cwd: prep,
      env: childEnv(),
      timeoutMs: 15 * 60 * 1000,
    });
    if (res.code !== 0) {
      throw new Error('npm install failed for ' + task.id + ': ' + (res.stderr || res.stdout).slice(-3000));
    }
    fs.rmSync(cache, { recursive: true, force: true });
    ensureDir(path.dirname(cache));
    fs.renameSync(path.join(prep, 'node_modules'), cache);
    fs.writeFileSync(path.join(cache, '.benchmark-installed'), new Date().toISOString() + '\n');
    fs.rmSync(prep, { recursive: true, force: true });
  }
  const link = path.join(workspace, 'node_modules');
  fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(cache, link, 'dir');
  return cache;
}

function xmlUnescape(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseJavaResults(root) {
  const results = {};
  const files = [];
  function walk(dir, depth) {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (/^TEST-.*\.xml$/.test(e.name)) files.push(p);
    }
  }
  walk(root, 0);
  for (const file of files) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const re = /<testcase\b([^>]*?)(\/?)>/g;
    let m;
    while ((m = re.exec(text))) {
      const attrs = m[1] || '';
      const selfClosing = m[2] === '/';
      let body = '';
      if (!selfClosing) {
        const end = text.indexOf('</testcase>', re.lastIndex);
        if (end >= 0) {
          body = text.slice(re.lastIndex, end);
          re.lastIndex = end + '</testcase>'.length;
        }
      }
      const nameM = attrs.match(/\bname="([^"]*)"/);
      const classM = attrs.match(/\bclassname="([^"]*)"/);
      if (!nameM) continue;
      const name = xmlUnescape(nameM[1]);
      const cls = classM ? xmlUnescape(classM[1]) : '';
      const id = cls ? cls + '.' + name : name;
      const skipped = /<skipped\b/.test(body);
      const failed = /<(failure|error)\b/.test(body);
      results[id] = skipped ? 'skipped' : (failed ? 'fail' : 'pass');
    }
  }
  return results;
}

function normalizeTestName(name) {
  let s = String(name || '').trim();
  s = s.replace(/^(not ok|ok)\s+\d+\s+/i, '');
  s = s.replace(/\s+#\s*(TODO|SKIP)\b.*$/i, '');
  s = s.replace(/^\d+\s+/, '');
  return s.trim();
}

function parseTapResults(text) {
  const results = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^(not ok|ok)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const raw = m[3];
    const name = normalizeTestName(m[1] + ' ' + m[2] + ' ' + raw);
    const todo = /#\s*(TODO|SKIP)\b/i.test(raw);
    results[name] = todo ? 'skipped' : (m[1] === 'ok' ? 'pass' : 'fail');
  }
  return results;
}

function parseResults(task, text, workspace) {
  return task.language === 'Java'
    ? parseJavaResults(workspace)
    : parseTapResults(text);
}

function checkResults(task, results, baseline = null) {
  const f2pFailed = [];
  const f2pSkipped = [];
  const f2pMissing = [];
  for (const name of task.f2p || []) {
    const status = results[name] || results[normalizeTestName(name)];
    if (!status) f2pMissing.push(name);
    else if (status === 'skipped') f2pSkipped.push(name);
    else if (status !== 'pass') f2pFailed.push(name);
  }
  const p2pRegressions = [];
  const p2pMissing = [];
  for (const name of task.p2p || []) {
    const key = results[name] ? name : normalizeTestName(name);
    const status = results[key];
    const base = baseline && baseline.p2p ? (baseline.p2p[key] || baseline.p2p[name]) : 'pass';
    if (base !== 'pass') continue;
    if (!status) p2pMissing.push(name);
    else if (status !== 'pass') p2pRegressions.push(name);
  }
  return {
    pass: f2pFailed.length === 0 && f2pMissing.length === 0 && p2pRegressions.length === 0 && p2pMissing.length === 0,
    f2p: {
      total: (task.f2p || []).length,
      failed: f2pFailed.slice(0, 12),
      skipped: f2pSkipped.slice(0, 12),
      missing: f2pMissing.slice(0, 12),
    },
    p2p: {
      total: (task.p2p || []).length,
      regressions: p2pRegressions.slice(0, 12),
      missing: p2pMissing.slice(0, 12),
    },
    counts: {
      results: Object.keys(results).length,
      f2pFailed: f2pFailed.length + f2pMissing.length + f2pSkipped.length,
      p2pRegressions: p2pRegressions.length + p2pMissing.length,
    },
  };
}

async function applyPatch(workspace, patchFile) {
  const check = await git(['apply', '--check', '--whitespace=nowarn', patchFile], workspace);
  if (check.code !== 0) return { ok: false, error: (check.stderr || check.stdout).slice(-3000) };
  const apply = await git(['apply', '--whitespace=nowarn', patchFile], workspace);
  if (apply.code !== 0) return { ok: false, error: (apply.stderr || apply.stdout).slice(-3000) };
  return { ok: true };
}

async function runTestCommand(task, workspace, logFile, timeoutMs) {
  const spec = buildTestCommand(task);
  const res = await runCapture(spec.command, spec.args, {
    cwd: path.join(workspace, spec.cwd),
    env: childEnv(),
    timeoutMs,
  });
  ensureDir(path.dirname(logFile));
  fs.writeFileSync(logFile, [
    '# task: ' + task.id,
    '# command: ' + spec.command + ' ' + spec.args.join(' '),
    '# cwd: ' + workspace,
    '# exit: ' + (res.code == null ? '-' : res.code),
    '# timed_out: ' + res.timedOut,
    '# duration_ms: ' + res.durationMs,
    '',
    '--- stdout ---',
    res.stdout,
    '--- stderr ---',
    res.stderr,
  ].join('\n'));
  return { spec, res, text: res.stdout + '\n' + res.stderr };
}

async function calibrateTask(task, options, runDir) {
  const dir = path.join(runDir, 'calibration', task.id);
  await cloneAt(task.repo, task.baseCommit, dir);
  await ensureNodeModules(task, dir);
  const patch = await applyPatch(dir, testPatchPath(task));
  if (!patch.ok) return { task: task.id, status: 'error', error: 'test patch: ' + patch.error };
  const test = await runTestCommand(task, dir, path.join(runDir, 'calibration', task.id + '.test.log'), options.testTimeoutMs);
  const results = parseResults(task, test.text, dir);
  return {
    task: task.id,
    status: 'ok',
    testCommand: test.spec.label,
    durationMs: test.res.durationMs,
    exitCode: test.res.code,
    timedOut: test.res.timedOut,
    f2p: Object.fromEntries((task.f2p || []).map((n) => [n, results[n] || 'missing'])),
    p2p: Object.fromEntries((task.p2p || []).map((n) => [n, results[n] || results[normalizeTestName(n)] || 'missing'])),
  };
}

async function validateSolution(task, options, runDir) {
  const dir = path.join(runDir, 'solution', task.id);
  await cloneAt(task.repo, task.baseCommit, dir);
  await ensureNodeModules(task, dir);
  const sol = await applyPatch(dir, solutionPatchPath(task));
  if (!sol.ok) return { task: task.id, status: 'error', error: 'solution patch: ' + sol.error };
  const patch = await applyPatch(dir, testPatchPath(task));
  if (!patch.ok) return { task: task.id, status: 'error', error: 'test patch: ' + patch.error };
  const test = await runTestCommand(task, dir, path.join(runDir, 'solution', task.id + '.test.log'), options.testTimeoutMs);
  const results = parseResults(task, test.text, dir);
  const check = checkResults(task, results, null);
  return {
    task: task.id,
    status: check.pass ? 'pass' : 'fail',
    testCommand: test.spec.label,
    durationMs: test.res.durationMs,
    exitCode: test.res.code,
    timedOut: test.res.timedOut,
    check,
  };
}

async function gradeTask(task, agentPatch, baseline, options, runDir) {
  const dir = path.join(runDir, 'grade', task.id);
  await cloneAt(task.repo, task.baseCommit, dir);
  await ensureNodeModules(task, dir);
  if (!agentPatch || !agentPatch.trim()) {
    return { status: 'fail', reason: 'empty_agent_patch', check: null };
  }
  const patchFile = path.join(runDir, 'grade', task.id + '.agent.patch');
  ensureDir(path.dirname(patchFile));
  fs.writeFileSync(patchFile, agentPatch);
  const applied = await applyPatch(dir, patchFile);
  if (!applied.ok) {
    return { status: 'fail', reason: 'agent_patch_conflict', error: applied.error, check: null };
  }
  const testPatch = await applyPatch(dir, testPatchPath(task));
  if (!testPatch.ok) {
    return { status: 'fail', reason: 'test_patch_conflict', error: testPatch.error, check: null };
  }
  const test = await runTestCommand(task, dir, path.join(runDir, 'grade', task.id + '.test.log'), options.testTimeoutMs);
  const results = parseResults(task, test.text, dir);
  const check = checkResults(task, results, baseline);
  return {
    status: check.pass ? 'pass' : 'fail',
    reason: check.pass ? '' : 'tests_failed',
    testCommand: test.spec.label,
    durationMs: test.res.durationMs,
    exitCode: test.res.code,
    timedOut: test.res.timedOut,
    check,
  };
}

function buildGoal(task) {
  let issue = String(task.problemStatement || '').trim().slice(0, 20000);
  // SWE-PolyBench occasionally stores the issue body twice (title + body
  // repeated byte-for-byte). Do not spend prompt tokens on the duplicate.
  if (issue.length > 200) {
    const half = Math.floor(issue.length / 2);
    if (issue.slice(0, half).trim() === issue.slice(half).trim()) issue = issue.slice(0, half).trim();
  }
  return [
    'Fix the issue below in this repository.',
    '',
    issue,
    '',
    'Rules:',
    '- Work only inside the workspace.',
    '- Make the smallest source change that fixes the behavior.',
    '- Run the test command for the module that contains your change and report its output.',
    '- Do not edit test files or benchmark files.',
    '- Reply DONE only after the relevant tests pass; otherwise keep debugging.',
  ].join('\n');
}

function relativeToRoot(p) {
  return path.relative(ROOT, p).split(path.sep).join('/');
}

module.exports = {
  ROOT, BENCH, CACHE, RUNS, PRIVATE, TOOLS, NODE16, JAVA11,
  ensureDir, readJson, writeJson, loadTasks, taskById,
  runCapture, git, ensureBareRepo, cloneAt, childEnv,
  testPatchPath, solutionPatchPath,
  ensureNodeModules, buildTestCommand, parseResults, checkResults,
  calibrateTask, validateSolution, gradeTask, buildGoal,
  applyPatch, runTestCommand, relativeToRoot,
  normalizeTestName,
};
