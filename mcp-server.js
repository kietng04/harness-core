#!/usr/bin/env node
'use strict';

/**
 * mcp-server.js - expose the Edge Copilot harness to Codex (or any MCP client).
 *
 * Stdio MCP server, no dependencies:
 *   - copilot_run    : run a goal in the terminal harness (may take minutes)
 *   - copilot_status : report Edge/CDP/harness paths without touching the browser
 *
 * Codex config:
 *   [mcp_servers.copilot-edge]
 *   command = "/opt/homebrew/bin/node"
 *   args = ["/absolute/path/to/copilot-harness/mcp-server.js"]
 *   startup_timeout_sec = 30
 *   tool_timeout_sec = 3600
 *
 * Set COPILOT_HARNESS_MOCK=1 to route copilot_run to the local --mock test.
 */

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const indexDaemon = require('./index-daemon');
const osSandbox = require('./os-sandbox');

const AGENT = path.join(__dirname, 'agent.js');
const VERSION = '3.1.0';
const MAX_CAPTURE = 8 * 1024 * 1024;
const MAX_TOOL_MS = Number(process.env.COPILOT_TOOL_TIMEOUT_MS || 3600000);
const ALLOWED_MODES = ['preview', 'ask', 'yolo', 'readonly', 'isolated'];
const ALLOWED_PROVIDERS = ['edge', 'opencode', 'api', 'openai', 'anthropic', 'gemini'];

function effectiveDefaultMode() {
  const raw = String(process.env.HARNESS_MODE || '').trim().toLowerCase();
  return ALLOWED_MODES.includes(raw) ? raw : 'yolo';
}

function validateWorktree(raw) {
  if (raw === undefined) return { ok: true, value: '' };
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Invalid worktree: must be a non-empty string.' };
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, error: 'Invalid worktree: must not contain null bytes or control characters.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Invalid worktree: must be a non-empty string.' };
  }
  return { ok: true, value: trimmed };
}

function buildRunArgv(args = {}, opts = {}) {
  const {
    cwd = process.cwd(),
    verifyFile = '',
    maxTurns = 40,
    mode = 'yolo',
    worktreePath = '',
    mock = false,
  } = opts;
  const argv = mock
    ? ['--json', '--events', '--mock', '--yolo', '--workdir', cwd, '--max-turns', String(maxTurns)]
    : ['--json', '--events', '--' + mode, '--workdir', cwd, '--max-turns', String(maxTurns)];

  if (!mock) {
    if (args.provider) argv.push('--provider', String(args.provider));
    if (args.model) argv.push('--model', String(args.model));
    if (args.apiBase) argv.push('--api-base', String(args.apiBase));
    if (args.nativeTools === true) argv.push('--native-tools');
    if (args.autoCompact != null) {
      const ac = Math.max(2, Math.min(100, Math.floor(Number(args.autoCompact) || 10)));
      argv.push('--auto-compact', String(ac));
    }
  }

  if (args.lang) argv.push('--lang', String(args.lang));
  if (verifyFile) argv.push('--verify', verifyFile);
  if (args.noAttach) argv.push('--no-attach');
  if (args.review === true) argv.push('--review');
  if (args.reviewRequired === true) argv.push('--review-required');
  if (args.noNetwork === true) argv.push('--no-network');
  if (args.report === true) argv.push('--report');
  if (args.persistentShell === true) argv.push('--persistent-shell');
  if (worktreePath) argv.push('--worktree', worktreePath);

  if (args.continue === true) argv.push('--continue');
  else argv.push('--', String(args.goal || '').trim());

  return argv;
}

function appendTail(current, chunk, cap = MAX_CAPTURE) {
  const next = current + chunk.toString('utf8');
  return next.length > cap ? next.slice(-cap) : next;
}

function killChildTree(child, signal = 'SIGINT') {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      if (signal === 'SIGKILL') {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        child.kill(signal);
      }
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    try { child.kill(signal); } catch {}
  }
}

