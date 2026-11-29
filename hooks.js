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

const EVENTS = new Set(['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop', 'PreCompact']);
const MAX_OUTPUT = 12000;

function hooksPath(workspace) {
  return path.join(workspace, '.harness', 'hooks.json');
}

function load(workspace) {
  try {
    const raw = fs.readFileSync(hooksPath(workspace), 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return {};
    const out = {};
    for (const [event, list] of Object.entries(data)) {
      if (!EVENTS.has(event) || !Array.isArray(list)) continue;
      out[event] = list.filter((h) => h && typeof h.command === 'string' && h.command.trim()).slice(0, 12);
    }
    return out;
  } catch {
    return {};
  }
}

function matches(handler, payload) {
  if (!handler.matcher) return true;
  const target = String(payload && (payload.tool || payload.kind || payload.event) || '');
  try { return new RegExp(handler.matcher).test(target); } catch { return false; }
}

function runCommand(workspace, handler, input, defaults = {}) {
  const timeoutMs = Math.max(500, Math.min(Number(handler.timeout || defaults.timeoutMs || 30) * 1000, 600000));
  const command = String(handler.command);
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
      child = spawn('/bin/sh', ['-lc', command], {
        cwd: workspace,
        env: { ...process.env, HARNESS: '1', HARNESS_HOOK: '1' },
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish({ exitCode: null, stdout, stderr: String(e.message), timedOut: false, parsed: null });
      return;
    }
    child.stdout.on('data', (b) => { if (stdout.length < MAX_OUTPUT * 2) stdout += b.toString('utf8'); });
    child.stderr.on('data', (b) => { if (stderr.length < MAX_OUTPUT * 2) stderr += b.toString('utf8'); });
    child.on('error', (e) => finish({ exitCode: null, stdout, stderr: String(e.message), timedOut: false, parsed: null }));
    const timer = setTimeout(() => {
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
        stdout: stdout.slice(-MAX_OUTPUT),
        stderr: stderr.slice(-MAX_OUTPUT),
        timedOut: false,
        parsed,
      });
    });
    try { child.stdin.end(JSON.stringify(input) + '\n'); } catch {}
  });
}

async function runEvent(workspace, event, payload = {}, options = {}) {
  const all = load(workspace);
  const handlers = (all[event] || []).filter((h) => matches(h, payload));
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
  for (const handler of handlers) {
    if (handler.async === true) {
      // Fire and forget. The process output is intentionally not injected into
      // the next prompt yet; background delivery is handled by jobs.js.
      try {
        const child = spawn('/bin/sh', ['-lc', String(handler.command)], {
          cwd: workspace,
          env: { ...process.env, HARNESS: '1', HARNESS_HOOK: '1', HARNESS_HOOK_ASYNC: '1' },
          detached: true,
          stdio: 'ignore',
        });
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
      || (handler.blockOnExit != null && res.exitCode === Number(handler.blockOnExit))
      || (handler.blockOnExit === true && res.exitCode !== 0 && res.exitCode != null);
    results.push({
      command: handler.command,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      decision: decision || (block ? 'block' : 'allow'),
      reason: hookReason.slice(0, 2000),
      stdout: res.stdout,
      stderr: res.stderr,
    });
    if (block && !blocked) {
      blocked = true;
      reason = hookReason || ('hook blocked ' + event);
    }
  }
  return { event, blocked, reason, results };
}

module.exports = { load, runEvent, hooksPath, EVENTS };
