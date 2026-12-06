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
const contextEngine = require('./context-engine');
const ignore = require('./ignore');
const osSandbox = require('./os-sandbox');

function canonical(root) {
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
}

function isInside(root, abs) {
  return ignore.isInside(root, abs);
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
  }
  if (wantedModule) {
    const exact = list.filter((c) => c.module === wantedModule);
    if (exact.length) list = exact;
    else {
      const seg = list.filter((c) => path.posix.basename(c.module) === wantedModule);
      if (seg.length) list = seg;
      else {
        const partial = list.filter((c) => c.module.includes(wantedModule) || c.cwd.includes(wantedModule));
        if (partial.length) list = partial;
      }
    }
  }
  if (wantedPath) {
    const nonRoot = list.filter((c) => {
      const mod = String(c.module || '');
      return mod && mod !== '.' && (wantedPath === mod || wantedPath.startsWith(mod + '/'));
    });
    if (nonRoot.length) list = nonRoot;
    else {
      const rootFallback = list.filter((c) => c.module === '.');
      if (rootFallback.length) list = rootFallback;
    }
  }
  if (!list.length) return null;
  return list[0];
}

function shellSafeFilter(raw) {
  const s = String(raw || '').trim();
  if (!s || /[;&|`$<>()\n\r\\]/.test(s)) return '';
  if (!/^[A-Za-z0-9_./:*# -]+$/.test(s)) return '';
  return /^[A-Za-z0-9_./:@-]+$/.test(s) ? s : ("'" + s.replace(/'/g, "'\\''") + "'");
}

function applyTestFilter(spec, args = {}) {
  const filter = shellSafeFilter(args.filter || args.test || args.file || '');
  if (!spec || !filter) return spec;
  let raw = spec.raw;
  if (spec.kind === 'maven') {
    if (!/-Dtest=/.test(raw)) raw = raw.replace(/\btest\b(\s*)$/, '-Dtest=' + filter + ' test$1');
  } else if (spec.kind === 'gradle') {
    if (!/--tests\b/.test(raw)) raw += ' --tests ' + filter;
  } else if (spec.kind === 'pytest') {
    raw = /\.(?:py)$/.test(filter.replace(/^'|'$/g, '')) ? ('pytest -q ' + filter) : ('pytest -q -k ' + filter);
  } else if (spec.kind === 'go') {
    raw += ' -run ' + filter;
  } else if (spec.kind === 'cargo') {
    raw += ' ' + filter;
  } else if (spec.kind === 'npm') {
    if (!/\s--\s/.test(raw)) raw += ' -- ' + filter;
    else raw += ' ' + filter;
  } else {
    raw += ' ' + filter;
  }
  return { ...spec, raw, filter: args.filter || args.test || args.file };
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
  const picked = pickCommand(workspace, args, 'test');
  return applyTestFilter(picked, args);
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
    if (/:test\s*$/.test(raw)) raw = raw.replace(/:test\s*$/, ':compileJava');
    else raw = raw.replace(/\btest\b\s*$/, 'compileJava');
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
      else raw = 'files=$(git status --porcelain -uall | awk \'{print $NF}\' | grep -E "\\.(js|mjs|cjs)$" | head -20); if [ -n "$files" ]; then echo "$files" | while IFS= read -r f; do [ -f "$f" ] && node --check "$f" || exit 1; done; fi';
    }
  } else if (base.kind === 'go') {
    raw = 'go vet ./...';
  } else if (base.kind === 'cargo') {
    raw = 'cargo check -q';
  } else if (base.kind === 'pytest') {
    raw = 'if command -v ruff >/dev/null 2>&1; then ruff check .; elif command -v pyright >/dev/null 2>&1; then pyright; elif command -v mypy >/dev/null 2>&1; then mypy .; else python3 -m compileall -q .; fi';
  }
  return { ...base, raw, label: 'diagnostics · ' + base.label };
}

function appendHeadTail(current, chunk, maxLen) {
  const next = current + chunk;
  if (next.length <= maxLen) return next;
  const headSize = Math.floor(maxLen * 0.3);
  const tailSize = maxLen - headSize - 24;
  return next.slice(0, headSize) + '\n…[output truncated]…\n' + next.slice(-tailSize);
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
    let timer = null;
    let closeGrace = null;
    let child;
    const baseEnv = {
      ...process.env,
      HARNESS: '1',
      HARNESS_EXECUTION_BACKEND: process.env.HARNESS_EXECUTION_BACKEND || '',
    };
    const shBin = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh';
    const shArgs = process.platform === 'win32' ? ['/d', '/s', '/c', spec.raw] : ['-lc', spec.raw];
    const wrapped = osSandbox.wrapCommand(shBin, shArgs, {
      mode: options.sandboxMode || process.env.HARNESS_MODE || 'yolo',
      network: options.noNetwork ? false : (process.env.HARNESS_NO_NETWORK === '1' ? false : true),
      workspace: options.workspace || cwd,
      harnessHome: options.harnessHome || process.env.HARNESS_HOME || '',
      extraDenyReadPaths: options.extraDenyReadPaths,
      env: baseEnv,
    });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (closeGrace) clearTimeout(closeGrace);
      try { wrapped.cleanup(); } catch {}
      resolve({ ...value, sandboxed: wrapped.sandboxed, sandboxBackend: wrapped.backend });
    };
    try {
      child = spawn(wrapped.bin, wrapped.args, {
        cwd,
        env: wrapped.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ code: null, signal: null, stdout, stderr: String(e.message), timedOut, durationMs: 0 });
      return;
    }
    if (typeof options.onChild === 'function') options.onChild(child);
    child.stdout.on('data', (b) => { stdout = appendHeadTail(stdout, b.toString('utf8'), maxBytes * 2); });
    child.stderr.on('data', (b) => { stderr = appendHeadTail(stderr, b.toString('utf8'), maxBytes * 2); });
    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
      closeGrace = setTimeout(() => {
        finish({ code: null, signal: 'SIGKILL', stdout, stderr, timedOut: true, durationMs: Date.now() - started });
      }, 200);
    }, timeoutMs);
    child.on('error', (e) => {
      finish({ code: null, signal: null, stdout, stderr: String(e.message), timedOut, durationMs: Date.now() - started });
    });
    child.on('close', (code, signal) => {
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
  const canonWs = canonical(workspace);
  if (path.isAbsolute(p)) {
    const abs = path.resolve(p);
    if (isInside(canonWs, abs)) p = path.relative(canonWs, abs).replace(/\\/g, '/');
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
  const javaPlain = /(?:^|\n)([^\s:\n]+\.(?:java|kt)):(\d+)(?::(\d+))?:\s*(error|warning):\s*(.+)/g;
  while ((m = javaPlain.exec(text))) push(m[1], m[2], m[3] || '', m[4], m[5]);
  const tsParen = /(?:^|\n)([^\s:\n]+\.(?:ts|tsx|js|jsx))\((\d+),(\d+)\):\s*(error|warning)\s+TS\d+:\s*(.+)/g;
  while ((m = tsParen.exec(text))) push(m[1], m[2], m[3], m[4], m[5]);
  const generic = /(?:^|\n)([^\s:\n]+\.(?:ts|tsx|js|jsx|mjs|cjs|java|kt|go|rs|py|c|cpp|h|hpp)):(\d+):(\d+):\s*(error|warning):\s*(.+)/g;
  while ((m = generic.exec(text))) push(m[1], m[2], m[3], m[4], m[5]);
  // Rust / cargo check: error[E0308]: msg \n  --> src/lib.rs:12:5
  const rustRe = /(?:^|\n)(error|warning)(?:\[[^\]]+\])?:\s*([^\n]+)\n\s*-->\s*([^\s:\n]+\.rs):(\d+):(\d+)/g;
  while ((m = rustRe.exec(text))) push(m[3], m[4], m[5], m[1], m[2]);
  // Go vet/build: ./pkg/a.go:12:5: undefined: foo
  const goRe = /(?:^|\n)([^\s:\n]+\.go):(\d+):(\d+):\s*(?!error:|warning:)(.+)/g;
  while ((m = goRe.exec(text))) push(m[1], m[2], m[3], 'error', m[4]);
  // Python traceback / compileall SyntaxError: File "src/a.py", line 12
  const pyRe = /File\s+"([^"]+\.py)",\s+line\s+(\d+)[^\n]*\n(?:[^\n]*\n){0,2}\s*((?:SyntaxError|IndentationError|NameError|TypeError|ImportError|ModuleNotFoundError)[^\n]*)/g;
  while ((m = pyRe.exec(text))) push(m[1], m[2], '', 'error', m[3]);
  // Ruff / mypy / pyright: src/a.py:12:5: E501 ... or src/a.py:12: error: ...
  const pyLintRe = /(?:^|\n)([^\s:\n]+\.py):(\d+)(?::(\d+))?:\s*(?:(error|warning):\s*|([A-Z]\d{3,4})\s+)(.+)/g;
  while ((m = pyLintRe.exec(text))) push(m[1], m[2], m[3] || '', m[4] || 'error', (m[5] ? m[5] + ' ' : '') + m[6]);
  // Node --check syntax error: /path/file.js:12\n...\nSyntaxError: ...
  const nodeRe = /(?:^|\n)([^\s:\n]+\.(?:js|mjs|cjs)):(\d+)\n[\s\S]{0,200}?\n(SyntaxError:\s*[^\n]+)/g;
  while ((m = nodeRe.exec(text))) push(m[1], m[2], '', 'error', m[3]);
  return out.slice(0, 100);
}

function parseTestFailures(text) {
  const out = [];
  const seen = new Set();
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    if (/^not ok\s+\d+/i.test(line)
      || /^\[ERROR\]\s+.{0,200}(?:Test|Tests).*?(?:Failures|Errors):/i.test(line)
      || /^\[ERROR\]\s+\S+\.\S+[:#]/.test(line)
      || /AssertionError|Assertion failed|expected .* but got|Expected:\s|Received:\s/i.test(line)
      || /^FAIL\s+\S+/.test(line)
      || /^\s*●\s+\S+/.test(line)
      || /^FAILED\s+\S+::\S+/.test(line)
      || /^E\s+(?:AssertionError|assert\s|TypeError|ValueError|KeyError)/.test(line)
      || /^--- FAIL:\s+\S+/.test(line)
      || /^test\s+\S+\s+\.\.\.\s+FAILED$/.test(line)
      || /^\s+\d+\)\s+\S+/.test(line)
      || />\s+FAILED\s*$/.test(line)) {
      const t = line.trim();
      if (t && !seen.has(t) && out.length < 24) {
        seen.add(t);
        out.push(t.slice(0, 400));
      }
    }
  }
  return out;
}

const JOBS = new Map();
const JOBS_MAX = 50;
const EXEC_CACHE = new Map();
const EXEC_CACHE_MAX = 64;

function pruneJobs() {
  if (JOBS.size <= JOBS_MAX) return;
  for (const [jid, j] of JOBS) {
    if (JOBS.size <= JOBS_MAX) break;
    if (j.status !== 'running') JOBS.delete(jid);
  }
}

function cacheKey(kind, workspace, rev, spec) {
  if (!rev) return '';
  return [kind, canonical(workspace), rev, spec.cwd, spec.raw].join('|');
}

function cachePut(key, data) {
  if (!key) return;
  if (EXEC_CACHE.size >= EXEC_CACHE_MAX) {
    const oldest = EXEC_CACHE.keys().next().value;
    EXEC_CACHE.delete(oldest);
  }
  EXEC_CACHE.set(key, { at: Date.now(), data });
}

function clearExecCache() {
  EXEC_CACHE.clear();
}

function worktreeRevision(workspace) {
  try {
    const canonWs = canonical(workspace);
    const status = execFileSync('git', ['status', '--porcelain', '-uall'], {
      cwd: canonWs, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let head = '';
    try {
      head = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: canonWs, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {}
    if (!status.trim()) {
      return crypto.createHash('sha1').update('clean\n').update(head).digest('hex');
    }
    const diffArgs = head ? ['diff', 'HEAD', '--binary'] : ['diff', '--binary'];
    const diff = execFileSync('git', diffArgs, {
      cwd: canonWs, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const hash = crypto.createHash('sha1').update(head).update('\n').update(status).update('\n').update(diff);
    for (const line of status.split(/\r?\n/)) {
      if (line.startsWith('?? ')) {
        const rel = line.slice(3).trim().replace(/^"|"$/g, '');
        try {
          const st = fs.statSync(path.join(canonWs, rel));
          hash.update(rel + ':' + st.mtimeMs + ':' + st.size + '\n');
        } catch {}
      }
    }
    return hash.digest('hex');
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
  const canon = canonical(workspace);
  if (!isInside(canon, canonical(spec.cwd))) {
    return { ok: false, code: 'out_of_scope', error: 'test cwd escapes workspace: ' + spec.cwd };
  }
  const revision = worktreeRevision(workspace);
  if (revision && args.force !== true) {
    for (const existing of JOBS.values()) {
      if (existing.status === 'running' && existing.workspace === canon
        && existing.cwd === spec.cwd && existing.revision === revision && existing.command === spec.raw) {
        return {
          ok: true,
          data: {
            ...jobPublic(existing),
            background: true,
            reused: true,
            isolated: !!existing.isolated,
            hint: 'Reusing already running job ' + existing.id + ' for this revision.',
          },
        };
      }
    }
  }
  pruneJobs();
  const id = 'job-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const startedAt = Date.now();
  const snap = subagents.snapshot(workspace);
  const relCwd = toPosix(path.relative(canon, canonical(spec.cwd))) || '.';
  const runCwd = snap.ok ? (relCwd === '.' ? snap.root : path.join(snap.root, relCwd)) : spec.cwd;
  const job = {
    id,
    workspace: canon,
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
    child: null,
    promise: null,
  };
  JOBS.set(id, job);
  const timeoutMs = Number(args.timeoutMs) || 180000;
  const maxBytes = Number(args.maxBytes) || 12000;
  job.promise = runCommand(
    { ...spec, cwd: runCwd },
    {
      cwd: runCwd,
      workspace: runCwd,
      sandboxMode: args.sandboxMode || process.env.HARNESS_MODE || 'yolo',
      noNetwork: !!args.noNetwork,
      timeoutMs,
      maxBytes: Number(args.maxBytes) || 24000,
      onChild: (c) => { job.child = c; },
    }
  )
    .then((res) => {
      const text = res.stdout + '\n' + res.stderr;
      const failures = parseTestFailures(text);
      const distilled = contextEngine.distillCommandOutput(text, { exit: res.code });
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
        outputTail: tail(distilled.text, maxBytes),
        revision,
      };
    })
    .catch((e) => {
      job.status = 'error';
      job.result = { status: 'error', error: String(e.message || e), revision, isolated: !!snap.ok };
    })
    .finally(() => {
      job.child = null;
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

function cancelJob(id) {
  const job = JOBS.get(String(id || ''));
  if (!job) return { ok: false, code: 'not_found', error: 'unknown job: ' + id };
  if (job.status === 'running' && job.child && job.child.pid) {
    try {
      if (process.platform === 'win32') job.child.kill('SIGKILL');
      else process.kill(-job.child.pid, 'SIGKILL');
    } catch { try { job.child.kill('SIGKILL'); } catch {} }
    job.status = 'cancelled';
  }
  return { ok: true, data: jobPublic(job) };
}

function jobStatus(id) {
  const job = JOBS.get(String(id || ''));
  if (!job) return { ok: false, code: 'not_found', error: 'unknown job: ' + id };
  return { ok: true, data: jobPublic(job) };
}

async function waitJob(id, timeoutMs = 600000) {
  const job = JOBS.get(String(id || ''));
  if (!job) return { ok: false, code: 'not_found', error: 'unknown job: ' + id };
  if (job.status !== 'running' || !job.promise) return { ok: true, data: jobPublic(job) };
  let timer = null;
  await Promise.race([
    job.promise.catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, Math.max(1000, timeoutMs));
    }),
  ]);
  if (timer) clearTimeout(timer);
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
  const rev = args.noCache === true ? '' : worktreeRevision(workspace);
  const cKey = cacheKey('test', workspace, rev, spec);
  if (cKey && EXEC_CACHE.has(cKey)) {
    return { ok: true, data: { ...EXEC_CACHE.get(cKey).data, cached: true, durationMs: 0 } };
  }
  const timeoutMs = Number(args.timeoutMs) || 180000;
  const res = await runCommand(spec, {
    cwd: spec.cwd,
    workspace: workspace,
    sandboxMode: args.sandboxMode || process.env.HARNESS_MODE || 'yolo',
    noNetwork: !!args.noNetwork,
    harnessHome: args.harnessHome,
    extraDenyReadPaths: args.extraDenyReadPaths,
    timeoutMs,
    maxBytes: Number(args.maxBytes) || 24000,
  });
  const text = res.stdout + '\n' + res.stderr;
  const failures = parseTestFailures(text);
  const distilled = contextEngine.distillCommandOutput(text, { exit: res.code });
  const status = res.timedOut ? 'timeout' : (res.code === 0 ? 'passed' : 'failed');
  const data = {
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
    outputTail: tail(distilled.text, Number(args.maxBytes) || 12000),
    stdoutTail: tail(res.stdout, 6000),
    stderrTail: tail(res.stderr, 6000),
    revision: rev || undefined,
  };
  if (cKey && !res.timedOut && res.code != null) {
    const revAfter = worktreeRevision(workspace);
    if (revAfter === rev) cachePut(cKey, data);
  }
  return { ok: true, data };
}

async function runDiagnostics(workspace, args = {}) {
  const denied = requireBackend('workspace.diagnostics');
  if (denied) return denied;
  const spec = diagnosticsSpec(workspace, args);
  if (!spec) return { ok: false, code: 'diagnostics_not_found', error: 'no diagnostics command found; pass module, path or command' };
  if (!isInside(canonical(workspace), canonical(spec.cwd))) {
    return { ok: false, code: 'out_of_scope', error: 'diagnostics cwd escapes workspace: ' + spec.cwd };
  }
  const rev = args.noCache === true ? '' : worktreeRevision(workspace);
  const cKey = cacheKey('diag', workspace, rev, spec);
  if (cKey && EXEC_CACHE.has(cKey)) {
    return { ok: true, data: { ...EXEC_CACHE.get(cKey).data, cached: true, durationMs: 0 } };
  }
  const res = await runCommand(spec, {
    cwd: spec.cwd,
    workspace: workspace,
    sandboxMode: args.sandboxMode || process.env.HARNESS_MODE || 'yolo',
    noNetwork: !!args.noNetwork,
    harnessHome: args.harnessHome,
    extraDenyReadPaths: args.extraDenyReadPaths,
    timeoutMs: Number(args.timeoutMs) || 180000,
    maxBytes: Number(args.maxBytes) || 24000,
  });
  const text = res.stdout + '\n' + res.stderr;
  const diagnostics = parseDiagnostics(workspace, text);
  const hasErrors = diagnostics.some((d) => d.severity !== 'warning');
  const status = res.timedOut ? 'timeout' : (res.code === 0 && !hasErrors ? (diagnostics.length ? 'warnings' : 'clean') : 'errors');
  const data = {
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
    revision: rev || undefined,
  };
  if (cKey && !res.timedOut && res.code != null) {
    const revAfter = worktreeRevision(workspace);
    if (revAfter === rev) cachePut(cKey, data);
  }
  return { ok: true, data };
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
  cancelJob,
  jobStatus,
  waitJob,
  listJobs,
  takeCompletedJobs,
  worktreeRevision,
  clearExecCache,
};
