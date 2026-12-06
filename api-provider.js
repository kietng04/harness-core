'use strict';

/*
 * Native zero-dependency LLM API Provider (OpenAI / OpenAI-compatible,
 * Anthropic Messages with Prompt Caching, Google Gemini).
 *
 * Eliminates browser CDP and per-turn CLI subprocess cold-start overhead:
 *   - Real-time SSE token streaming (TTFT & tokens/sec telemetry)
 *   - Native Prompt Caching (Anthropic ephemeral breakpoints + prefix stability)
 *   - Exponential backoff with full jitter + Retry-After header support
 *   - Per-model Circuit Breaker + health/latency EMA tracking
 *   - Role-based model routing (main / explore / review / compact)
 */

const crypto = require('crypto');

const DEFAULT_BASES = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  deepseek: 'https://api.deepseek.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  groq: 'https://api.groq.com/openai/v1',
  ollama: 'http://127.0.0.1:11434/v1',
};

const SYSTEM_TRANSPORT_PROMPT = [
  'You are an autonomous coding agent operating inside harness-core.',
  'The harness owns workspace tools, shell execution, verification, and observations.',
  'Follow the user prompt protocol strictly: reply with exactly ONE fenced code block',
  '(JSON typed tool/actions envelope, bash script, DONE, BLOCKED, COMPACT, or REVIEW).',
].join(' ');

