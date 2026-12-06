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

function fromApiToolName(apiName) {
  const s = String(apiName || '');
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
      e = { failures: 0, openedAt: 0, emaMs: 0, calls: 0, lastError: '' };
      this.models.set(key, e);
    }
    return e;
  }

  isOpen(key, now = Date.now()) {
    const e = this.models.get(key);
    if (!e || e.failures < this.threshold) return false;
    if (now - e.openedAt >= this.cooldownMs) return false; // half-open probe allowed
    return true;
  }

  recordSuccess(key, durationMs = 0) {
    const e = this._entry(key);
    e.failures = 0;
    e.openedAt = 0;
    e.lastError = '';
    e.calls++;
    e.emaMs = e.emaMs ? Math.round(e.emaMs * 0.7 + durationMs * 0.3) : Math.round(durationMs);
  }

  recordFailure(key, code = 'error', now = Date.now()) {
    const e = this._entry(key);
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
  const base = String(baseUrl || '').toLowerCase();
  if (base.includes('anthropic.com')) return 'anthropic';
  if (base.includes('generativelanguage.googleapis.com')) return 'gemini';
  if (m.startsWith('anthropic/') || /^claude[-_]/.test(m)) return 'anthropic';
  if (m.startsWith('google/') || m.startsWith('gemini/') || /^gemini[-_]/.test(m)) return 'gemini';
  return 'openai';
}

function stripProviderPrefix(model) {
  const s = String(model || '').trim();
  const slash = s.indexOf('/');
  if (slash <= 0) return s;
  const prefix = s.slice(0, slash).toLowerCase();
  if (['openai', 'anthropic', 'google', 'gemini', 'deepseek', 'groq', 'ollama'].includes(prefix)) {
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
  return ['provider_rate_limit', 'provider_overloaded', 'provider_timeout'].includes(code);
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

async function readSseStream(body, onEvent) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const reader = body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, sep).replace(/\r$/, '');
        buffer = buffer.slice(sep + 1);
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data) onEvent(data);
        }
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith('data:')) {
      const data = tail.slice(5).trim();
      if (data) onEvent(data);
    }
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

function buildOpenAiRequest(baseUrl, apiKey, modelName, systemPrompt, messages, opts) {
  const apiMessages = [];
  if (systemPrompt) apiMessages.push({ role: 'system', content: systemPrompt });
  if (Array.isArray(opts.staticPrefixMessages)) {
    for (const m of opts.staticPrefixMessages) apiMessages.push({ role: m.role, content: m.content });
  }
  for (const m of messages) apiMessages.push({ role: m.role, content: m.content });
  const tools = Array.isArray(opts.tools) && opts.tools.length
    ? opts.tools.map((t) => ({
      type: 'function',
      function: { name: toApiToolName(t.name), description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } },
    }))
    : null;
  const body = {
    model: modelName,
    messages: apiMessages,
    stream: opts.stream !== false,
    ...(opts.stream !== false ? { stream_options: { include_usage: true } } : {}),
    ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
    ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
    ...(opts.promptCacheKey ? { prompt_cache_key: String(opts.promptCacheKey) } : {}),
    ...(opts.reasoningEffort ? { reasoning_effort: String(opts.reasoningEffort) } : {}),
    ...(tools ? { tools, parallel_tool_calls: opts.parallelToolCalls !== false } : {}),
  };
  const headers = {
    'content-type': 'application/json',
    ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}),
    ...(opts.headers || {}),
  };
  return { url: baseUrl + '/chat/completions', headers, body };
}