async function daemonStatusText(workspace) {
  try {
    const st = await indexDaemon.statusDaemon(workspace || process.cwd());
    if (st && st.running) {
      return 'daemon: running (pid ' + st.pid + ', ' + (st.files || 0) + ' files) · sock ' + st.socket;
    }
    return 'daemon: not running (sock ' + (st && st.socket ? st.socket : indexDaemon.socketPathFor(workspace || process.cwd())) + ')';
  } catch {
    return 'daemon: not running';
  }
}

function findEdge() {
  if (process.env.EDGE_BIN && fs.existsSync(process.env.EDGE_BIN)) return process.env.EDGE_BIN;
  const candidates = [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    path.join(os.homedir(), 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

async function cdpInfo(timeoutMs = 1200) {
  const base = (process.env.CDP_URL || 'http://127.0.0.1:9222').replace(/\/+$/, '');
  try {
    const res = await fetch(base + '/json/version', { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { base, ok: false };
    const version = await res.json();
    let pages = [];
    try {
      const list = await fetch(base + '/json/list', { signal: AbortSignal.timeout(timeoutMs) });
      pages = await list.json();
    } catch {}
    return {
      base,
      ok: true,
      browser: version.Browser || null,
      copilotPages: pages
        .filter((p) => /copilot|m365\.cloud\.microsoft/i.test(String(p.url || '')))
        .map((p) => ({ title: p.title, url: p.url })),
    };
  } catch {
    return { base, ok: false };
  }
}

function home() {
  return process.env.HARNESS_HOME
    ? path.resolve(process.env.HARNESS_HOME)
    : path.join(os.homedir(), '.copilot-harness');
}

function textResult(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

function runAgent(args, cwd, timeoutMs, requestId, meta = {}) {
  const reqKey = String(requestId != null ? requestId : ('req-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6)));
  const maxTurns = Number(meta.maxTurns) || 40;
  const progressToken = meta.progressToken != null ? meta.progressToken : null;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [AGENT, ...args], {
      cwd,
      env: process.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const entry = { child, requestId, killTimer: null, promise: null };
    activeRuns.set(reqKey, entry);

    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let timedOut = false;
    let settled = false;
    let timer = null;

    const cleanupEntry = () => {
      if (timer) clearTimeout(timer);
      if (entry.killTimer) clearTimeout(entry.killTimer);
      if (activeRuns.get(reqKey) === entry) activeRuns.delete(reqKey);
    };

    const emitProgressLine = (rawLine) => {
      if (progressToken == null || !rawLine.startsWith('__HARNESS_EVENT__')) return;
      try {
        const ev = JSON.parse(rawLine.slice('__HARNESS_EVENT__'.length));
        if (!ev || !ev.type) return;
        const p = ev.payload || {};
        const turn = Number(p.turn || ev.seq || 0);
        const message = ev.type === 'progress.phase' ? ('phase: ' + (p.phase || ''))
          : ev.type === 'action.started' ? ('started: ' + (p.tool || p.kind || 'action'))
            : ev.type === 'action.finished' ? ('finished: ' + (p.tool || p.kind || 'action') + ' exit=' + p.exit)
              : ev.type === 'progress.intent' ? (p.milestone || p.intent || ev.type)
                : ev.type;
        send({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: {
            progressToken,
            progress: Math.max(0, turn),
            total: maxTurns,
            message: String(message).slice(0, 200),
          },
        });
      } catch {}
    };

    child.stdout.on('data', (b) => {
      const s = b.toString('utf8');
      stdout = appendTail(stdout, s);
      if (progressToken != null) {
        lineBuf += s;
        let nl;
        while ((nl = lineBuf.indexOf('\n')) >= 0) {
          const ln = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          emitProgressLine(ln);
        }
      }
    });
    child.stderr.on('data', (b) => { stderr = appendTail(stderr, b); });

    timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child, 'SIGTERM');
      entry.killTimer = setTimeout(() => killChildTree(child, 'SIGKILL'), 5000);
    }, Math.max(5000, timeoutMs));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupEntry();
      resolve({ code: 1, stdout, stderr: stderr + '\n' + err.message, timedOut });
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (lineBuf.trim()) emitProgressLine(lineBuf.trim());
      cleanupEntry();
      resolve({
        code: code == null ? 1 : code,
        stdout,
        stderr,
        timedOut,
        cancelled: signal === 'SIGINT' || signal === 'SIGTERM',
      });
    });
  });
}

function lastLines(text, n) {
  const lines = String(text || '').trimEnd().split('\n');
  return lines.slice(-n).join('\n');
}

function extractResult(stdout) {
  const match = String(stdout).match(/^__HARNESS_RESULT__(\{.*\})$/m);
  if (!match) return null;
  try { return JSON.parse(match[1]); } catch { return null; }
}

async function toolRun(args = {}, requestId, meta = {}) {
  const goal = String(args.goal || '').trim();
  const isContinue = args.continue === true;
  if (!goal && !isContinue) throw new Error('goal is required');

  const cwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error('cwd is not a directory: ' + cwd);
  }

  let verifyFile = '';
  if (args.verify) {
    verifyFile = path.resolve(cwd, String(args.verify));
    if (!fs.existsSync(verifyFile) || !fs.statSync(verifyFile).isFile()) {
      return textResult('verify manifest not found: ' + verifyFile, true);
    }
  }

  if (args.provider && !ALLOWED_PROVIDERS.includes(String(args.provider))) {
    return textResult('Invalid provider "' + args.provider + '". Allowed: ' + ALLOWED_PROVIDERS.join(', ') + '.', true);
  }

  let mode = effectiveDefaultMode();
  if (args.mode != null && args.mode !== '') {
    if (!ALLOWED_MODES.includes(args.mode)) {
      return textResult('Invalid mode "' + args.mode + '". Allowed: ' + ALLOWED_MODES.join(', ') + '.', true);
    }
    mode = args.mode;
  }

  const wtCheck = validateWorktree(args.worktree);
  if (!wtCheck.ok) {
    return textResult(wtCheck.error, true);
  }
  const worktreePath = wtCheck.value;

  const rawTimeout = args.timeoutMs != null ? Number(args.timeoutMs) : MAX_TOOL_MS;
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(5000, Math.min(rawTimeout, MAX_TOOL_MS)) : MAX_TOOL_MS;
  const maxTurns = args.maxTurns
    ? Math.max(1, Math.min(200, Math.floor(Number(args.maxTurns) || 40)))
    : 40;

  if (process.env.COPILOT_HARNESS_MOCK === '1') {
    const argv = buildRunArgv(args, { cwd, verifyFile, maxTurns, mode: 'yolo', worktreePath, mock: true });
    return runAndFormat(argv, cwd, 'mock', requestId, timeoutMs, maxTurns, meta.progressToken);
  }

  if (mode === 'ask') {
    return textResult('mode "ask" needs an interactive approval channel. '
      + 'Use mode:"preview" to only propose, mode:"yolo" to execute, or the TUI for per-action approval.', true);
  }
  const argv = buildRunArgv(args, { cwd, verifyFile, maxTurns, mode, worktreePath, mock: false });
  return runAndFormat(argv, cwd, mode, requestId, timeoutMs, maxTurns, meta.progressToken);
}

async function runAndFormat(argv, cwd, mode, requestId, timeoutMs = MAX_TOOL_MS, maxTurns = 40, progressToken = null) {
  const started = Date.now();
  const res = await runAgent(argv, cwd, timeoutMs, requestId, { maxTurns, progressToken });
  const took = ((Date.now() - started) / 1000).toFixed(1);
  const result = extractResult(res.stdout);

  if (res.cancelled && !result) {
    return textResult('CANCELLED after ' + took + 's. Session state is in '
      + path.join(cwd, '.harness', 'session.json') + ' → /continue.', false);
  }

  if (res.timedOut) {
    return textResult('TIMEOUT after ' + took + 's (mode=' + mode + ').\n'
      + 'The agent process was stopped. Session state is in ' + path.join(cwd, '.harness', 'session.json') + '.', true);
  }

  if (!result) {
    return textResult('FAILED exit=' + res.code + ' (mode=' + mode + ', ' + took + 's)\n'
      + 'No __HARNESS_RESULT__ marker. Last output:\n'
      + lastLines(res.stdout || res.stderr, 80), true);
  }

  const expectedExit = {
    done: 0, partial: 3, blocked: 2, cancelled: 4, timed_out: 5, error: 1,
  }[result.status];
  if (expectedExit != null && result.exitCode != null && result.exitCode !== expectedExit) {
    return textResult('TRANSPORT ERROR: state/exit mismatch (status=' + result.status
      + ', marker exit=' + result.exitCode + ', expected=' + expectedExit + ').\n'
      + lastLines(res.stdout, 40), true);
  }
  if (expectedExit != null && res.code !== expectedExit) {
    return textResult('TRANSPORT ERROR: process exit=' + res.code + ' does not match status='
      + result.status + ' (expected ' + expectedExit + ').\n'
      + lastLines(res.stdout, 40), true);
  }

  if (result.status === 'error') {
    return textResult([
      'FAILED status=error exit=' + (result.exitCode == null ? res.code : result.exitCode) + ' (' + took + 's)',
      'code: ' + (result.code || 'unknown'),
      'error: ' + (result.message || result.reason || '(none)'),
      result.canResume ? 'canResume: true · /continue' : 'canResume: false',
      '',
      '--- last log lines ---',
      lastLines(res.stdout, 60),
    ].join('\n'), true);
  }

  const lines = [
    'status=' + result.status + ' exit=' + (result.exitCode == null ? res.code : result.exitCode)
      + ' turns=' + (result.turns == null ? '?' : result.turns)
      + ' (' + took + 's, mode=' + mode + ')',
    'workdir: ' + cwd,
    'run: ' + (result.runId || '(n/a)'),
  ];
  if (result.reason) lines.push('reason: ' + String(result.reason).split('\n')[0]);
  if (result.summary) lines.push('summary: ' + String(result.summary).split('\n').slice(0, 6).join('\n         '));
  if (result.canResume) lines.push('canResume: true · cwd/.harness/session.json → /continue');

  const verification = result.verification;
  if (verification && verification.status) {
    lines.push('verification: ' + verification.status
      + (verification.reason ? ' · ' + verification.reason : ''));
    const failed = (verification.checks || []).filter((c) => c.status !== 'passed');
    for (const c of failed) {
      lines.push('  - ' + c.id + ': ' + c.status
        + (c.exitCode != null ? ' (exit ' + c.exitCode + ')' : '')
        + (c.artifactRef ? ' · ' + c.artifactRef : ''));
    }
  }

  const review = result.review;
  if (review && review.status && review.status !== 'skipped') {
    lines.push('review: ' + review.status + (review.verdict ? ' · ' + review.verdict : '')
      + (review.evidenceRef ? ' · ' + review.evidenceRef : '')
      + (review.artifactRef ? ' · ' + review.artifactRef : ''));
    for (const f of (review.findings || []).slice(0, 6)) {
      lines.push('  - ' + f.issue);
    }
  }

  const metrics = result.metrics;
  if (metrics) {
    lines.push('metrics: sends=' + (metrics.sends || 0)
      + ' promptBytes=' + (metrics.promptBytes || 0)
      + ' execMs=' + (metrics.execMs || 0)
      + ' toolMs=' + (metrics.toolMs || 0)
      + ' verifyMs=' + (metrics.verifyMs || 0)
      + ' reviewMs=' + (metrics.reviewMs || 0));
  }

  if (Array.isArray(result.artifactPaths) && result.artifactPaths.length) {
    lines.push('artifacts: ' + result.artifactPaths.join(', '));
  }
  lines.push('', 'session: ' + path.join(cwd, '.harness', 'session.json'),
    'logs: ' + path.join(home(), 'session.log'),
    '', '--- last log lines ---', lastLines(res.stdout, 40));
  return textResult(lines.join('\n'), false);
}

async function toolStatus() {
  const info = await cdpInfo();
  const edge = findEdge();
  const profile = process.env.EDGE_PROFILE
    ? path.resolve(process.env.EDGE_PROFILE)
    : path.join(home(), 'edge-profile');
  const mockPath = path.join(__dirname, 'mock', 'copilot.html');

  const daemonLine = await daemonStatusText(process.cwd());
  const sbx = osSandbox.probeSandbox();
  const rawHarnessMode = String(process.env.HARNESS_MODE || '').trim().toLowerCase();
  const defaultMode = ALLOWED_MODES.includes(rawHarnessMode) ? rawHarnessMode : 'yolo';
  const lines = [
    'harness: ' + __dirname,
    'agent: ' + AGENT,
    'node: ' + process.version,
    'platform: ' + process.platform + ' ' + process.arch,
    'edge: ' + (edge || 'NOT FOUND'),
    'edge profile: ' + profile,
    'cdp: ' + info.base + (info.ok ? ' (reachable)' : ' (not reachable)'),
    'browser: ' + (info.browser || '(unknown)'),
    'copilot pages: ' + (info.copilotPages ? info.copilotPages.length : 0),
    'mock: ' + (fs.existsSync(mockPath) ? 'available' : 'missing'),
    'mcp default mode: ' + defaultMode + ' (executes, deny list on); pass mode:"preview" to only propose',
    'HARNESS_MODE: ' + (rawHarnessMode || '(unset)') + ' (effective default: ' + defaultMode + ')',
    'sandbox: available=' + Boolean(sbx && sbx.available)
      + ' backend=' + (sbx && sbx.backend ? sbx.backend : 'none')
      + ' readProtect=' + Boolean(sbx && sbx.readProtect)
      + ' networkBlock=' + Boolean(sbx && sbx.networkBlock),
    'mock env: ' + (process.env.COPILOT_HARNESS_MOCK === '1' ? 'on' : 'off'),
    daemonLine,
    'active runs: ' + activeRuns.size,
  ];
  if (info.copilotPages) {
    for (const p of info.copilotPages) lines.push('  - ' + p.url);
  }
  if (!info.ok) {
    lines.push('', 'Edge is not running with CDP. Start it with:');
    lines.push('  node ' + path.join(__dirname, 'agent.js') + ' --login');
  } else if (!info.copilotPages || info.copilotPages.length === 0) {
    lines.push('', 'CDP is up, but no Copilot page is open. The harness will open one.');
  }
  return textResult(lines.join('\n'));
}

const TOOLS = [
  {
    name: 'copilot_run',
    description: 'Run an autonomous coding goal through the user\'s Edge Copilot chat. '
      + 'Copilot proposes bash; the harness executes approved actions in cwd and sends output back. '
      + 'mode yolo (default) executes without per-action approval '
      + '(deny list still on); mode preview only proposes; mode readonly is engine-enforced read-only; '
      + 'mode isolated runs in an OS Seatbelt/bwrap workspace-write sandbox. Can take minutes.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'The concrete task, with success criteria (optional when continue:true).' },
        cwd: { type: 'string', description: 'Project directory. Defaults to the MCP server cwd.' },
        mode: { type: 'string', enum: ALLOWED_MODES, description: 'Permission mode. Default yolo (executes, deny list on); isolated uses OS workspace-write sandbox.' },
        provider: { type: 'string', enum: ALLOWED_PROVIDERS, description: 'Model transport provider (default edge).' },
        model: { type: 'string', description: 'Model identifier for api/openai/anthropic/gemini/opencode providers.' },
        apiBase: { type: 'string', description: 'Optional OpenAI/Anthropic-compatible API base URL.' },
        nativeTools: { type: 'boolean', description: 'Enable native API tool calling for direct API providers.' },
        verify: { type: 'string', description: 'Verification manifest file path (relative to cwd or absolute).' },
        lang: { type: 'string', enum: ['vi', 'en'], description: 'Summary language: vi or en.' },
        continue: { type: 'boolean', description: 'Resume existing .harness/session.json in cwd.' },
        autoCompact: { type: 'integer', minimum: 2, maximum: 100, description: 'Auto-compact cadence in turns.' },
        timeoutMs: { type: 'integer', minimum: 5000, maximum: 3600000, description: 'Override run timeout in ms.' },
        noAttach: { type: 'boolean', description: 'Disable file attachments from Copilot.' },
        review: { type: 'boolean', description: 'Opt in to one independent reviewer turn after verification.' },
        reviewRequired: { type: 'boolean', description: 'Require a valid reviewer result before done.' },
        noNetwork: { type: 'boolean', description: 'Kernel-block outbound/inbound IP networking for executed commands (--no-network).' },
        report: { type: 'boolean', description: 'Enable run summary report mode (--report).' },
        persistentShell: { type: 'boolean', description: 'Reuse a persistent shell session across turns (--persistent-shell).' },
        worktree: { type: 'string', minLength: 1, description: 'Create and run inside a detached git worktree at this path (--worktree).' },
        maxTurns: { type: 'integer', minimum: 1, maximum: 200, description: 'Turn budget (default 40).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'copilot_status',
    description: 'Report whether Edge CDP and the Copilot page are reachable, plus harness/profile paths. '
      + 'Call this before copilot_run when unsure.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

const INSTRUCTIONS = [
  'Edge Copilot terminal harness.',
  'Call copilot_status first if Edge may not be running.',
  'copilot_run drives the user\'s Copilot chat; it can execute shell commands, so use readonly for reviews.',
  'If CDP is not reachable, ask the user to run: node agent.js --login (one-time Copilot sign-in).',
].join('\n');

let buffer = '';
const inFlightPromises = new Set();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

// Active copilot_run children keyed by requestId so ping, status, and cancel never block.
const activeRuns = new Map();

function cancelRunEntry(key, entry) {
  if (!entry || !entry.child) return;
  const child = entry.child;
  activeRuns.delete(key);
  killChildTree(child, 'SIGINT');
  if (entry.killTimer) clearTimeout(entry.killTimer);
  entry.killTimer = setTimeout(() => killChildTree(child, 'SIGKILL'), 5000);
}

function handleNotification(msg) {
  if (!msg || msg.method !== 'notifications/cancelled') return;
  const requestId = msg.params && (msg.params.requestId ?? msg.params.id);
  if (requestId == null) {
    for (const [k, entry] of [...activeRuns.entries()]) cancelRunEntry(k, entry);
    return;
  }
  const reqKey = String(requestId);
  const entry = activeRuns.get(reqKey);
  if (entry) cancelRunEntry(reqKey, entry);
}

function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.id == null) { handleNotification(msg); return; }
  const { id, method, params } = msg;

  // Liveness first: ping, metadata, and status must answer immediately without waiting on copilot_run.
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'copilot-edge-harness', version: VERSION },
        instructions: INSTRUCTIONS,
      },
    });
    return;
  }

  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'resources/list') {
    send({ jsonrpc: '2.0', id, result: { resources: [] } });
    return;
  }

  if (method === 'prompts/list') {
    send({ jsonrpc: '2.0', id, result: { prompts: [] } });
    return;
  }

  if (method === 'tools/call') {
    const name = params && params.name;
    const args = (params && params.arguments) || {};
    const meta = (params && params._meta) || {};
    const run = name === 'copilot_run'
      ? toolRun(args, id, meta)
      : name === 'copilot_status'
        ? toolStatus()
        : Promise.reject(new Error('Unknown tool: ' + name));

    inFlightPromises.add(run);
    run
      .then((result) => send({ jsonrpc: '2.0', id, result }))
      .catch((err) => send({
        jsonrpc: '2.0',
        id,
        result: textResult('Tool error: ' + err.message, true),
      }))
      .finally(() => inFlightPromises.delete(run));
    return;
  }

  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: 'Method not found: ' + method },
  });
}

if (require.main === module) {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        process.stderr.write('[copilot-mcp] invalid JSON line\n');
        continue;
      }
      try {
        handle(msg);
      } catch (e) {
        process.stderr.write('[copilot-mcp] handler error: ' + e.message + '\n');
      }
    }
  });

  process.stdin.on('end', () => {
    for (const [k, entry] of [...activeRuns.entries()]) {
      cancelRunEntry(k, entry);
    }
    const done = Promise.allSettled([...inFlightPromises]);
    const safety = setTimeout(() => process.exit(0), 6000);
    if (typeof safety.unref === 'function') safety.unref();
    done.then(() => process.exit(0));
  });

  process.stderr.write('[copilot-mcp] ready (' + VERSION + ')\n');
}

module.exports = {
  VERSION,
  TOOLS,
  ALLOWED_MODES,
  ALLOWED_PROVIDERS,
  effectiveDefaultMode,
  validateWorktree,
  buildRunArgv,
  daemonStatusText,
  toolStatus,
  toolRun,
};