const HARNESS_TOOL_SCHEMAS = [
  { name: 'repo.search', description: 'Search codebase (hybrid BM25F/semantic/literal/regex)', parameters: { type: 'object', properties: { query: { type: 'string' }, match: { type: 'string' }, strategy: { type: 'string' }, scope: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' } }, required: ['query'] } },
  { name: 'repo.read', description: 'Read file line range with digest & optional hashlines', parameters: { type: 'object', properties: { path: { type: 'string' }, from: { type: 'number' }, to: { type: 'number' }, hashlines: { type: 'boolean' }, expectedDigest: { type: 'string' } }, required: ['path'] } },
  { name: 'repo.map', description: 'PageRank dependency-ranked repository map', parameters: { type: 'object', properties: { query: { type: 'string' }, scope: { type: 'array', items: { type: 'string' } }, limit: { type: 'number' } } } },
  { name: 'repo.outline', description: 'Structured multi-language symbol outline for a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'repo.locate', description: 'Locate definitions, callers/callees, impacted files and tests', parameters: { type: 'object', properties: { query: { type: 'string' }, symbol: { type: 'string' }, path: { type: 'string' }, line: { type: 'number' } } } },
  { name: 'repo.symbol', description: 'Find exact symbol definition across the repo', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
  { name: 'repo.references', description: 'Find symbol references across the repo', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
  { name: 'repo.apply_patch', description: 'Apply surgical/symbol/unified edits to workspace files', parameters: { type: 'object', properties: { changes: { type: 'array' }, diff: { type: 'string' }, format: { type: 'string' } } } },
  { name: 'repo.apply_transaction', description: 'Atomic multi-file transaction with in-RAM syntax check & auto-rollback', parameters: { type: 'object', properties: { changes: { type: 'array' }, verifyCommand: { type: 'string' }, lspDiagnostics: { type: 'boolean' } }, required: ['changes'] } },
  { name: 'lsp.query', description: 'Query persistent Language Server (diagnostics, definition, references, hover)', parameters: { type: 'object', properties: { action: { type: 'string' }, path: { type: 'string' }, line: { type: 'number' }, column: { type: 'number' } }, required: ['action'] } },
  { name: 'workspace.test', description: 'Run targeted module/filter test suite', parameters: { type: 'object', properties: { module: { type: 'string' }, filter: { type: 'string' }, command: { type: 'string' } } } },
  { name: 'workspace.diagnostics', description: 'Run compiler/typechecker diagnostics', parameters: { type: 'object', properties: { module: { type: 'string' }, path: { type: 'string' } } } },
  { name: 'agent.race', description: 'Run N parallel Best-of-N patch strategies & accept first passing verifyCommand', parameters: { type: 'object', properties: { strategies: { type: 'array' }, verifyCommand: { type: 'string' }, autoApply: { type: 'boolean' } }, required: ['strategies', 'verifyCommand'] } },
  { name: 'harness.bash', description: 'Run bash commands in workspace', parameters: { type: 'object', properties: { script: { type: 'string' }, note: { type: 'string' } }, required: ['script'] } },
  { name: 'harness.done', description: 'Finish task when verified', parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } },
];

function toApiToolName(name) {
  return String(name || '').replace(/\./g, '_');
}

function fromApiToolName(apiName, tools) {
  const s = String(apiName || '');
  if (Array.isArray(tools) && tools.length) {
    const custom = tools.find((t) => t && (toApiToolName(t.name) === s || t.name === s));
    if (custom) return custom.name;
  }
  const match = HARNESS_TOOL_SCHEMAS.find((t) => toApiToolName(t.name) === s || t.name === s);
  return match ? match.name : s.replace(/_/g, '.');
}

function chooseTurnProfile(state = {}) {
  const hasFailed = !!(state.lastFailedTest || (state.newDiagnostics && state.newDiagnostics.length) || state.forceChange);
  const lastExit = state.last ? Number(state.last.exit || 0) : 0;
  if (hasFailed || lastExit !== 0 || (state.turn || 0) >= 8) {
    return { effort: 'high', thinkingBudget: 4096, tier: 'deep' };
  }
  if ((state.turn || 0) === 0) {
    return { effort: 'medium', thinkingBudget: 1536, tier: 'plan' };
  }
  return { effort: 'low', thinkingBudget: 0, tier: 'fast' };
}

/* --------------------------------------------------------- circuit breaker */

class CircuitBreaker {
  constructor(opts = {}) {
    this.threshold = Math.max(1, Number(opts.threshold) || 3);
    this.cooldownMs = Math.max(1000, Number(opts.cooldownMs) || 30000);
    this.models = new Map();
  }

  _entry(key) {
    let e = this.models.get(key);
    if (!e) {
      e = { failures: 0, openedAt: 0, emaMs: 0, calls: 0, lastError: '', probing: false };
      this.models.set(key, e);
    }
    return e;
  }

  isOpen(key, now = Date.now()) {
    const e = this.models.get(key);
    if (!e || e.failures < this.threshold) return false;
    if (now - e.openedAt < this.cooldownMs) return true;
    return !!e.probing; // half-open: only 1 concurrent probe allowed
  }

  tryAcquire(key, now = Date.now()) {
    const e = this.models.get(key);
    if (!e || e.failures < this.threshold) return true;
    if (now - e.openedAt < this.cooldownMs) return false;
    if (e.probing) return false;
    e.probing = true;
    return true;
  }

  releaseProbe(key) {
    const e = this.models.get(key);
    if (e) e.probing = false;
  }

  lastError(key) {
    const e = this.models.get(key);
    return (e && e.lastError) || 'provider_rate_limit';
  }

  recordSuccess(key, durationMs = 0) {
    const e = this._entry(key);
    e.failures = 0;
    e.openedAt = 0;
    e.probing = false;
    e.lastError = '';
    e.calls++;
    e.emaMs = e.emaMs ? Math.round(e.emaMs * 0.7 + durationMs * 0.3) : Math.round(durationMs);
  }

  recordFailure(key, code = 'error', now = Date.now()) {
    const e = this._entry(key);
    e.probing = false;
    e.failures++;
    e.lastError = String(code || 'error');
    if (e.failures >= this.threshold) e.openedAt = now;
  }

  stats() {
    const out = {};
    for (const [k, v] of this.models) out[k] = { ...v, open: this.isOpen(k) };
    return out;
  }
}

const sharedBreaker = new CircuitBreaker();

/* ----------------------------------------------------------- dialect/auth */

function detectDialect(model, explicitDialect, baseUrl) {
  const d = String(explicitDialect || '').toLowerCase();
  if (['anthropic', 'openai', 'gemini'].includes(d)) return d;
  const m = String(model || '').toLowerCase();
  const base = String(baseUrl || process.env.HARNESS_API_BASE || '').toLowerCase();
  if (base.includes('anthropic.com')) return 'anthropic';
  if (base.includes('generativelanguage.googleapis.com')) return 'gemini';
  if (
    m.startsWith('openrouter/') ||
    base.includes('openrouter.ai') ||
    base.includes('api.openai.com') ||
    base.includes('api.deepseek.com') ||
    base.includes('api.groq.com') ||
    base.includes('together.xyz') ||
    base.includes('fireworks.ai')
  ) return 'openai';
  if (m.startsWith('anthropic/') || /^claude[-_]/.test(m)) return 'anthropic';
  if (m.startsWith('google/') || m.startsWith('gemini/') || /^gemini[-_]/.test(m)) return 'gemini';
  return 'openai';
}

function stripProviderPrefix(model) {
  const s = String(model || '').trim();
  const slash = s.indexOf('/');
  if (slash <= 0) return s;
  const prefix = s.slice(0, slash).toLowerCase();
  if (['openai', 'anthropic', 'google', 'gemini', 'deepseek', 'groq', 'ollama', 'openrouter'].includes(prefix)) {
    return s.slice(slash + 1);
  }
  return s;
}

function resolveBaseUrl(model, dialect, explicitBase) {
  if (explicitBase) return String(explicitBase).replace(/\/+$/, '');
  if (process.env.HARNESS_API_BASE) return process.env.HARNESS_API_BASE.replace(/\/+$/, '');
  const prefix = String(model || '').split('/')[0].toLowerCase();
  if (DEFAULT_BASES[prefix]) return DEFAULT_BASES[prefix];
  if (dialect === 'anthropic') return (process.env.ANTHROPIC_BASE_URL || DEFAULT_BASES.anthropic).replace(/\/+$/, '');
  if (dialect === 'gemini') return (process.env.GEMINI_BASE_URL || DEFAULT_BASES.gemini).replace(/\/+$/, '');
  return (process.env.OPENAI_BASE_URL || DEFAULT_BASES.openai).replace(/\/+$/, '');
}

function resolveApiKey(model, dialect, explicitKey) {
  if (explicitKey) return explicitKey;
  if (process.env.HARNESS_API_KEY) return process.env.HARNESS_API_KEY;
  const prefix = String(model || '').split('/')[0].toLowerCase();
  if (prefix === 'deepseek' && process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  if (prefix === 'openrouter' && process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  if (prefix === 'groq' && process.env.GROQ_API_KEY) return process.env.GROQ_API_KEY;
  if (dialect === 'anthropic') return process.env.ANTHROPIC_API_KEY || '';
  if (dialect === 'gemini') return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
  return process.env.OPENAI_API_KEY || process.env.OPENCODE_API_KEY || '';
}

function resolveRoleModel(role, defaultModel) {
  const r = String(role || 'main').toUpperCase();
  return process.env['HARNESS_MODEL_' + r]
    || (r === 'EXPLORE' || r === 'REVIEW' || r === 'TESTER' ? process.env.HARNESS_SUBAGENT_MODEL : '')
    || defaultModel;
}

function classifyHttpFailure(status, bodyText) {
  const s = String(bodyText || '').toLowerCase();
  if (status === 429 || /rate.?limit|quota|too many requests/.test(s)) return 'provider_rate_limit';
  if (status === 401 || status === 403 || /invalid api key|unauthorized|authentication/.test(s)) return 'provider_auth';
  if (status === 404 || /model.*not found|does not exist|invalid model/.test(s)) return 'provider_model';
  if (status === 408 || status === 504 || /timeout|timed out/.test(s)) return 'provider_timeout';
  if (status >= 500 || status === 529) return 'provider_overloaded';
  return 'provider_error';
}

function isRetryable(status, code) {
  if (status === 429 || status === 408 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529) {
    return true;
  }
  return ['provider_rate_limit', 'provider_overloaded', 'provider_timeout', 'provider_network'].includes(code);
}

function parseRetryAfterMs(headers) {
  if (!headers || typeof headers.get !== 'function') return 0;
  const raw = headers.get('retry-after');
  if (!raw) return 0;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60000);
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) return Math.max(0, Math.min(dateMs - Date.now(), 60000));
  return 0;
}

function backoffDelayMs(attempt, retryAfterMs = 0) {
  if (retryAfterMs > 0) return retryAfterMs;
  const base = Math.min(16000, 400 * Math.pow(2, attempt));
  return Math.floor(base * (0.5 + Math.random() * 0.5));
}

/* --------------------------------------------------------------- SSE parser */

const MAX_SSE_LINE_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

function redactSecret(text, secret) {
  const s = String(text || '');
  const k = String(secret || '');
  if (!k || k.length < 6) return s;
  let out = s.split(k).join('[REDACTED]');
  const enc = encodeURIComponent(k);
  if (enc !== k) out = out.split(enc).join('[REDACTED]');
  return out;
}

async function readSseStream(body, onEvent, opts = {}) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines = [];
  let dataBytes = 0;
  const reader = body.getReader();
  const stallTimeoutMs = Number(opts.stallTimeoutMs) > 0 ? Number(opts.stallTimeoutMs) : 0;
  const flushEvent = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    dataBytes = 0;
    if (payload) onEvent(payload);
  };
  const processLine = (rawLine) => {
    const line = rawLine.replace(/\r$/, '');
    if (!line) {
      flushEvent();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      const part = line.slice(5).replace(/^ /, '');
      dataBytes += part.length;
      if (dataBytes > MAX_SSE_LINE_BYTES) {
        throw new Error('SSE event exceeded maximum size limit');
      }
      dataLines.push(part);
    }
  };
  const readWithStallGuard = async () => {
    if (!stallTimeoutMs) return await reader.read();
    let stallTimer = null;
    try {
      return await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          stallTimer = setTimeout(() => {
            const err = new Error('SSE stream stalled for ' + Math.round(stallTimeoutMs / 1000) + 's');
            err.code = 'provider_timeout';
            reject(err);
          }, stallTimeoutMs);
          if (typeof stallTimer.unref === 'function') stallTimer.unref();
        }),
      ]);
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
    }
  };
  try {
    while (true) {
      const { value, done } = await readWithStallGuard();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_SSE_LINE_BYTES && !buffer.includes('\n')) {
        throw new Error('SSE line exceeded maximum size limit');
      }
      let sep;
      while ((sep = buffer.indexOf('\n')) >= 0) {
        processLine(buffer.slice(0, sep));
        buffer = buffer.slice(sep + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer) {
      for (const rem of buffer.split('\n')) processLine(rem);
    }
    flushEvent();
  } catch (err) {
    try { await reader.cancel(); } catch {}
    throw err;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

/* --------------------------------------------------------- request builders */

function safeJsonParseObject(str) {
  if (typeof str !== 'string') return (str && typeof str === 'object') ? str : {};
  const s = str.trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isOpenAiReasoningModel(modelName) {
  return /^(?:[^/]+\/)?(?:o1|o3|o4|gpt-5|deepseek-reasoner|qwq)/i.test(String(modelName || ''));
}

function supportsAnthropicThinking(modelName) {
  return /claude-(?:3-7|sonnet-4|opus-4|haiku-4|4)/i.test(String(modelName || ''));
}

function stringifyToolResult(tr) {
  if (!tr) return '';
  if (typeof tr.content === 'string') return tr.content;
  const val = tr.output != null ? tr.output : (tr.result != null ? tr.result : (tr.error != null ? { error: tr.error } : ''));
  return typeof val === 'string' ? val : JSON.stringify(val);
}

function messageTextValue(m) {
  return String(m && m.content != null ? m.content : '');
}

function hasNativeToolPayload(messages) {
  return Array.isArray(messages) && messages.some((m) =>
    m && ((m.role === 'tool' && Array.isArray(m.toolResults)) || (Array.isArray(m.toolCalls) && m.toolCalls.length > 0))
  );
}

function normalizeAlternatingMessages(systemPrompt, rawMessages) {
  const sysParts = [];
  if (systemPrompt && String(systemPrompt).trim()) sysParts.push(String(systemPrompt));
  const merged = [];
  for (const m of rawMessages) {
    if (!m) continue;
    const text = messageTextValue(m);
    if (m.role === 'system') {
      if (text.trim()) sysParts.push(text);
      continue;
    }
    if (m.role === 'tool' && Array.isArray(m.toolResults)) {
      const blocks = m.toolResults.map((tr, i) => ({
        type: 'tool_result',
        tool_use_id: tr.id || tr.toolCallId || ('call_' + i),
        name: toApiToolName(tr.name || tr.tool || 'tool'),
        content: stringifyToolResult(tr),
        rawResult: tr,
        is_error: !!(tr.isError || tr.ok === false),
      }));
      if (text.trim()) blocks.push({ type: 'text', text });
      const prev = merged.length ? merged[merged.length - 1] : null;
      if (prev && prev.role === 'user') {
        prev.blocks.push(...blocks);
        if (text) prev.content = prev.content ? (prev.content + '\n\n' + text) : text;
        prev._staticLast = prev._staticLast || !!m._staticLast;
      } else {
        merged.push({ role: 'user', content: text, blocks, _staticLast: !!m._staticLast });
      }
      continue;
    }
    const toolCalls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
    if (!text && !toolCalls.length) continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const blocks = [];
    if (text) blocks.push({ type: 'text', text });
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i];
      blocks.push({
        type: 'tool_use',
        id: tc.id || ('call_' + i),
        name: toApiToolName(tc.name || tc.tool || 'tool'),
        input: (tc.args && typeof tc.args === 'object') ? tc.args : {},
      });
    }
    const prev = merged.length ? merged[merged.length - 1] : null;
    if (prev && prev.role === role) {
      prev.blocks.push(...blocks);
      if (text) prev.content = prev.content ? (prev.content + '\n\n' + text) : text;
      prev._staticLast = prev._staticLast || !!m._staticLast;
    } else {
      merged.push({ role, content: text, blocks, _staticLast: !!m._staticLast });
    }
  }
  return { systemText: sysParts.join('\n\n'), messages: merged };
}

function buildOpenAiRequest(baseUrl, apiKey, modelName, systemPrompt, messages, opts = {}) {
  const apiMessages = [];
  if (systemPrompt) apiMessages.push({ role: 'system', content: systemPrompt });
  if (Array.isArray(opts.staticPrefixMessages)) {
    for (const m of opts.staticPrefixMessages) apiMessages.push({ role: m.role, content: m.content });
  }
  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length) {
      apiMessages.push({
        role: 'assistant',
        content: m.content ? String(m.content) : null,
        tool_calls: m.toolCalls.map((tc, i) => ({
          id: tc.id || ('call_' + i),
          type: 'function',
          function: {
            name: toApiToolName(tc.name || tc.tool || 'tool'),
            arguments: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args || {}),
          },
        })),
      });
      continue;
    }
    if (m.role === 'tool' && Array.isArray(m.toolResults)) {
      for (let i = 0; i < m.toolResults.length; i++) {
        const tr = m.toolResults[i];
        apiMessages.push({
          role: 'tool',
          tool_call_id: tr.id || tr.toolCallId || ('call_' + i),
          content: stringifyToolResult(tr),
        });
      }
      continue;
    }
    apiMessages.push({ role: m.role, content: m.content });
  }
  const tools = Array.isArray(opts.tools) && opts.tools.length
    ? opts.tools.map((t) => ({
      type: 'function',
      function: { name: toApiToolName(t.name), description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } },
    }))
    : null;
  const reasoningModel = isOpenAiReasoningModel(modelName);
  const tokenLimitField = opts.maxTokens
    ? (reasoningModel ? { max_completion_tokens: opts.maxTokens } : { max_tokens: opts.maxTokens })
    : {};
  const body = {
    model: modelName,
    messages: apiMessages,
    stream: opts.stream !== false,
    ...(opts.stream !== false ? { stream_options: { include_usage: true } } : {}),
    ...(opts.temperature != null && (!reasoningModel || opts.forceTemperature) ? { temperature: opts.temperature } : {}),
    ...tokenLimitField,
    ...(opts.promptCacheKey ? { prompt_cache_key: String(opts.promptCacheKey) } : {}),
    ...(opts.reasoningEffort && (reasoningModel || opts.forceReasoningEffort) ? { reasoning_effort: String(opts.reasoningEffort) } : {}),
    ...(tools ? { tools, parallel_tool_calls: opts.parallelToolCalls !== false } : {}),
  };
  const headers = {
    'content-type': 'application/json',
    ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}),
    ...(opts.headers || {}),
  };
  return { url: baseUrl + '/chat/completions', headers, body };
}

