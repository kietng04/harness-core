'use strict';

/*
 * Workspace execution adapters for the typed tools.
 *
 * `workspace.test` and `workspace.diagnostics` share the same module-aware
 * command discovery as the prompt (`project-commands.js`). They only run when
 * HARNESS_EXECUTION_BACKEND is set, mirroring the existing policy gate.
 */

const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const projectCommands = require('./project-commands');
const subagents = require('./subagents');

function canonical(root) {
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
}

function isInside(root, abs) {
  const rel = path.relative(root, abs);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function toPosix(p) {
  return String(p).split(path.sep).join('/');
}

function requireBackend(tool) {
  if (process.env.HARNESS_EXECUTION_BACKEND) return null;
  return {
    ok: false,
    code: 'policy_unavailable',
    error: tool + ' needs HARNESS_EXECUTION_BACKEND with an approved execution backend',
  };
}

function pickCommand(workspace, args = {}, kind = 'test') {
  const goal = String(args.goal || '');
  const paths = Array.isArray(args.paths) ? args.paths.map(String)
    : (args.path ? [String(args.path)] : undefined);
  const found = projectCommands.collectProjectCommands(workspace, { goal, changedPaths: paths });
  const wantedModule = String(args.module || '').replace(/\\/g, '/');
  const wantedPath = String(args.path || '').replace(/\\/g, '/');
  let list = found.commands;
  if (kind === 'diagnostics') {
    list = list.filter((c) => ['maven', 'gradle', 'npm', 'go', 'cargo', 'pytest'].includes(c.kind));
  } else {
    list = list.filter((c) => !/^make\b/.test(c.raw || '') || true);
  }
  if (wantedModule) {
    const exact = list.filter((c) => c.module === wantedModule);
    if (exact.length) list = exact;
    else {
      const partial = list.filter((c) => c.module.includes(wantedModule) || c.cwd.includes(wantedModule));
      if (partial.length) list = partial;
    }
  }
  if (wantedPath) {
    const byPath = list.filter((c) => {
      const mod = String(c.module || '');
      return mod && (wantedPath === mod || wantedPath.startsWith(mod + '/'));
    });
    if (byPath.length) list = byPath;
  }
  if (!list.length) return null;
  return list[0];
}

function testSpec(workspace, args = {}) {
  if (args.command) {
    return {
      raw: String(args.command),
      cwd: canonical(workspace),
      kind: 'custom',
      module: String(args.module || ''),
      label: 'custom test command',
    };
  }
  return pickCommand(workspace, args, 'test');
}

function diagnosticsSpec(workspace, args = {}) {
  if (args.command) {
    return {
      raw: String(args.command),
      cwd: canonical(workspace),
      kind: 'custom',
      module: String(args.module || ''),
      label: 'custom diagnostics command',
    };
  }
  const base = pickCommand(workspace, args, 'diagnostics');
  if (!base) return null;
  let raw = base.raw;
  if (base.kind === 'maven') {
    raw = raw.replace(/\s+test\s*$/, ' -DskipTests compile');
    if (!/\bcompile\b/.test(raw)) raw = raw + ' -DskipTests compile';
  } else if (base.kind === 'gradle') {
    raw = raw.replace(/:test\s*$/, ':compileJava');
    if (!/\bcompileJava\b/.test(raw)) raw += ' compileJava';
  } else if (base.kind === 'npm') {
    const dir = base.cwd;
    if (fs.existsSync(path.join(dir, 'tsconfig.json'))) {
      raw = 'npx --no-install tsc --noEmit -p tsconfig.json';
    } else {
      const pkgFile = path.join(dir, 'package.json');
      let scripts = {};
      try { scripts = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).scripts || {}; } catch {}
      if (scripts.typecheck) raw = 'npm run typecheck';
      else if (scripts.lint) raw = 'npm run lint';
      else raw = 'node --check $(git diff --name-only --diff-filter=ACM | grep -E "\\.(js|mjs|cjs)$" | head -20)';
    }
  } else if (base.kind === 'go') {
    raw = 'go vet ./...';
  } else if (base.kind === 'cargo') {
    raw = 'cargo check -q';
  } else if (base.kind === 'pytest') {
    raw = 'python3 -m compileall -q .';
  }
  return { ...base, raw, label: 'diagnostics · ' + base.label };
}

function runCommand(spec, options = {}) {
  const cwd = options.cwd || spec.cwd;
  const timeoutMs = Math.max(1000, Math.min(Number(options.timeoutMs) || 120000, 600000));
  const maxBytes = options.maxBytes || 24000;
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let child;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      child = spawn('/bin/sh', ['-lc', spec.raw], {
        cwd,
        env: {
          ...process.env,
          HARNESS: '1',
          HARNESS_EXECUTION_BACKEND: process.env.HARNESS_EXECUTION_BACKEND || '',
        },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ code: null, signal: null, stdout, stderr: String(e.message), timedOut, durationMs: 0 });
      return;
    }
    child.stdout.on('data', (b) => { if (stdout.length < maxBytes * 2) stdout += b.toString('utf8'); });
    child.stderr.on('data', (b) => { if (stderr.length < maxBytes * 2) stderr += b.toString('utf8'); });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      finish({ code: null, signal: null, stdout, stderr: String(e.message), timedOut, durationMs: Date.now() - started });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      finish({ code, signal, stdout, stderr, timedOut, durationMs: Date.now() - started });
    });
  });
}

