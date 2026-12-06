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

function copyFileFast(src, dst) {
  const flags = fs.constants && fs.constants.COPYFILE_FICLONE ? fs.constants.COPYFILE_FICLONE : 0;
  try {
    fs.copyFileSync(src, dst, flags);
  } catch {
    fs.copyFileSync(src, dst);
  }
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
      copyFileFast(src, dst);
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
    // Fast path: skip git diff + patch apply when working tree is clean
    const status = git(workspace, ['status', '--porcelain']).trim();
    if (status) {
      const diff = git(workspace, ['diff', 'HEAD', '--binary']);
      if (diff.trim()) {
        const patch = path.join(os.tmpdir(), 'subagent-' + process.pid + '-' + Date.now().toString(36) + '.patch');
        fs.writeFileSync(patch, diff);
        try { git(root, ['apply', '--whitespace=nowarn', patch]); } finally { try { fs.rmSync(patch, { force: true }); } catch {} }
      }
      copyUntracked(workspace, root);
    }
    // Symlink read-only dependency caches only. NEVER symlink mutable build output
    // dirs (`target`, `.gradle`, `build`, `dist`) — parallel `agent.race` candidates
    // compiling simultaneously would overwrite each other's class/artifact files!
    for (const rel of ['node_modules', 'test/node_modules', '.venv', 'venv']) {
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
    if (options.signal) {
      const onAbort = () => {
        try {
          if (child) {
            if (process.platform === 'win32') child.kill('SIGKILL');
            else process.kill(-child.pid, 'SIGKILL');
          }
        } catch { try { if (child) child.kill('SIGKILL'); } catch {} }
        finish({ code: null, stdout, stderr, aborted: true, timedOut: false });
      };
      if (options.signal.aborted) { onAbort(); return; }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    const appendHeadTail = (cur, chunk, max = 8 * 1024 * 1024) => {
      const next = cur + chunk;
      if (next.length <= max) return next;
      const head = Math.floor(max * 0.15);
      const tail = max - head - 32;
      return next.slice(0, head) + '\n...[subagent output truncated]...\n' + next.slice(-tail);
    };
    child.stdout.on('data', (b) => { stdout = appendHeadTail(stdout, b.toString('utf8')); });
    child.stderr.on('data', (b) => { stderr = appendHeadTail(stderr, b.toString('utf8')); });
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

const ROLE_GUIDANCE = {
  explore: 'Focus on fast codebase discovery using repo.locate, repo.outline, repo.search, and tool.batch. Return exact file:line citations and call paths.',
  reviewer: 'Act as a strict adversarial code reviewer. Inspect diffs, edge cases, race conditions, and missing test coverage with exact file:line evidence.',
  tester: 'Reproduce the failure or run targeted module tests and report exact failing assertions and root cause clues.',
  planner: 'Decompose the task into concrete minimal steps with affected files, risks, and exact test commands.',
};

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
    ROLE_GUIDANCE[role] || 'You are a subagent working on an isolated snapshot.',
    'Do not modify source files; gather findings and return DONE with a concise report.',
    '',
    'GOAL: ' + goal,
  ].join('\n');
  const provider = options.provider || 'edge';
  const roleModel = options.modelOverride
    || process.env['HARNESS_MODEL_' + role.toUpperCase()]
    || process.env.HARNESS_SUBAGENT_MODEL
    || options.model
    || '';
  const readOnlyRole = options.readonly !== false && (role === 'explore' || role === 'reviewer' || role === 'planner');
  const args = [
    '--provider', provider,
    '--workdir', snap.root,
    '--yolo',
    '--json',
    '--no-attach',
    '--max-turns', String(budgetTurns),
    '--max-turn-ms', String(Math.min(timeoutMs, 180000)),
    '--max-total-ms', String(timeoutMs),
    '--session', session,
    '--lang', 'en',
  ];
  if (readOnlyRole) args.push('--readonly');
  if (options.apiBase) args.push('--api-base', String(options.apiBase));
  if (options.nativeTools === true) args.push('--native-tools');
  args.push(childGoal);
  if (provider === 'opencode' || ['api', 'anthropic', 'openai', 'gemini'].includes(provider)) {
    args.splice(2, 0, '--model', roleModel);
    if (provider === 'opencode' && options.opencodeBin) {
      args.splice(args.indexOf('--workdir'), 0, '--opencode-bin', options.opencodeBin);
    }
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
    if (!result) {
      return { ok: false, code: 'subagent_failed', error: 'subagent produced no result', data };
    }
    return { ok: true, data };
  } finally {
    cleanup(workspace, snap.root);
    try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
  }
}

/*
 * Verifier-Guided Best-of-N Parallel Patch Racing (`agent.race`):
 * Runs N candidate strategies in isolated CoW snapshots simultaneously, tests
 * each against `verifyCommand`, immediately aborts all slower candidates the
 * moment the first candidate passes verification, extracts its clean `git diff`,
 * and optionally auto-applies the winning patch to `workspace`.
 */
function runVerifyShell(cwd, command, timeoutMs = 60000, signal = null) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    try {
      child = spawn('/bin/sh', ['-lc', command], {
        cwd,
        env: { ...process.env, HARNESS: '1', HARNESS_EXECUTION_BACKEND: process.env.HARNESS_EXECUTION_BACKEND || 'local' },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ exitCode: 1, stdout: '', stderr: String(e.message) });
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {}
      finish({ exitCode: 124, stdout, stderr, timedOut: true });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) {
      const onAbort = () => {
        try {
          if (process.platform === 'win32') child.kill('SIGKILL');
          else process.kill(-child.pid, 'SIGKILL');
        } catch {}
        finish({ exitCode: 130, stdout, stderr, aborted: true });
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (b) => { if (stdout.length < 1024 * 1024) stdout += b.toString('utf8'); });
    child.stderr.on('data', (b) => { if (stderr.length < 1024 * 1024) stderr += b.toString('utf8'); });
    child.on('close', (code) => finish({ exitCode: code == null ? 1 : code, stdout, stderr }));
    child.on('error', (e) => finish({ exitCode: 1, stdout, stderr: String(e.message) }));
  });
}

