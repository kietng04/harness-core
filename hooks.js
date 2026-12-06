'use strict';

/*
 * Lifecycle hooks, modelled after Claude Code's hook system but running
 * entirely inside the harness. Copilot UI and OpenCode both get the same
 * behaviour because hooks never depend on provider-specific tool calls.
 *
 * .harness/hooks.json:
 * {
 *   "PostToolUse": [
 *     {"matcher": "repo\\.apply_patch|repo\\.fix_verify",
 *      "command": ".harness/hooks/diagnostics.sh", "timeout": 60}
 *   ],
 *   "Stop": [{"command": ".harness/hooks/verify.sh", "blockOnExit": 2}]
 * }
 *
 * A command hook receives JSON on stdin and may print one JSON object:
 *   {"decision":"block","reason":"..."}
 * Exit code 2 also blocks when blockOnExit is true.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const osSandbox = require('./os-sandbox');

const EVENTS = new Set(['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop', 'PreCompact']);
const MAX_OUTPUT = 12000;

function appendHeadTail(current, chunk, maxLen = MAX_OUTPUT * 2) {
  const next = current + chunk;
  if (next.length <= maxLen) return next;
  const headSize = Math.floor(maxLen * 0.35);
  const tailSize = maxLen - headSize - 24;
  return next.slice(0, headSize) + '\n…[hook truncated]…\n' + next.slice(-tailSize);
}

function shellArgs(command) {
  if (process.platform === 'win32') {
    return { bin: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command] };
  }
  return { bin: '/bin/sh', args: ['-lc', command] };
}

function hooksPath(workspace) {
  return path.join(workspace, '.harness', 'hooks.json');
}

function load(workspace) {
  const file = hooksPath(workspace);
  if (!fs.existsSync(file)) return {};
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return {};
    const out = {};
    for (const [event, list] of Object.entries(data)) {
      if (!EVENTS.has(event) || !Array.isArray(list)) continue;
      out[event] = list.filter((h) => h && typeof h.command === 'string' && h.command.trim()).slice(0, 12);
    }
    return out;
  } catch (err) {
    if (process.env.HARNESS_DEBUG === '1') {
      try { process.stderr.write('[hooks] invalid ' + file + ': ' + err.message + '\n'); } catch {}
    }
    return {};
  }
}

function matches(handler, payload, event = '') {
  if (!handler.matcher) return true;
  const target = String((payload && (payload.tool || payload.kind || payload.event)) || event || '');
  try { return new RegExp(handler.matcher).test(target); } catch { return false; }
}

function runCommand(workspace, handler, input, defaults = {}) {
  const rawMs = handler.timeout != null
    ? Number(handler.timeout) * 1000
    : (defaults.timeoutMs != null ? Number(defaults.timeoutMs) : 30000);
  const timeoutMs = Number.isFinite(rawMs) ? Math.max(500, Math.min(rawMs, 600000)) : 30000;
  const command = String(handler.command);
  const sh = shellArgs(command);
  const wrapped = osSandbox.wrapCommand(sh.bin, sh.args, {
    mode: defaults.sandboxMode || process.env.HARNESS_MODE || 'yolo',
    network: defaults.noNetwork ? false : (process.env.HARNESS_NO_NETWORK === '1' ? false : true),
    workspace,
    harnessHome: defaults.harnessHome || process.env.HARNESS_HOME || '',
    extraDenyReadPaths: defaults.extraDenyReadPaths,
    env: { ...process.env, HARNESS: '1', HARNESS_HOOK: '1' },
  });
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    let child;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { wrapped.cleanup(); } catch {}
      resolve({ ...value, sandboxed: wrapped.sandboxed });
    };
    try {
      child = spawn(wrapped.bin, wrapped.args, {
        cwd: workspace,
        env: wrapped.env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ exitCode: null, stdout, stderr: String(e.message), timedOut: false, parsed: null });
      return;
    }
    child.stdout.on('data', (b) => { stdout = appendHeadTail(stdout, b.toString('utf8')); });
    child.stderr.on('data', (b) => { stderr = appendHeadTail(stderr, b.toString('utf8')); });
    child.on('error', (e) => finish({ exitCode: null, stdout, stderr: String(e.message), timedOut: false, parsed: null }));
    timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch { try { child.kill('SIGKILL'); } catch {} }
      finish({ exitCode: null, stdout, stderr, timedOut: true, parsed: null });
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      let parsed = null;
      const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0 && i >= lines.length - 5; i--) {
        try {
          const obj = JSON.parse(lines[i]);
          if (obj && typeof obj === 'object') { parsed = obj; break; }
        } catch {}
      }
      finish({
        exitCode: code,
        signal: signal || null,
        stdout: stdout.length > MAX_OUTPUT ? stdout.slice(-MAX_OUTPUT) : stdout,
        stderr: stderr.length > MAX_OUTPUT ? stderr.slice(-MAX_OUTPUT) : stderr,
        timedOut: false,
        parsed,
      });
    });
    try {
      if (child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(JSON.stringify(input) + '\n');
      }
    } catch {}
  });
}

async function runEvent(workspace, event, payload = {}, options = {}) {
  if (process.env.HARNESS_DISABLE_HOOKS === '1' || options.disableHooks === true) {
    return { event, blocked: false, reason: '', results: [] };
  }
  const all = load(workspace);
  const handlers = (all[event] || []).filter((h) => matches(h, payload, event));
  if (!handlers.length) return { event, blocked: false, reason: '', results: [] };
  const input = {
    event,
    workspace,
    at: new Date().toISOString(),
    payload,
  };
  const results = [];
  let blocked = false;
  let reason = '';
  let modifiedInput = null;
  for (const handler of handlers) {
    if (handler.async === true) {
      // Fire and forget. The process output is intentionally not injected into
      // the next prompt yet; background delivery is handled by jobs.js.
      try {
        const sh = shellArgs(String(handler.command));
        const wrappedAsync = osSandbox.wrapCommand(sh.bin, sh.args, {
          mode: options.sandboxMode || process.env.HARNESS_MODE || 'yolo',
          network: options.noNetwork ? false : (process.env.HARNESS_NO_NETWORK === '1' ? false : true),
          workspace,
          harnessHome: options.harnessHome || process.env.HARNESS_HOME || '',
          env: { ...process.env, HARNESS: '1', HARNESS_HOOK: '1', HARNESS_HOOK_ASYNC: '1' },
        });
        const child = spawn(wrappedAsync.bin, wrappedAsync.args, {
          cwd: workspace,
          env: wrappedAsync.env,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'ignore', 'ignore'],
        });
        child.on('exit', () => { try { wrappedAsync.cleanup(); } catch {} });
        child.on('error', () => { try { wrappedAsync.cleanup(); } catch {} });
        if (child.stdin) {
          child.stdin.on('error', () => {});
          try { child.stdin.end(JSON.stringify(input) + '\n'); } catch {}
        }
        child.unref();
        results.push({ async: true, command: handler.command });
      } catch (e) {
        results.push({ async: true, error: e.message, command: handler.command });
      }
      continue;
    }
    const res = await runCommand(workspace, handler, input, options);
    const decision = res.parsed && res.parsed.decision;
    const hookReason = (res.parsed && res.parsed.reason)
      || (res.stderr || '').trim().split(/\r?\n/).slice(-3).join('\n')
      || '';
    const block = decision === 'block'
      || (typeof handler.blockOnExit === 'number' && Number.isFinite(handler.blockOnExit) && res.exitCode === handler.blockOnExit)
      || (handler.blockOnExit === true && res.exitCode !== 0 && res.exitCode != null);
    if ((decision === 'modify' || (res.parsed && res.parsed.updatedInput)) && res.parsed && res.parsed.updatedInput) {
      modifiedInput = res.parsed.updatedInput;
    }
    results.push({
      command: handler.command,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      decision: decision || (block ? 'block' : 'allow'),
      reason: hookReason.slice(0, 2000),
      stdout: res.stdout,
      stderr: res.stderr,
      ...(res.parsed && res.parsed.output != null ? { output: res.parsed.output } : {}),
      ...(res.parsed && res.parsed.updatedInput != null ? { updatedInput: res.parsed.updatedInput } : {}),
    });
    if (block && !blocked) {
      blocked = true;
      reason = hookReason || ('hook blocked ' + event);
    }
  }
  return { event, blocked, reason, results, ...(modifiedInput ? { modifiedInput } : {}) };
}

module.exports = { load, runEvent, hooksPath, EVENTS };
