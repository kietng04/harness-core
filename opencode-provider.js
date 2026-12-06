'use strict';

/*
 * OpenCode CLI provider.
 *
 * `opencode run --format json` is used as a *text-only* model transport. The
 * harness owns the prompt, executes every action, and feeds observations back.
 * OpenCode is never allowed to edit files, run bash, search the web, or spawn
 * subagents: the agent passed to `--agent` is defined below with every tool
 * disabled and every permission denied.
 *
 * Sessions:
 *   - the first send creates a session and returns its id;
 *   - later sends pass `--session <id>` so the provider sees the same chat;
 *   - `reset()` starts a new session on the next send.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ALL_TOOLS = [
  'bash', 'edit', 'write', 'read', 'grep', 'glob', 'list', 'patch',
  'webfetch', 'websearch', 'task', 'todowrite', 'todoread', 'skill',
  'question', 'invalid',
];

function textOnlyConfig(agentName, freeModel = false) {
  const tools = {};
  for (const name of ALL_TOOLS) tools[name] = false;
  // OpenCode 1.19 free models reject a request when the last tool is removed
  // ("Free usage limit reached"), even though the request contains no tool
  // call. Keep only `read` advertised for free models as a harmless
  // compatibility tool; paid OpenCode Go models accept a truly empty tool set.
  // The agent prompt tells the model never to call a tool, and any tool event
  // is recorded in the provider trace.
  if (freeModel) tools.read = true;
  return {
    $schema: 'https://opencode.ai/config.json',
    agent: {
      [agentName]: {
        description: 'Harness text-only provider (no writes, no execution)',
        mode: 'primary',
        prompt: [
          'You are a text-only model transport inside an external benchmark harness.',
          'The harness owns the conversation, executes all actions, and feeds observations back.',
          'CRITICAL: NEVER invoke native tool/function calls (do not call read or any function/XML tool syntax).',
          'Write plain markdown text starting directly with ```bash (or ```json for harness JSON actions), or DONE / BLOCKED.',
        ].join(' '),
        tools,
        permission: {
          ...(freeModel ? {} : { read: 'deny' }),
          bash: 'deny',
          edit: 'deny',
          webfetch: 'deny',
          websearch: 'deny',
          task: 'deny',
          skill: 'deny',
        },
      },
    },
  };
}

function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
}

function classifyFailure(stderr, text, exitCode) {
  const haystack = String(stderr || '') + '\n' + String(text || '');
  const s = haystack.toLowerCase();
  if (/rate limit|rate_limit|quota|usage limit|too many requests|\b429\b/.test(s)) {
    return 'provider_rate_limit';
  }
  if (/model.*(not found|unknown|unavailable)|no such model|invalid model/.test(s)) {
    return 'provider_model';
  }
  if (/unauthorized|authentication|api key|not logged in|\b401\b|\b403\b/.test(s)) {
    return 'provider_auth';
  }
  if (/\btimed? ?out\b|\brequest timeout\b|\bdeadline exceeded\b/.test(s)) return 'provider_timeout';
  return 'provider_error';
}

function parseJsonLines(raw) {
  const events = [];
  const other = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (!t.startsWith('{')) {
      other.push(line);
      continue;
    }
    try {
      events.push(JSON.parse(t));
    } catch {
      other.push(line);
    }
  }
  return { events, other };
}

function summarize(events) {
  const text = [];
  let sessionID = '';
  let tokens = { input: 0, output: 0, reasoning: 0, total: 0 };
  let cost = 0;
  const errors = [];
  const toolCalls = [];
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.sessionID && !sessionID) sessionID = String(ev.sessionID);
    if (ev.type === 'text' && ev.part && typeof ev.part.text === 'string') {
      text.push(ev.part.text);
    }
    if ((ev.type === 'tool' || ev.type === 'tool_use') && ev.part) {
      const st = ev.part.state && typeof ev.part.state === 'object' ? ev.part.state : {};
      toolCalls.push({
        id: ev.part.callID || ev.part.id || ('oc_' + toolCalls.length),
        tool: ev.part.tool || ev.part.type || 'unknown',
        status: st.status || '',
        input: st.input && typeof st.input === 'object' ? st.input : null,
        output: typeof st.output === 'string' ? st.output : '',
      });
    }
    if (ev.type === 'step_finish' && ev.part && ev.part.tokens) {
      for (const key of ['input', 'output', 'reasoning', 'total']) {
        tokens[key] += Number(ev.part.tokens[key]) || 0;
      }
      cost += Number(ev.part.cost) || 0;
    }
    if (ev.type === 'error') {
      const e = ev.error || ev.part || ev;
      errors.push(typeof e === 'string' ? e : (e.message || JSON.stringify(e)));
    }
  }
  return { text: text.join('\n').trim(), sessionID, tokens, cost, errors, toolCalls };
}

function create(options = {}) {
  const bin = options.bin || process.env.OPENCODE_BIN || 'opencode';
  const cwd = path.resolve(options.cwd || process.cwd());
  const model = options.model || process.env.HARNESS_MODEL || '';
  const agent = options.agent || process.env.OPENCODE_AGENT || 'harness-text';
  const timeoutMs = Number(options.timeoutMs) || 240000;
  const freeModel = /-free(?:$|#)/.test(model);
  const config = textOnlyConfig(agent, freeModel);
  let sessionID = options.sessionID || '';

  if (!model) throw new Error('OpenCode provider needs a model (provider/model).');

  function setSession(id) {
    sessionID = String(id || '');
  }

  function reset() {
    sessionID = '';
  }

  async function send(promptText, meta = {}) {
    if (sessionID) setSession(sessionID);
    const promptStr = String(promptText || '');
    const useStdin = Buffer.byteLength(promptStr) > 60000;
    const args = [
      'run',
      '--format', 'json',
      '--dir', cwd,
      '--model', model,
      '--agent', agent,
    ];
    if (sessionID) args.push('--session', sessionID);
    if (!useStdin) args.push('--', promptStr);

    const env = {
      ...process.env,
      // The config is passed inline so benchmark repositories never need an
      // extra opencode.json (which would pollute the agent's git diff).
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      // The harness owns compaction. Letting OpenCode compact would replace
      // the harness' delta prompt with an opaque summary.
      OPENCODE_DISABLE_AUTOCOMPACT: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    };

    const started = Date.now();
    const result = await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      let timer = null;
      let child;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      try {
        child = spawn(bin, args, {
          cwd,
          env,
          detached: process.platform !== 'win32',
          stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        finish({ code: null, signal: null, stdout, stderr: 'spawn failed: ' + e.message, timedOut, events: [], other: [] });
        return;
      }
      if (useStdin && child.stdin) {
        child.stdin.on('error', () => {});
        try { child.stdin.end(promptStr); } catch {}
      }
      const cap = 8 * 1024 * 1024;
      const onDelta = typeof meta.onDelta === 'function' ? meta.onDelta : options.onDelta;
      const events = [];
      const other = [];
      let lineBuf = '';
      let ttftMs = null;
      const processLine = (rawLine) => {
        const t = rawLine.trim();
        if (!t) return;
        if (!t.startsWith('{')) { other.push(rawLine); return; }
        try {
          const ev = JSON.parse(t);
          events.push(ev);
          if (ev && ev.type === 'text' && ev.part && typeof ev.part.text === 'string') {
            if (ttftMs === null) ttftMs = Date.now() - started;
            if (onDelta) onDelta({ text: ev.part.text, turn: meta.turn });
          } else if (ev && ev.type === 'step_start' && ttftMs === null) {
            ttftMs = Date.now() - started;
          }
        } catch {
          other.push(rawLine);
        }
      };
      const appendTail = (cur, chunk) => {
        const next = cur + chunk;
        return next.length > cap ? next.slice(-cap) : next;
      };
      child.stdout.on('data', (b) => {
        const chunk = b.toString('utf8');
        stdout = appendTail(stdout, chunk);
        lineBuf += chunk;
        let nl;
        while ((nl = lineBuf.indexOf('\n')) >= 0) {
          const rawLine = lineBuf.slice(0, nl);
          lineBuf = lineBuf.slice(nl + 1);
          processLine(rawLine);
        }
      });
      child.stderr.on('data', (b) => {
        stderr = appendTail(stderr, b.toString('utf8'));
      });
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
        setTimeout(() => {
          if (lineBuf.trim()) { processLine(lineBuf); lineBuf = ''; }
          finish({ code: null, signal: 'SIGKILL', stdout, stderr, timedOut, ttftMs, events, other });
        }, 200);
      }, timeoutMs);
      child.on('error', (e) => {
        finish({ code: null, signal: null, stdout, stderr: 'spawn error: ' + e.message, timedOut, ttftMs, events, other });
      });
      child.on('close', (code, signal) => {
        if (lineBuf.trim()) { processLine(lineBuf); lineBuf = ''; }
        finish({ code, signal, stdout, stderr, timedOut, ttftMs, events, other });
      });
    });

    const parsed = result.events && result.events.length
      ? { events: result.events, other: result.other || [] }
      : parseJsonLines(result.stdout);
    const summary = summarize(parsed.events);
    if (summary.sessionID) setSession(summary.sessionID);
    else if (sessionID) summary.sessionID = sessionID;

    const errorText = summary.errors.join('\n');
    const failed = result.timedOut || result.code !== 0 || summary.errors.length > 0;
    const output = {
      sessionID: summary.sessionID,
      text: summary.text,
      tokens: summary.tokens,
      cost: summary.cost,
      toolCalls: summary.toolCalls,
      durationMs: Date.now() - started,
      ttftMs: result.ttftMs == null ? null : result.ttftMs,
      exitCode: result.code,
      signal: result.signal || null,
      timedOut: result.timedOut,
      stderr: String(result.stderr || '').slice(-8000),
      other: parsed.other.slice(-20),
      raw: result.stdout,
      turn: meta.turn == null ? null : meta.turn,
      model,
      agent,
    };
    if (failed) {
      const message = result.timedOut
        ? 'OpenCode timed out after ' + Math.round(timeoutMs / 1000) + 's'
        : (errorText || result.stderr || 'OpenCode exited with code ' + result.code);
      output.error = {
        code: result.timedOut ? 'provider_timeout' : classifyFailure(result.stderr, errorText, result.code),
        message: String(message).trim().slice(0, 4000),
      };
    } else if (!summary.text && !summary.toolCalls.length) {
      output.error = {
        code: 'provider_empty',
        message: 'OpenCode returned no text and made no tool call (exit 0).',
      };
    }
    return output;
  }

  return {
    bin,
    cwd,
    model,
    agent,
    get sessionID() { return sessionID; },
    setSession,
    reset,
    send,
    config,
  };
}

module.exports = {
  create,
  textOnlyConfig,
  classifyFailure,
  parseJsonLines,
  summarize,
};