function buildAnthropicRequest(baseUrl, apiKey, modelName, systemPrompt, messages, opts = {}) {
  const enableCache = opts.promptCache !== false;
  const rawAll = [
    ...(Array.isArray(opts.staticPrefixMessages) ? opts.staticPrefixMessages.map((m, idx, arr) => ({ ...m, _staticLast: idx === arr.length - 1 })) : []),
    ...messages.map((m) => ({ ...m, _staticLast: false })),
  ];
  const { systemText, messages: allMsgs } = normalizeAlternatingMessages(systemPrompt, rawAll);
  const system = systemText
    ? (enableCache ? [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }] : systemText)
    : undefined;
  // 3-breakpoint KV prompt caching: system + static prefix/tools + latest user turn
  const apiMessages = allMsgs.map((m, idx) => {
    const isLastUser = m.role === 'user' && idx === allMsgs.length - 1 && allMsgs.length >= 3;
    const hasStructured = Array.isArray(m.blocks) && m.blocks.some((b) => b.type !== 'text');
    const isCacheAnchor = enableCache && (m._staticLast || isLastUser) && (m.content.length > 0 || hasStructured);
    if (hasStructured) {
      const formattedBlocks = m.blocks.map((b) => {
        if (b.type === 'tool_use') return { type: 'tool_use', id: b.id, name: b.name, input: b.input || {} };
        if (b.type === 'tool_result') {
          return {
            type: 'tool_result',
            tool_use_id: b.tool_use_id,
            content: b.content,
            ...(b.is_error ? { is_error: true } : {}),
          };
        }
        return { type: 'text', text: b.text };
      });
      if (isCacheAnchor && formattedBlocks.length) {
        formattedBlocks[formattedBlocks.length - 1] = {
          ...formattedBlocks[formattedBlocks.length - 1],
          cache_control: { type: 'ephemeral' },
        };
      }
      return { role: m.role, content: formattedBlocks };
    }
    if (isCacheAnchor) {
      return {
        role: m.role,
        content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }],
      };
    }
    return { role: m.role, content: m.content };
  });
  const tools = Array.isArray(opts.tools) && opts.tools.length
    ? opts.tools.map((t, idx, arr) => ({
      name: toApiToolName(t.name),
      description: t.description || '',
      input_schema: t.parameters || { type: 'object', properties: {} },
      ...(enableCache && idx === arr.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }))
    : null;
  const rawBudget = Number(opts.thinkingBudget) || 0;
  const thinkingBudget = (rawBudget > 0 && (opts.forceThinking || supportsAnthropicThinking(modelName))) ? rawBudget : 0;
  const maxTokens = thinkingBudget > 0
    ? Math.max(Number(opts.maxTokens) || 0, thinkingBudget + 4096)
    : (Number(opts.maxTokens) || 8192);
  const body = {
    model: modelName,
    max_tokens: maxTokens,
    ...(system !== undefined ? { system } : {}),
    messages: apiMessages,
    stream: opts.stream !== false,
    ...(tools ? { tools } : {}),
    ...(thinkingBudget > 0 ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : {}),
    ...(opts.temperature != null && thinkingBudget <= 0 ? { temperature: opts.temperature } : {}),
  };
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(apiKey ? { 'x-api-key': apiKey } : {}),
    ...(opts.headers || {}),
  };
  return { url: baseUrl + '/messages', headers, body };
}