function tail(text, max) {
  const s = String(text || '');
  return s.length > max ? s.slice(-max) : s;
}

function normalizePath(workspace, raw) {
  let p = String(raw || '').replace(/\\/g, '/').replace(/^["']|["']$/g, '');
  if (path.isAbsolute(p)) {
    const rel = path.relative(canonical(workspace), p);
    if (isInside(canonical(workspace), p)) p = rel;
  }
  return p.replace(/^\.\//, '');
}

function parseDiagnostics(workspace, text) {
  const out = [];
  const seen = new Set();
  const push = (file, line, column, severity, message) => {
    const rel = normalizePath(workspace, file);
    if (!rel || rel.startsWith('..')) return;
    const key = rel + ':' + line + ':' + column + ':' + message;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ file: rel, line: Number(line) || null, column: Number(column) || null, severity, message: String(message).trim().slice(0, 500) });
  };
  let m;
  const javaMaven = /(?:^|\n)(?:\[ERROR\]\s+)?([^\s:\n]+\.java):\[(\d+),(\d+)\]\s+(.+)/g;
  while ((m = javaMaven.exec(text))) push(m[1], m[2], m[3], 'error', m[4]);
  const javaPlain = /(?:^|\n)([^\s:\n]+\.java):(\d+):\s*(?:error|warning):\s*(.+)/g;
  while ((m = javaPlain.exec(text))) push(m[1], m[2], '', /warning/.test(m[0]) ? 'warning' : 'error', m[3]);
  const tsParen = /(?:^|\n)([^\s:\n]+\.(?:ts|tsx|js|jsx))\((\d+),(\d+)\):\s*(error|warning)\s+TS\d+:\s*(.+)/g;
  while ((m = tsParen.exec(text))) push(m[1], m[2], m[3], m[4], m[5]);
  const generic = /(?:^|\n)([^\s:\n]+\.(?:ts|tsx|js|jsx|java|go|rs|py)):(\d+):(\d+):\s*(error|warning):\s*(.+)/g;
  while ((m = generic.exec(text))) push(m[1], m[2], m[3], m[4], m[5]);
  return out.slice(0, 100);
}

function parseTestFailures(text) {
  const out = [];
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    if (/^not ok\s+\d+/i.test(line) || /^\[ERROR\]\s+.{0,200}(?:Test|Tests).*?(?:Failures|Errors):/i.test(line)
      || /^\[ERROR\]\s+\S+\.\S+[:#]/.test(line) || /AssertionError|Assertion failed|expected .* but got/i.test(line)) {
      const t = line.trim();
      if (t && out.length < 20) out.push(t.slice(0, 400));
    }
  }
  return out;
}

const JOBS = new Map();

function worktreeRevision(workspace) {
  try {
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: workspace, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const diff = execFileSync('git', ['diff', '--binary'], {
      cwd: workspace, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return crypto.createHash('sha1').update(status).update('\n').update(diff).digest('hex');
  } catch {
    return '';
  }
}

function jobPublic(job) {
  return {
    jobId: job.id,
    status: job.status,
    command: job.command,
    module: job.module,
    startedAt: job.startedAt,
    durationMs: job.durationMs || null,
    revision: job.revision,
    currentRevision: job.currentRevision || null,
    stale: !!job.stale,
    result: job.result || null,
  };
}

function startTestJob(workspace, args = {}) {
  const spec = testSpec(workspace, args);
  if (!spec) return { ok: false, code: 'test_not_found', error: 'no test command found; pass module, path or command' };
  const id = 'job-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const startedAt = Date.now();
  const revision = worktreeRevision(workspace);
  const snap = subagents.snapshot(workspace);
  const relCwd = toPosix(path.relative(canonical(workspace), canonical(spec.cwd))) || '.';
  const runCwd = snap.ok ? (relCwd === '.' ? snap.root : path.join(snap.root, relCwd)) : spec.cwd;
  const job = {
    id,
    status: 'running',
    command: spec.raw,
    module: spec.module || '',
    cwd: spec.cwd,
    startedAt,
    revision,
    currentRevision: revision,
    stale: false,
    isolated: !!snap.ok,
    result: null,
  };
  JOBS.set(id, job);
  const timeoutMs = Number(args.timeoutMs) || 180000;
  runCommand({ ...spec, cwd: runCwd }, { cwd: runCwd, timeoutMs, maxBytes: Number(args.maxBytes) || 24000 })
    .then((res) => {
      const text = res.stdout + '\n' + res.stderr;
      const failures = parseTestFailures(text);
      job.status = res.timedOut ? 'timeout' : (res.code === 0 ? 'passed' : 'failed');
      job.durationMs = res.durationMs;
      job.currentRevision = worktreeRevision(workspace);
      job.stale = !!revision && !!job.currentRevision && revision !== job.currentRevision;
      job.result = {
        status: job.status,
        exitCode: res.code,
        signal: res.signal || null,
        timedOut: res.timedOut,
        durationMs: res.durationMs,
        command: spec.raw,
        cwd: relCwd,
        kind: spec.kind,
        module: spec.module || '',
        isolated: !!snap.ok,
        failures,
        outputTail: tail(text, 12000),
        revision,
      };
    })
    .catch((e) => {
      job.status = 'error';
      job.result = { status: 'error', error: String(e.message || e), revision, isolated: !!snap.ok };
    })
    .finally(() => {
      if (snap.ok) subagents.cleanup(workspace, snap.root);
    });
  return {
    ok: true,
    data: {
      ...jobPublic(job),
      background: true,
      isolated: !!snap.ok,
      hint: 'Poll with workspace.job {"jobId":"' + id + '"} or continue read-only work; the result is delivered next turn.',
    },
  };
}

function jobStatus(id) {
  const job = JOBS.get(String(id || ''));
  if (!job) return { ok: false, code: 'not_found', error: 'unknown job: ' + id };
  return { ok: true, data: jobPublic(job) };
}

async function waitJob(id, timeoutMs = 600000) {
  const job = JOBS.get(String(id || ''));
  if (!job) return { ok: false, code: 'not_found', error: 'unknown job: ' + id };
  if (job.status !== 'running') return { ok: true, data: jobPublic(job) };
  const deadline = Date.now() + Math.max(1000, timeoutMs);
  while (job.status === 'running' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { ok: true, data: jobPublic(job) };
}

function listJobs() {
  return { ok: true, data: { jobs: Array.from(JOBS.values()).slice(-10).map(jobPublic) } };
}

function takeCompletedJobs() {
  const out = [];
  for (const job of JOBS.values()) {
    if (job.status === 'running' || job.delivered) continue;
    job.delivered = true;
    out.push(jobPublic(job));
  }
  return out;
}

async function runTest(workspace, args = {}) {
  const denied = requireBackend('workspace.test');
  if (denied) return denied;
  if (args.background === true) return startTestJob(workspace, args);
  const spec = testSpec(workspace, args);
  if (!spec) return { ok: false, code: 'test_not_found', error: 'no test command found; pass module, path or command' };
  if (!isInside(canonical(workspace), canonical(spec.cwd))) {
    return { ok: false, code: 'out_of_scope', error: 'test cwd escapes workspace: ' + spec.cwd };
  }
  const timeoutMs = Number(args.timeoutMs) || 180000;
  const res = await runCommand(spec, { cwd: spec.cwd, timeoutMs, maxBytes: Number(args.maxBytes) || 24000 });
  const text = res.stdout + '\n' + res.stderr;
  const failures = parseTestFailures(text);
  const status = res.timedOut ? 'timeout' : (res.code === 0 ? 'passed' : 'failed');
  return {
    ok: true,
    data: {
      status,
      exitCode: res.code,
      signal: res.signal || null,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      command: spec.raw,
      cwd: toPosix(path.relative(canonical(workspace), spec.cwd)) || '.',
      kind: spec.kind,
      module: spec.module || '',
      failures,
      outputTail: tail(text, Number(args.maxBytes) || 12000),
      stdoutTail: tail(res.stdout, 6000),
      stderrTail: tail(res.stderr, 6000),
    },
  };
}

async function runDiagnostics(workspace, args = {}) {
  const denied = requireBackend('workspace.diagnostics');
  if (denied) return denied;
  const spec = diagnosticsSpec(workspace, args);
  if (!spec) return { ok: false, code: 'diagnostics_not_found', error: 'no diagnostics command found; pass module, path or command' };
  if (!isInside(canonical(workspace), canonical(spec.cwd))) {
    return { ok: false, code: 'out_of_scope', error: 'diagnostics cwd escapes workspace: ' + spec.cwd };
  }
  const res = await runCommand(spec, {
    cwd: spec.cwd,
    timeoutMs: Number(args.timeoutMs) || 180000,
    maxBytes: Number(args.maxBytes) || 24000,
  });
  const text = res.stdout + '\n' + res.stderr;
  const diagnostics = parseDiagnostics(workspace, text);
  const status = res.timedOut ? 'timeout' : (res.code === 0 && diagnostics.length === 0 ? 'clean' : 'errors');
  return {
    ok: true,
    data: {
      status,
      exitCode: res.code,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      command: spec.raw,
      cwd: toPosix(path.relative(canonical(workspace), spec.cwd)) || '.',
      kind: spec.kind,
      module: spec.module || '',
      diagnostics,
      outputTail: tail(text, Number(args.maxBytes) || 12000),
    },
  };
}

module.exports = {
  runTest,
  runDiagnostics,
  testSpec,
  diagnosticsSpec,
  parseDiagnostics,
  parseTestFailures,
  pickCommand,
  startTestJob,
  jobStatus,
  waitJob,
  listJobs,
  takeCompletedJobs,
  worktreeRevision,
};
