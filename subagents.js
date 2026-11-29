'use strict';

/*
 * Provider-backed subagent.
 *
 * Creates a git worktree snapshot of the current workspace (including tracked
 * dirty changes and untracked files), then runs a child `agent.js` with its own
 * harness home, session id, worktree and turn/time budget. The parent receives
 * only the child's final report, not its transcript.
 */

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const AGENT = path.join(__dirname, 'agent.js');
const ACTIVE_SNAPSHOTS = new Set();

function cleanup(workspace, root) {
  ACTIVE_SNAPSHOTS.delete(root);
  try { git(workspace, ['worktree', 'remove', '--force', root], 30000); } catch {}
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

function prune(workspace, options = {}) {
  const maxAgeMs = Math.max(60000, Number(options.maxAgeMs) || 6 * 3600 * 1000);
  const now = Date.now();
  let removed = 0;
  let entries = [];
  try { entries = fs.readdirSync(os.tmpdir(), { withFileTypes: true }); } catch { return { removed }; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^harness-subagent-/.test(entry.name)) continue;
    const dir = path.join(os.tmpdir(), entry.name);
    if (ACTIVE_SNAPSHOTS.has(dir)) continue;
    let age = 0;
    try { age = now - fs.statSync(dir).mtimeMs; } catch { continue; }
    if (age < maxAgeMs) continue;
    try { git(workspace, ['worktree', 'remove', '--force', dir], 30000); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); removed++; } catch {}
  }
  try { git(workspace, ['worktree', 'prune'], 30000); } catch {}
  return { removed };
}

process.on('exit', () => {
  for (const root of [...ACTIVE_SNAPSHOTS]) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

function git(workspace, args, timeout = 15000) {
  return execFileSync('git', args, {
    cwd: workspace,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function copyUntracked(workspace, target) {
  let list = '';
  try {
    list = git(workspace, ['ls-files', '--others', '--exclude-standard', '-z']);
  } catch {
    return;
  }
  for (const rel of list.split('\0').filter(Boolean)) {
    if (rel.startsWith('.harness/')) continue;
    const src = path.resolve(workspace, rel);
    const dst = path.resolve(target, rel);
    if (!dst.startsWith(path.resolve(target) + path.sep)) continue;
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    } catch {}
  }
}

function snapshot(workspace) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-subagent-'));
  try {
    git(workspace, ['worktree', 'add', '--detach', root, 'HEAD'], 30000);
  } catch (e) {
    fs.rmSync(root, { recursive: true, force: true });
    return { ok: false, error: 'cannot create worktree: ' + String(e.stderr || e.message || e).slice(-1200) };
  }
  try {
    const diff = git(workspace, ['diff', 'HEAD', '--binary']);
    if (diff.trim()) {
      const patch = path.join(os.tmpdir(), 'subagent-' + process.pid + '.patch');
      fs.writeFileSync(patch, diff);
      try { git(root, ['apply', '--whitespace=nowarn', patch]); } finally { try { fs.rmSync(patch, { force: true }); } catch {} }
    }
    copyUntracked(workspace, root);
    for (const rel of ['node_modules', 'test/node_modules']) {
      const src = path.join(workspace, rel);
      const dst = path.join(root, rel);
      try {
        if (fs.existsSync(src) && !fs.existsSync(dst)) {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.symlinkSync(fs.realpathSync(src), dst, 'dir');
        }
      } catch {}
    }
    ACTIVE_SNAPSHOTS.add(root);
    return { ok: true, root };
  } catch (e) {
    try { git(workspace, ['worktree', 'remove', '--force', root], 30000); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
    return { ok: false, error: 'cannot snapshot workspace: ' + String(e.message || e) };
  }
}

function parseResult(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('__HARNESS_RESULT__')) continue;
    try { return JSON.parse(lines[i].slice('__HARNESS_RESULT__'.length)); } catch { return null; }
  }
  return null;
}

function runChild(args, options = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      child = spawn(process.execPath, [AGENT, ...args], {
        cwd: options.cwd,
        env: options.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ code: null, stdout, stderr: String(e.message), timedOut: false });
      return;
    }
    child.stdout.on('data', (b) => { if (stdout.length < 8 * 1024 * 1024) stdout += b.toString('utf8'); });
    child.stderr.on('data', (b) => { if (stderr.length < 8 * 1024 * 1024) stderr += b.toString('utf8'); });
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch { try { child.kill('SIGKILL'); } catch {} }
      finish({ code: null, stdout, stderr, timedOut: true });
    }, options.timeoutMs || 180000);
    child.on('error', (e) => { clearTimeout(timer); finish({ code: null, stdout, stderr: String(e.message), timedOut: false }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      finish({ code, signal, stdout, stderr, timedOut: false });
    });
  });
}