function buildGeminiRequest(baseUrl, apiKey, modelName, systemPrompt, messages, opts = {}) {
  const rawMerged = [...(Array.isArray(opts.staticPrefixMessages) ? opts.staticPrefixMessages : []), ...messages];
  const { systemText, messages: merged } = normalizeAlternatingMessages(systemPrompt, rawMerged);
  const contents = merged.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: Array.isArray(m.blocks) && m.blocks.some((b) => b.type !== 'text')
      ? m.blocks.map((b) => {
        if (b.type === 'tool_use') return { functionCall: { name: b.name, args: b.input || {} } };
        if (b.type === 'tool_result') {
          const r = b.rawResult;
          const resp = (r && r.response && typeof r.response === 'object')
            ? r.response
            : (b.is_error ? { error: b.content } : { result: b.content });
          return { functionResponse: { name: b.name, response: resp } };
        }
        return { text: b.text };
      })
      : [{ text: m.content }],
  }));
  const tools = Array.isArray(opts.tools) && opts.tools.length
    ? [{
      functionDeclarations: opts.tools.map((t) => ({
        name: toApiToolName(t.name),
        description: t.description || '',
        parameters: t.parameters || { type: 'object', properties: {} },
      })),
    }]
    : null;
  const thinkingBudget = opts.thinkingBudget != null ? Number(opts.thinkingBudget) : null;
  const body = {
    contents,
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    ...(tools ? { tools } : {}),
    generationConfig: {
      ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
      ...(opts.maxTokens ? { maxOutputTokens: opts.maxTokens } : {}),
      ...(thinkingBudget != null && thinkingBudget > 0 ? { thinkingConfig: { thinkingBudget } } : {}),
    },
  };
  const action = opts.stream !== false ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const headers = {
    'content-type': 'application/json',
    ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
    ...(opts.headers || {}),
  };
  return { url: baseUrl + '/models/' + encodeURIComponent(modelName) + ':' + action, headers, body };
}

/* --------------------------------------------------------------- create API */