function buildAnthropicRequest(baseUrl, apiKey, modelName, systemPrompt, messages, opts) {
  const enableCache = opts.promptCache !== false;
  const system = enableCache
    ? [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }]
    : systemPrompt;
  const allMsgs = [
    ...(Array.isArray(opts.staticPrefixMessages) ? opts.staticPrefixMessages.map((m, idx, arr) => ({ ...m, _staticLast: idx === arr.length - 1 })) : []),
    ...messages.map((m) => ({ ...m, _staticLast: false })),
  ];
  // 3-breakpoint KV prompt caching: system + static prefix/tools + latest user turn
  const apiMessages = allMsgs.map((m, idx) => {
    const isLastUser = m.role === 'user' && idx === allMsgs.length - 1 && allMsgs.length >= 3;
    const isCacheAnchor = enableCache && (m._staticLast || isLastUser);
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
  const thinkingBudget = Number(opts.thinkingBudget) || 0;
  const body = {
    model: modelName,
    max_tokens: opts.maxTokens || (thinkingBudget > 0 ? thinkingBudget + 4096 : 8192),
    system,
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

function buildGeminiRequest(baseUrl, apiKey, modelName, systemPrompt, messages, opts) {
  const merged = [...(Array.isArray(opts.staticPrefixMessages) ? opts.staticPrefixMessages : []), ...messages];
  const contents = merged.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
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
    ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
    ...(tools ? { tools } : {}),
    generationConfig: {
      ...(opts.temperature != null ? { temperature: opts.temperature } : {}),
      ...(opts.maxTokens ? { maxOutputTokens: opts.maxTokens } : {}),
      ...(thinkingBudget != null && thinkingBudget > 0 ? { thinkingConfig: { thinkingBudget } } : {}),
    },
  };
  const action = opts.stream !== false ? 'streamGenerateContent?alt=sse' : 'generateContent';
  const keyParam = apiKey ? (action.includes('?') ? '&key=' : '?key=') + encodeURIComponent(apiKey) : '';
  const headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
  return { url: baseUrl + '/models/' + encodeURIComponent(modelName) + ':' + action + keyParam, headers, body };
}

/* --------------------------------------------------------------- create API */

function create(options = {}) {
  const model = String(options.model || process.env.HARNESS_MODEL || '').trim();
  if (!model) throw new Error('API provider needs a model (--model or HARNESS_MODEL).');
  const dialect = detectDialect(model, options.dialect, options.baseUrl);
  const modelName = options.keepModelPrefix ? model : stripProviderPrefix(model);
  const baseUrl = resolveBaseUrl(model, dialect, options.baseUrl);
  const apiKey = resolveApiKey(model, dialect, options.apiKey);
  const timeoutMs = Math.max(5000, Number(options.timeoutMs) || 180000);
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
    // Keep the bootstrap turn (index 0-1) + most recent turns so goal & protocol stay pinned
    const head = messages.slice(0, 2);
    const tail = messages.slice(-(maxHistoryMessages - 2));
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
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs);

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
          error: {
            code,
            message: ('HTTP ' + res.status + ': ' + errBody.slice(0, 800)).trim(),
          },
          durationMs: Date.now() - started,
        };
      }

      const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
      let text = '';
      let reasoning = '';
      const toolCalls = [];
      const openAiCalls = new Map();     // idx -> { id, name, argsStr, readyEmitted }
      const anthropicBlocks = new Map(); // index -> { id, name, argsStr }
      const readyCallIds = new Set();
      const onDelta = typeof meta.onDelta === 'function' ? meta.onDelta : options.onDelta;
      const onToolCallReady = typeof meta.onToolCallReady === 'function' ? meta.onToolCallReady : options.onToolCallReady;

      const emitToolCall = (rawCall) => {
        const key = String(rawCall.id || (rawCall.name + ':' + toolCalls.length));
        if (readyCallIds.has(key)) return;
        readyCallIds.add(key);
        const normalized = {
          id: rawCall.id || ('call_' + toolCalls.length),
          name: rawCall.name,
          tool: fromApiToolName(rawCall.name),
          args: rawCall.args || {},
        };
        toolCalls.push(normalized);
        if (onToolCallReady) {
          try { onToolCallReady(normalized, meta.turn); } catch {}
        }
      };

      const tryFlushOpenAiCall = (slot, force = false) => {
        if (!slot || slot.readyEmitted || !slot.name) return;
        const parsed = safeJsonParseObject(slot.argsStr || '{}');
        if (parsed !== null || force) {
          slot.readyEmitted = true;
          emitToolCall({ id: slot.id, name: slot.name, args: parsed || {} });
        }
      };

      const emit = (chunk, isReasoning = false) => {
        if (!chunk) return;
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
                    if (prevIdx < idx) tryFlushOpenAiCall(prevSlot, false);
                  }
                  let slot = openAiCalls.get(idx);
                  if (!slot) {
                    slot = { id: tc.id || ('call_' + idx), name: '', argsStr: '', readyEmitted: false };
                    openAiCalls.set(idx, slot);
                  }
                  if (tc.id) slot.id = tc.id;
                  if (tc.function) {
                    if (tc.function.name) slot.name += tc.function.name;
                    if (typeof tc.function.arguments === 'string') slot.argsStr += tc.function.arguments;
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
                const slot = anthropicBlocks.get(Number(obj.index || 0));
                if (slot) slot.argsStr += obj.delta.partial_json;
              }
            } else if (obj.type === 'content_block_stop') {
              const slot = anthropicBlocks.get(Number(obj.index || 0));
              if (slot && slot.name) {
                const parsed = slot.argsStr.trim() ? (safeJsonParseObject(slot.argsStr) || {}) : (slot.initialInput || {});
                emitToolCall({ id: slot.id, name: slot.name, args: parsed });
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
        });
        for (const slot of openAiCalls.values()) tryFlushOpenAiCall(slot, true);
      } else {
        const obj = await res.json();
        if (dialect === 'openai') {
          const msg = obj.choices && obj.choices[0] && obj.choices[0].message;
          if (msg) {
            if (typeof msg.content === 'string') emit(msg.content, false);
            if (typeof msg.reasoning_content === 'string') emit(msg.reasoning_content, true);
            if (Array.isArray(msg.tool_calls)) {
              for (const tc of msg.tool_calls) {
                if (!tc.function || !tc.function.name) continue;
                emitToolCall({
                  id: tc.id,
                  name: tc.function.name,
                  args: safeJsonParseObject(tc.function.arguments || '{}') || {},
                });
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
            tokens.cacheRead = Number(obj.usageMetadata.cachedContentTokenCount) || 0;
            tokens.total = Number(obj.usageMetadata.totalTokenCount) || (tokens.input + tokens.output);
          }
        }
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
      const timedOut = ac.signal.aborted || /abort|timeout/i.test(String(e && e.message));
      return {
        ok: false,
        status: timedOut ? 408 : 0,
        retryAfterMs: 0,
        error: {
          code: timedOut ? 'provider_timeout' : 'provider_error',
          message: timedOut ? ('API request timed out after ' + Math.round(timeoutMs / 1000) + 's') : String(e && e.message || e),
        },
        durationMs: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function send(promptText, meta = {}) {
    const key = dialect + ':' + model;
    if (breaker.isOpen(key)) {
      return {
        sessionID,
        text: '',
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        cost: 0,
        durationMs: 0,
        model,
        dialect,
        error: { code: 'provider_rate_limit', message: 'Circuit breaker open for ' + key },
      };
    }

    const reqMessages = [...messages, { role: 'user', content: String(promptText || '') }];
    let lastRes = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      lastRes = await sendOnce(reqMessages, meta);
      if (lastRes.ok) break;
      const retryable = isRetryable(lastRes.status, lastRes.error && lastRes.error.code);
      if (!retryable || attempt === maxRetries) break;
      const waitMs = backoffDelayMs(attempt, lastRes.retryAfterMs);
      await new Promise((r) => setTimeout(r, waitMs));
    }

    if (!lastRes || !lastRes.ok) {
      const code = (lastRes && lastRes.error && lastRes.error.code) || 'provider_error';
      breaker.recordFailure(key, code);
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
    const assistantMsg = lastRes.text || JSON.stringify({
      toolCalls: (lastRes.toolCalls || []).map((t) => ({ id: t.id, tool: t.tool, args: t.args })),
    });
    messages = [...reqMessages, { role: 'assistant', content: assistantMsg }];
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
  chooseTurnProfile,
  detectDialect,
  stripProviderPrefix,
  resolveBaseUrl,
  resolveApiKey,
  resolveRoleModel,
  classifyHttpFailure,
  parseRetryAfterMs,
};