async function spawnSubagent(workspace, options = {}) {
  if (process.env.HARNESS_SUBAGENT === '1') {
    return { ok: false, code: 'recursive_subagent', error: 'subagents cannot spawn subagents' };
  }
  const role = String(options.role || 'explore').toLowerCase();
  const goal = String(options.goal || options.query || '').trim();
  if (!goal) return { ok: false, code: 'invalid_args', error: 'goal is required for agent.spawn' };
  const snap = snapshot(workspace);
  if (!snap.ok) return { ok: false, code: 'subagent_unavailable', error: snap.error };
  const id = 'sub-' + Date.now().toString(36) + '-' + Math.random().toString(16).slice(2, 6);
  const home = path.join(options.parentHome || path.join(os.tmpdir(), 'harness-subagent-home'), id);
  fs.mkdirSync(home, { recursive: true });
  const session = path.join(home, 'session.json');
  const budgetTurns = Math.max(1, Math.min(Number(options.budgetTurns) || 6, 20));
  const timeoutMs = Math.max(10000, Math.min(Number(options.timeoutMs) || 180000, 900000));
  const childGoal = [
    'SUBAGENT ROLE: ' + role,
    'You are a subagent working on an isolated snapshot.',
    'Do not modify source files; gather findings and return DONE with a concise report.',
    '',
    'GOAL: ' + goal,
  ].join('\n');
  const args = [
    '--provider', options.provider || 'edge',
    '--workdir', snap.root,
    '--yolo',
    '--json',
    '--no-attach',
    '--max-turns', String(budgetTurns),
    '--max-turn-ms', String(Math.min(timeoutMs, 180000)),
    '--max-total-ms', String(timeoutMs),
    '--session', session,
    '--lang', 'en',
    childGoal,
  ];
  if (options.provider === 'opencode') {
    args.splice(2, 0, '--model', options.model || '');
    if (options.opencodeBin) args.splice(args.indexOf('--workdir'), 0, '--opencode-bin', options.opencodeBin);
  }
  const env = {
    ...process.env,
    HARNESS_HOME: home,
    HARNESS_SUBAGENT: '1',
    HARNESS_LANG: 'en',
    HARNESS_GIT: '0',
    HARNESS_FORCE_MODE: 'build',
    HARNESS_EXECUTION_BACKEND: process.env.HARNESS_EXECUTION_BACKEND || 'local',
    MAX_TURNS: String(budgetTurns),
    MAX_TOTAL_MS: String(timeoutMs),
  };
  let res;
  try {
    res = await runChild(args, { cwd: snap.root, env, timeoutMs: timeoutMs + 10000 });
  } finally {
    // cleanup after parsing below; keep the snapshot until the child exits
  }
  const result = parseResult(res.stdout);
  const summary = result && result.summary ? result.summary : '';
  const status = result ? result.status : (res.timedOut ? 'timed_out' : 'error');
  const data = {
    subagent: role,
    id,
    status,
    turns: result ? result.turns : null,
    summary,
    report: summary.split(/\r?\n/).slice(0, 20).join('\n').slice(0, 5000),
    sessionID: result && result.provider ? result.provider.sessionID : null,
    snapshotRemoved: true,
    exitCode: res.code,
    timedOut: res.timedOut,
    stderrTail: String(res.stderr || '').slice(-2000),
  };
  cleanup(workspace, snap.root);
  try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
  if (!result) {
    return { ok: false, code: 'subagent_failed', error: 'subagent produced no result', data };
  }
  return { ok: true, data };
}

module.exports = { spawnSubagent, snapshot, cleanup, prune };