function create(options = {}) {
  const model = String(options.model || process.env.HARNESS_MODEL || '').trim();
  if (!model) throw new Error('API provider needs a model (--model or HARNESS_MODEL).');
  const dialect = detectDialect(model, options.dialect, options.baseUrl);
  const baseUrl = resolveBaseUrl(model, dialect, options.baseUrl);
  const isOpenRouterBase = baseUrl.toLowerCase().includes('openrouter.ai');
  const modelName = options.keepModelPrefix
    ? model
    : (isOpenRouterBase && !/^openrouter\//i.test(model) ? model : stripProviderPrefix(model));
  const apiKey = resolveApiKey(model, dialect, options.apiKey);
  const timeoutMs = Math.max(5000, Number(options.timeoutMs) || 180000);
  const stallTimeoutMs = Math.min(timeoutMs, Math.max(5000, Number(options.stallTimeoutMs) || 45000));
  const maxRetries = options.maxRetries != null ? Math.max(0, Number(options.maxRetries)) : 2;
  const maxHistoryMessages = Math.max(4, Number(options.maxHistoryMessages) || 40);
  const breaker = options.breaker || sharedBreaker;
  const systemPrompt = options.systemPrompt || SYSTEM_TRANSPORT_PROMPT;
  const fetchImpl = options.fetch || globalThis.fetch;

  let sessionID = options.sessionID || ('api-' + crypto.randomBytes(4).toString('hex'));
  let messages = Array.isArray(options.messages) ? options.messages.slice() : [];

  function setSession(id) {
    if (id) sessionID = String(id);
  }

  function reset() {
    sessionID = 'api-' + crypto.randomBytes(4).toString('hex');
    messages = [];
  }

  function trimHistory() {
    if (messages.length <= maxHistoryMessages) return;
    // Keep the bootstrap exchange + recent tail while never orphaning a `tool` message
    // or severing an assistant `toolCalls` message from its `tool` response.
    let headEnd = Math.min(2, messages.length);
    if (headEnd === 2 && messages[1] && Array.isArray(messages[1].toolCalls) && messages[1].toolCalls.length
        && messages[2] && messages[2].role === 'tool') {
      headEnd = 3;
    }
    const head = messages.slice(0, headEnd);
    const tailLimit = Math.max(2, maxHistoryMessages - head.length);
    let tailStart = Math.max(headEnd, messages.length - tailLimit);
    while (tailStart < messages.length && (
      messages[tailStart].role === 'tool'
      || (head.length && head[head.length - 1].role === messages[tailStart].role)
      || (head.length && head[head.length - 1].role === 'tool' && messages[tailStart].role === 'user')
    )) {
      tailStart++;
    }
    // If tail was forced empty on short windows, drop only oldest non-head turns instead
    if (tailStart >= messages.length && messages.length > headEnd) {
      tailStart = Math.max(headEnd, messages.length - tailLimit);
      while (tailStart > headEnd && messages[tailStart].role === 'tool') tailStart--;
    }
    const tail = messages.slice(tailStart);
    messages = [...head, ...tail];
  }

  async function sendOnce(reqMessages, meta = {}) {
    const reqOpts = {
      stream: meta.stream != null ? meta.stream : options.stream !== false,
      promptCache: options.promptCache !== false,
      promptCacheKey: meta.promptCacheKey || options.promptCacheKey,
      reasoningEffort: meta.reasoningEffort || options.reasoningEffort,
      thinkingBudget: meta.thinkingBudget != null ? meta.thinkingBudget : options.thinkingBudget,
      tools: meta.tools || options.tools || (options.nativeTools ? HARNESS_TOOL_SCHEMAS : null),
      staticPrefixMessages: meta.staticPrefixMessages || options.staticPrefixMessages || null,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      headers: options.headers,
    };
    const activeSystem = meta.systemPrompt || systemPrompt;
    const req = dialect === 'anthropic'
      ? buildAnthropicRequest(baseUrl, apiKey, modelName, activeSystem, reqMessages, reqOpts)
      : dialect === 'gemini'
        ? buildGeminiRequest(baseUrl, apiKey, modelName, activeSystem, reqMessages, reqOpts)
        : buildOpenAiRequest(baseUrl, apiKey, modelName, activeSystem, reqMessages, reqOpts);

    const started = Date.now();
    let ttftMs = null;
    const callerSignal = meta.signal || options.signal || null;
    const ac = new AbortController();
    let timedOutFlag = false;
    const onCallerAbort = () => ac.abort(new Error('aborted'));
    if (callerSignal) {
      if (callerSignal.aborted) {
        return {
          ok: false,
          status: 0,
          retryAfterMs: 0,
          hadSideEffects: false,
          error: { code: 'provider_aborted', message: 'API request aborted' },
          durationMs: 0,
        };
      }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOutFlag = true;
      ac.abort(new Error('timeout'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const readyCallIds = new Set();
    try {
      const res = await fetchImpl(req.url, {
        method: 'POST',
        headers: req.headers,
        body: JSON.stringify(req.body),
        signal: ac.signal,
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const code = classifyHttpFailure(res.status, errBody);
        return {
          ok: false,
          status: res.status,
          retryAfterMs: parseRetryAfterMs(res.headers),
          hadSideEffects: false,
          error: {
            code,
            message: redactSecret(('HTTP ' + res.status + ': ' + errBody.slice(0, 800)).trim(), apiKey),
          },
          durationMs: Date.now() - started,
        };
      }

      const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
      let text = '';
      let reasoning = '';
      let totalResponseBytes = 0;
      let malformedToolJson = false;
      const toolCalls = [];
      const openAiCalls = new Map();     // idx -> { id, name, argsStr, readyEmitted }
      const anthropicBlocks = new Map(); // index -> { id, name, argsStr, initialInput }
      const onDelta = typeof meta.onDelta === 'function' ? meta.onDelta : options.onDelta;
      const onToolCallReady = typeof meta.onToolCallReady === 'function' ? meta.onToolCallReady : options.onToolCallReady;

      const trackBytes = (chunk) => {
        totalResponseBytes += String(chunk || '').length;
        if (totalResponseBytes > MAX_RESPONSE_BYTES) {
          throw new Error('API response exceeded maximum size limit');
        }
      };

      const emitToolCall = (rawCall) => {
        const key = String(rawCall.id || (rawCall.name + ':' + toolCalls.length));
        if (readyCallIds.has(key)) return;
        readyCallIds.add(key);
        const normalized = {
          id: rawCall.id || ('call_' + toolCalls.length),
          name: rawCall.name,
          tool: fromApiToolName(rawCall.name, reqOpts.tools),
          args: rawCall.args || {},
        };
        toolCalls.push(normalized);
        if (onToolCallReady) {
          try { onToolCallReady(normalized, meta.turn); } catch {}
        }
      };

      const tryFlushOpenAiCall = (slot, force = false) => {
        if (!slot || slot.readyEmitted || !slot.name) return;
        const trimmed = String(slot.argsStr || '').trim();
        if (!force && !trimmed) return;
        if (!trimmed) {
          slot.readyEmitted = true;
          emitToolCall({ id: slot.id, name: slot.name, args: {} });
          return;
        }
        const parsed = safeJsonParseObject(trimmed);
        if (parsed !== null) {
          slot.readyEmitted = true;
          emitToolCall({ id: slot.id, name: slot.name, args: parsed });
        } else if (force) {
          slot.readyEmitted = true;
          malformedToolJson = true;
        }
      };

      const flushAnthropicSlot = (slot) => {
        if (!slot || !slot.name) return;
        const trimmed = String(slot.argsStr || '').trim();
        if (!trimmed) {
          emitToolCall({ id: slot.id, name: slot.name, args: slot.initialInput || {} });
          return;
        }
        const parsed = safeJsonParseObject(trimmed);
        if (parsed !== null) {
          emitToolCall({ id: slot.id, name: slot.name, args: parsed });
        } else {
          malformedToolJson = true;
        }
      };

      const emit = (chunk, isReasoning = false) => {
        if (!chunk) return;
        trackBytes(chunk);
        if (ttftMs === null) ttftMs = Date.now() - started;
        if (isReasoning) reasoning += chunk;
        else text += chunk;
        if (onDelta) {
          try { onDelta({ text: isReasoning ? '' : chunk, reasoning: isReasoning ? chunk : '', turn: meta.turn }); } catch {}
        }
      };

      const contentType = String((res.headers && res.headers.get && res.headers.get('content-type')) || '').toLowerCase();
      const isStream = reqOpts.stream && res.body && typeof res.body.getReader === 'function' && contentType.includes('text/event-stream');

      if (isStream) {
        await readSseStream(res.body, (data) => {
          if (data === '[DONE]') return;
          let obj;
          try { obj = JSON.parse(data); } catch { return; }
          if (obj && (obj.type === 'error' || obj.error)) {
            const errObj = (obj.error && typeof obj.error === 'object') ? obj.error : obj;
            const errType = String(errObj.type || '');
            const defaultStatus = errType === 'overloaded_error' ? 529 : (errType === 'rate_limit_error' ? 429 : 500);
            const sseStatus = Number(errObj.status || errObj.code) || defaultStatus;
            const errMsg = String(errObj.message || JSON.stringify(errObj));
            const sseErr = new Error(errMsg);
            sseErr.sseStatus = sseStatus;
            sseErr.sseCode = classifyHttpFailure(sseStatus, errMsg + ' ' + errType);
            throw sseErr;
          }
          if (dialect === 'openai') {
            const choice = obj.choices && obj.choices[0];
            const delta = choice && choice.delta;
            if (delta) {
              if (typeof delta.content === 'string') emit(delta.content, false);
              if (typeof delta.reasoning_content === 'string') emit(delta.reasoning_content, true);
              if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                  const idx = Number(tc.index || 0);
                  // Starting a higher tool_call index means earlier index finished streaming!
                  for (const [prevIdx, prevSlot] of openAiCalls) {
                    if (prevIdx < idx) tryFlushOpenAiCall(prevSlot, true);
                  }
                  let slot = openAiCalls.get(idx);
                  if (!slot) {
                    slot = { id: tc.id || ('call_' + idx), name: '', argsStr: '', readyEmitted: false };
                    openAiCalls.set(idx, slot);
                  }
                  if (tc.id) slot.id = tc.id;
                  if (tc.function) {
                    if (tc.function.name) slot.name += tc.function.name;
                    if (typeof tc.function.arguments === 'string') {
                      trackBytes(tc.function.arguments);
                      slot.argsStr += tc.function.arguments;
                    }
                  }
                  // Speculatively execute immediately once balanced JSON object completes
                  tryFlushOpenAiCall(slot, false);
                }
              }
            }
            if (choice && choice.finish_reason) {
              for (const slot of openAiCalls.values()) tryFlushOpenAiCall(slot, true);
            }
            if (obj.usage) {
              tokens.input = Number(obj.usage.prompt_tokens) || tokens.input;
              tokens.output = Number(obj.usage.completion_tokens) || tokens.output;
              tokens.total = Number(obj.usage.total_tokens) || (tokens.input + tokens.output);
              if (obj.usage.prompt_tokens_details && obj.usage.prompt_tokens_details.cached_tokens) {
                tokens.cacheRead = Number(obj.usage.prompt_tokens_details.cached_tokens) || 0;
              }
              if (obj.usage.prompt_cache_hit_tokens) {
                tokens.cacheRead = Number(obj.usage.prompt_cache_hit_tokens) || tokens.cacheRead;
              }
            }
          } else if (dialect === 'anthropic') {
            if (obj.type === 'message_start' && obj.message && obj.message.usage) {
              const u = obj.message.usage;
              tokens.input = Number(u.input_tokens) || 0;
              tokens.cacheRead = Number(u.cache_read_input_tokens) || 0;
              tokens.cacheWrite = Number(u.cache_creation_input_tokens) || 0;
            } else if (obj.type === 'content_block_start' && obj.content_block && obj.content_block.type === 'tool_use') {
              const b = obj.content_block;
              anthropicBlocks.set(Number(obj.index || 0), {
                id: b.id || ('toolu_' + obj.index),
                name: b.name || '',
                argsStr: '',
                initialInput: b.input && typeof b.input === 'object' && Object.keys(b.input).length ? b.input : null,
              });
            } else if (obj.type === 'content_block_delta' && obj.delta) {
              if (obj.delta.type === 'text_delta' && typeof obj.delta.text === 'string') emit(obj.delta.text, false);
              if (obj.delta.type === 'thinking_delta' && typeof obj.delta.thinking === 'string') emit(obj.delta.thinking, true);
              if (obj.delta.type === 'input_json_delta' && typeof obj.delta.partial_json === 'string') {
                trackBytes(obj.delta.partial_json);
                const slot = anthropicBlocks.get(Number(obj.index || 0));
                if (slot) slot.argsStr += obj.delta.partial_json;
              }
            } else if (obj.type === 'content_block_stop') {
              const slot = anthropicBlocks.get(Number(obj.index || 0));
              if (slot && slot.name) {
                flushAnthropicSlot(slot);
                anthropicBlocks.delete(Number(obj.index || 0));
              }
            } else if (obj.type === 'message_delta' && obj.usage) {
              tokens.output = Number(obj.usage.output_tokens) || tokens.output;
            }
          } else if (dialect === 'gemini') {
            const cand = obj.candidates && obj.candidates[0];
            const parts = cand && cand.content && cand.content.parts;
            if (Array.isArray(parts)) {
              for (const part of parts) {
                if (typeof part.text === 'string') emit(part.text, !!part.thought);
                if (part.functionCall && part.functionCall.name) {
                  emitToolCall({
                    id: 'gem_' + toolCalls.length,
                    name: part.functionCall.name,
                    args: part.functionCall.args || {},
                  });
                }
              }
            }
            if (obj.usageMetadata) {
              tokens.input = Number(obj.usageMetadata.promptTokenCount) || tokens.input;
              tokens.output = Number(obj.usageMetadata.candidatesTokenCount) || tokens.output;
              tokens.reasoning = Number(obj.usageMetadata.thoughtsTokenCount) || tokens.reasoning;
              tokens.cacheRead = Number(obj.usageMetadata.cachedContentTokenCount) || tokens.cacheRead;
              tokens.total = Number(obj.usageMetadata.totalTokenCount) || (tokens.input + tokens.output);
            }
          }
        }, { stallTimeoutMs });
        for (const slot of openAiCalls.values()) tryFlushOpenAiCall(slot, true);
        for (const slot of anthropicBlocks.values()) flushAnthropicSlot(slot);
        anthropicBlocks.clear();
      } else {
        const rawText = await res.text();
        if (rawText.length > MAX_RESPONSE_BYTES) {
          throw new Error('API response exceeded maximum size limit');
        }
        const obj = JSON.parse(rawText || '{}');
        if (obj && (obj.type === 'error' || obj.error)) {
          const errObj = (obj.error && typeof obj.error === 'object') ? obj.error : obj;
          const sseStatus = Number(errObj.status || errObj.code) || 500;
          const errMsg = String(errObj.message || JSON.stringify(errObj));
          const sseErr = new Error(errMsg);
          sseErr.sseStatus = sseStatus;
          sseErr.sseCode = classifyHttpFailure(sseStatus, errMsg + ' ' + String(errObj.type || ''));
          throw sseErr;
        }
        if (dialect === 'openai') {
          const msg = obj.choices && obj.choices[0] && obj.choices[0].message;
          if (msg) {
            if (typeof msg.content === 'string') emit(msg.content, false);
            if (typeof msg.reasoning_content === 'string') emit(msg.reasoning_content, true);
            if (Array.isArray(msg.tool_calls)) {
              for (const tc of msg.tool_calls) {
                if (!tc.function || !tc.function.name) continue;
                const rawArgs = tc.function.arguments;
                if (typeof rawArgs === 'string' && rawArgs.trim()) {
                  const parsed = safeJsonParseObject(rawArgs);
                  if (parsed === null) { malformedToolJson = true; continue; }
                  emitToolCall({ id: tc.id, name: tc.function.name, args: parsed });
                } else {
                  emitToolCall({ id: tc.id, name: tc.function.name, args: (rawArgs && typeof rawArgs === 'object') ? rawArgs : {} });
                }
              }
            }
          }
          if (obj.usage) {
            tokens.input = Number(obj.usage.prompt_tokens) || 0;
            tokens.output = Number(obj.usage.completion_tokens) || 0;
            tokens.total = Number(obj.usage.total_tokens) || (tokens.input + tokens.output);
            tokens.cacheRead = Number((obj.usage.prompt_tokens_details && obj.usage.prompt_tokens_details.cached_tokens)
              || obj.usage.prompt_cache_hit_tokens || 0);
          }
        } else if (dialect === 'anthropic') {
          for (const block of (Array.isArray(obj.content) ? obj.content : [])) {
            if (block.type === 'text' && typeof block.text === 'string') emit(block.text, false);
            if (block.type === 'thinking' && typeof block.thinking === 'string') emit(block.thinking, true);
            if (block.type === 'tool_use' && block.name) {
              emitToolCall({ id: block.id, name: block.name, args: block.input || {} });
            }
          }
          if (obj.usage) {
            tokens.input = Number(obj.usage.input_tokens) || 0;
            tokens.output = Number(obj.usage.output_tokens) || 0;
            tokens.cacheRead = Number(obj.usage.cache_read_input_tokens) || 0;
            tokens.cacheWrite = Number(obj.usage.cache_creation_input_tokens) || 0;
          }
        } else if (dialect === 'gemini') {
          const parts = obj.candidates && obj.candidates[0] && obj.candidates[0].content && obj.candidates[0].content.parts;
          for (const p of (Array.isArray(parts) ? parts : [])) {
            if (typeof p.text === 'string') emit(p.text, !!p.thought);
            if (p.functionCall && p.functionCall.name) {
              emitToolCall({ id: 'gem_' + toolCalls.length, name: p.functionCall.name, args: p.functionCall.args || {} });
            }
          }
          if (obj.usageMetadata) {
            tokens.input = Number(obj.usageMetadata.promptTokenCount) || 0;
            tokens.output = Number(obj.usageMetadata.candidatesTokenCount) || 0;
            tokens.reasoning = Number(obj.usageMetadata.thoughtsTokenCount) || 0;
            tokens.cacheRead = Number(obj.usageMetadata.cachedContentTokenCount) || 0;
            tokens.total = Number(obj.usageMetadata.totalTokenCount) || (tokens.input + tokens.output);
          }
        }
      }

      if (malformedToolJson) {
        return {
          ok: false,
          status: 0,
          retryAfterMs: 0,
          hadSideEffects: readyCallIds.size > 0,
          error: {
            code: 'provider_truncated',
            message: 'API returned truncated or malformed tool call JSON',
          },
          durationMs: Date.now() - started,
        };
      }

      if (!tokens.total) tokens.total = tokens.input + tokens.output + tokens.reasoning;
      const denom = dialect === 'anthropic'
        ? (tokens.input + tokens.cacheRead + tokens.cacheWrite)
        : Math.max(tokens.input, tokens.cacheRead);
      tokens.cacheHitRatio = denom > 0 && tokens.cacheRead > 0 ? Number((tokens.cacheRead / denom).toFixed(3)) : 0;
      const durationMs = Math.max(1, Date.now() - started);
      const tokPerSec = tokens.output ? Number(((tokens.output * 1000) / durationMs).toFixed(1)) : 0;
      return {
        ok: true,
        text: text.trim(),
        reasoning: reasoning.trim(),
        toolCalls,
        tokens,
        ttftMs: ttftMs == null ? durationMs : ttftMs,
        durationMs,
        tokPerSec,
      };
    } catch (e) {
      if (e && e.sseCode) {
        return {
          ok: false,
          status: e.sseStatus || 500,
          retryAfterMs: 0,
          hadSideEffects: readyCallIds.size > 0,
          error: {
            code: e.sseCode,
            message: redactSecret(String(e.message || 'SSE error'), apiKey),
          },
          durationMs: Date.now() - started,
        };
      }
      if (callerSignal && callerSignal.aborted) {
        return {
          ok: false,
          status: 0,
          retryAfterMs: 0,
          hadSideEffects: readyCallIds.size > 0,
          error: { code: 'provider_aborted', message: 'API request aborted' },
          durationMs: Date.now() - started,
        };
      }
      const msg = String(e && e.message || e);
      const causeCode = String((e && e.cause && e.cause.code) || (e && e.code) || '');
      const timedOut = timedOutFlag || (e && e.code === 'provider_timeout') || /timeout/i.test(msg);
      const isNetworkErr = !timedOut && /ECONNRESET|ETIMEDOUT|ECONNREFUSED|UND_ERR_SOCKET|fetch failed|socket hang up/i.test(msg + ' ' + causeCode);
      return {
        ok: false,
        status: timedOut ? 408 : 0,
        retryAfterMs: 0,
        hadSideEffects: readyCallIds.size > 0,
        error: {
          code: timedOut ? 'provider_timeout' : (isNetworkErr ? 'provider_network' : 'provider_error'),
          message: redactSecret(
            timedOut ? ('API request timed out after ' + Math.round(timeoutMs / 1000) + 's') : msg,
            apiKey
          ),
        },
        durationMs: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
      if (callerSignal) {
        try { callerSignal.removeEventListener('abort', onCallerAbort); } catch {}
      }
    }
  }

  async function send(promptText, meta = {}) {
    const key = dialect + ':' + baseUrl + ':' + model;
    const callerSignal = meta.signal || options.signal || null;
    if (!breaker.tryAcquire(key)) {
      return {
        sessionID,
        text: '',
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        cost: 0,
        durationMs: 0,
        model,
        dialect,
        error: { code: breaker.lastError(key), message: 'Circuit breaker open for ' + key },
      };
    }

    const appended = [];
    if (Array.isArray(meta.toolResults) && meta.toolResults.length) {
      appended.push({ role: 'tool', toolResults: meta.toolResults.slice() });
    }
    if (promptText != null && String(promptText).length > 0) {
      appended.push({ role: 'user', content: String(promptText) });
    }
    if (!appended.length) appended.push({ role: 'user', content: '' });
    const reqMessages = [...messages, ...appended];
    let lastRes = null;
    try {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        lastRes = await sendOnce(reqMessages, meta);
        if (lastRes.ok) break;
        const code = lastRes.error && lastRes.error.code;
        const retryable = !lastRes.hadSideEffects && isRetryable(lastRes.status, code);
        if (!retryable || attempt === maxRetries) break;
        const waitMs = backoffDelayMs(attempt, lastRes.retryAfterMs);
        const aborted = await new Promise((resolve) => {
          if (callerSignal && callerSignal.aborted) { resolve(true); return; }
          let t = null;
          const onAb = () => { if (t) clearTimeout(t); resolve(true); };
          t = setTimeout(() => {
            if (callerSignal) { try { callerSignal.removeEventListener('abort', onAb); } catch {} }
            resolve(false);
          }, waitMs);
          if (typeof t.unref === 'function') t.unref();
          if (callerSignal) callerSignal.addEventListener('abort', onAb, { once: true });
        });
        if (aborted) {
          lastRes = {
            ok: false,
            status: 0,
            error: { code: 'provider_aborted', message: 'API request aborted during backoff' },
            durationMs: lastRes.durationMs || 0,
          };
          break;
        }
      }

      if (!lastRes || !lastRes.ok) {
        const code = (lastRes && lastRes.error && lastRes.error.code) || 'provider_error';
        const status = (lastRes && lastRes.status) || 0;
        if (code !== 'provider_aborted' && (isRetryable(status, code) || code === 'provider_auth' || code === 'provider_model')) {
          breaker.recordFailure(key, code);
        } else {
          breaker.releaseProbe(key);
        }
        return {
          sessionID,
          text: '',
          tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          cost: 0,
          durationMs: lastRes ? lastRes.durationMs : 0,
          model,
          dialect,
          turn: meta.turn == null ? null : meta.turn,
          error: lastRes ? lastRes.error : { code: 'provider_error', message: 'API request failed' },
        };
      }

      if (!lastRes.text && !(lastRes.toolCalls && lastRes.toolCalls.length)) {
        breaker.releaseProbe(key);
        return {
          sessionID,
          text: '',
          tokens: lastRes.tokens,
          cost: 0,
          durationMs: lastRes.durationMs,
          ttftMs: lastRes.ttftMs,
          tokPerSec: lastRes.tokPerSec,
          toolCalls: [],
          model,
          dialect,
          turn: meta.turn == null ? null : meta.turn,
          error: { code: 'provider_empty', message: 'API returned empty text.' },
        };
      }

      breaker.recordSuccess(key, lastRes.durationMs);
      const structuredCalls = (lastRes.toolCalls || []).map((t) => ({
        id: t.id,
        name: t.name || toApiToolName(t.tool || 'tool'),
        tool: t.tool,
        args: t.args || {},
      }));
      const assistantEntry = structuredCalls.length
        ? { role: 'assistant', content: lastRes.text || '', toolCalls: structuredCalls }
        : { role: 'assistant', content: lastRes.text || '' };
      messages = [...reqMessages, assistantEntry];
      trimHistory();

      return {
        sessionID,
        text: lastRes.text,
        reasoning: lastRes.reasoning || '',
        tokens: lastRes.tokens,
        cost: 0,
        durationMs: lastRes.durationMs,
        ttftMs: lastRes.ttftMs,
        tokPerSec: lastRes.tokPerSec,
        toolCalls: lastRes.toolCalls || [],
        model,
        dialect,
        turn: meta.turn == null ? null : meta.turn,
        raw: JSON.stringify({ model, dialect, tokens: lastRes.tokens, ttftMs: lastRes.ttftMs, tokPerSec: lastRes.tokPerSec, toolCalls: lastRes.toolCalls }),
      };
    } catch (err) {
      breaker.releaseProbe(key);
      throw err;
    }
  }

  function sendToolResults(toolResults, meta = {}) {
    return send(meta.promptText || '', { ...meta, toolResults });
  }

  return {
    dialect,
    model,
    modelName,
    baseUrl,
    get sessionID() { return sessionID; },
    get historyLength() { return messages.length; },
    getMessages() { return messages.slice(); },
    setMessages(list) { messages = Array.isArray(list) ? list.slice() : []; trimHistory(); },
    setSession,
    reset,
    send,
    sendToolResults,
    breaker,
  };
}

module.exports = {
  create,
  CircuitBreaker,
  sharedBreaker,
  HARNESS_TOOL_SCHEMAS,
  toApiToolName,
  fromApiToolName,
  buildOpenAiRequest,
  buildAnthropicRequest,
  buildGeminiRequest,
  hasNativeToolPayload,
  chooseTurnProfile,
  detectDialect,
  stripProviderPrefix,
  resolveBaseUrl,
  resolveApiKey,
  resolveRoleModel,
  classifyHttpFailure,
  parseRetryAfterMs,
};