async function raceSubagents(workspace, options = {}) {
  if (process.env.HARNESS_SUBAGENT === '1') {
    return { ok: false, code: 'recursive_subagent', error: 'subagents cannot launch agent.race' };
  }
  const strategies = Array.isArray(options.strategies) ? options.strategies.slice(0, 6) : [];
  if (!strategies.length) {
    return { ok: false, code: 'invalid_args', error: 'strategies[] is required for agent.race' };
  }
  const verifyCommand = String(options.verifyCommand || '').trim();
  const timeoutMs = Math.max(5000, Math.min(Number(options.timeoutMs) || 180000, 900000));
  const started = Date.now();
  const ac = new AbortController();
  const candidateStates = new Array(strategies.length);
  let winner = null;
  let winningDiff = '';
  const snaps = [];

  const runCandidate = async (idx, strat) => {
    const label = String((strat && strat.id) || ('cand-' + (idx + 1)));
    if (ac.signal.aborted) {
      candidateStates[idx] = { id: label, status: 'cancelled' };
      return;
    }
    const snap = snapshot(workspace);
    if (!snap.ok) {
      candidateStates[idx] = { id: label, status: 'snapshot_failed', error: snap.error };
      return;
    }
    snaps.push(snap.root);
    try {
      let agentStatus = 'done';
      let summary = '';
      if (typeof strat.runner === 'function') {
        const res = await strat.runner(snap.root, strat, ac.signal);
        summary = res && res.summary ? String(res.summary) : '';
        if (res && res.ok === false) agentStatus = 'error';
      } else {
        const id = 'race-' + label + '-' + Date.now().toString(36);
        const home = path.join(options.parentHome || path.join(os.tmpdir(), 'harness-race-home'), id);
        fs.mkdirSync(home, { recursive: true });
        const provider = strat.provider || options.provider || 'api';
        const roleModel = strat.model || options.model || '';
        const args = [
          '--provider', provider,
          '--model', roleModel,
          '--workdir', snap.root,
          '--yolo', '--json', '--no-attach',
          '--max-turns', String(Math.max(1, Number(strat.budgetTurns || options.budgetTurns) || 8)),
          '--max-total-ms', String(timeoutMs),
          '--session', path.join(home, 'session.json'),
          '--lang', 'en',
        ];
        if (options.apiBase) args.push('--api-base', String(options.apiBase));
        if (options.nativeTools === true) args.push('--native-tools');
        args.push(String(strat.goal || options.goal || ''));
        const env = {
          ...process.env,
          HARNESS_HOME: home,
          HARNESS_SUBAGENT: '1',
          HARNESS_GIT: '0',
          HARNESS_EXECUTION_BACKEND: process.env.HARNESS_EXECUTION_BACKEND || 'local',
        };
        let childRes;
        try {
          childRes = await runChild(args, { cwd: snap.root, env, timeoutMs, signal: ac.signal });
        } finally {
          try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
        }
        if (childRes.aborted || ac.signal.aborted) {
          candidateStates[idx] = { id: label, status: 'cancelled' };
          return;
        }
        const parsed = parseResult(childRes.stdout);
        agentStatus = parsed ? parsed.status : 'error';
        summary = parsed && parsed.summary ? parsed.summary : '';
      }

      if (ac.signal.aborted) {
        candidateStates[idx] = { id: label, status: 'cancelled' };
        return;
      }

      let verifyOk = agentStatus === 'done';
      let verifyExit = verifyOk ? 0 : 1;
      if (verifyCommand) {
        const v = await runVerifyShell(snap.root, verifyCommand, Math.min(timeoutMs, 60000), ac.signal);
        verifyExit = v.exitCode;
        verifyOk = !v.aborted && v.exitCode === 0;
      }

      let diff = '';
      try {
        git(snap.root, ['add', '-N', '.'], 10000);
        diff = git(snap.root, ['diff', 'HEAD', '--binary'], 15000);
      } catch {}

      candidateStates[idx] = {
        id: label,
        status: verifyOk ? 'passed' : 'failed',
        verifyExit,
        diffBytes: Buffer.byteLength(diff),
        durationMs: Date.now() - started,
        summary: summary.slice(0, 500),
      };

      if (verifyOk && !winner) {
        winner = candidateStates[idx];
        winningDiff = diff;
        ac.abort(); // Immediately cancel all remaining slower candidates!
      }
    } finally {
      cleanup(workspace, snap.root);
    }
  };

  await Promise.all(strategies.map((s, i) => runCandidate(i, s)));

  let applied = false;
  if (winner && options.autoApply === true && winningDiff.trim()) {
    const patchFile = path.join(os.tmpdir(), 'race-win-' + process.pid + '-' + Date.now().toString(36) + '.patch');
    fs.writeFileSync(patchFile, winningDiff);
    try {
      git(workspace, ['apply', '--whitespace=nowarn', patchFile], 15000);
      applied = true;
    } catch {}
    try { fs.rmSync(patchFile, { force: true }); } catch {}
  }

  const changed = [];
  if (winningDiff) {
    const seenFiles = new Set();
    for (const line of winningDiff.split(/\r?\n/)) {
      const m = /^(?:\+\+\+ b\/|--- a\/)(.+)$/.exec(line);
      if (!m) continue;
      const f = String(m[1]).replace(/^"|"$/g, '');
      if (f && f !== '/dev/null' && !seenFiles.has(f)) {
        seenFiles.add(f);
        changed.push(f);
      }
    }
  }

  for (const s of snaps) cleanup(workspace, s);

  const cancelledCount = candidateStates.filter((c) => c && c.status === 'cancelled').length;
  return {
    ok: !!winner,
    ...(winner ? {} : { code: 'race_failed', error: 'no candidate strategy passed verification' }),
    data: {
      winner,
      diff: winningDiff,
      changed,
      applied,
      cancelledCount,
      candidates: candidateStates,
      wallMs: Date.now() - started,
    },
  };
}

module.exports = { spawnSubagent, raceSubagents, snapshot, cleanup, prune };
