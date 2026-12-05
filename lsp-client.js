'use strict';

/*
 * Zero-Dependency Persistent LSP Client Pool (`lsp-client.js`)
 *
 * Implements JSON-RPC 2.0 over stdio (`Content-Length: N\r\n\r\n`) to keep local
 * language servers (`typescript-language-server`, `pyright`/`basedpyright`,
 * `gopls`, `rust-analyzer`, `clangd`, or custom `HARNESS_LSP_SERVERS`) warm:
 *   - 0-turn post-edit compiler/type diagnostics via `didOpen` / `didChange`
 *   - Semantic `definition`, `references`, `hover`, `documentSymbol` queries
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { pathToFileURL, fileURLToPath } = require('url');

const DEFAULT_SERVERS = {
  ts: [['typescript-language-server', '--stdio']],
  js: [['typescript-language-server', '--stdio']],
  python: [['basedpyright-langserver', '--stdio'], ['pyright-langserver', '--stdio'], ['pylsp']],
  go: [['gopls']],
  rust: [['rust-analyzer']],
  cpp: [['clangd']],
};

const EXT_TO_LANG = {
  '.ts': 'ts', '.tsx': 'ts',
  '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.cjs': 'js',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'cpp', '.h': 'cpp', '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp',
};

const LANGUAGE_ID = {
  '.ts': 'typescript', '.tsx': 'typescriptreact',
  '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript', '.cjs': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp',
};

function detectLspLang(relOrAbs) {
  return EXT_TO_LANG[path.extname(String(relOrAbs || '')).toLowerCase()] || '';
}

function getLanguageId(relOrAbs) {
  return LANGUAGE_ID[path.extname(String(relOrAbs || '')).toLowerCase()] || 'plaintext';
}

function toUri(absPath) {
  return pathToFileURL(path.resolve(absPath)).href;
}

function fromUri(uri) {
  try {
    if (String(uri || '').startsWith('file://')) return fileURLToPath(uri);
  } catch {}
  return String(uri || '');
}

const BIN_CHECK_CACHE = new Map();
function commandExists(cmd) {
  if (!cmd) return false;
  if (path.isAbsolute(cmd)) return fs.existsSync(cmd);
  if (BIN_CHECK_CACHE.has(cmd)) return BIN_CHECK_CACHE.get(cmd);
  let ok = false;
  try {
    const r = spawnSync('which', [cmd], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
    ok = r.status === 0 && Boolean(String(r.stdout || '').trim());
  } catch {
    ok = false;
  }
  BIN_CHECK_CACHE.set(cmd, ok);
  return ok;
}

function resolveServerCommand(lang, explicitCmd) {
  if (Array.isArray(explicitCmd) && explicitCmd.length) return explicitCmd;
  if (process.env.HARNESS_LSP_SERVERS) {
    try {
      const cfg = JSON.parse(process.env.HARNESS_LSP_SERVERS);
      if (cfg && Array.isArray(cfg[lang]) && cfg[lang].length) return cfg[lang];
      if (cfg && (lang === 'js' || lang === 'ts') && Array.isArray(cfg.jsts) && cfg.jsts.length) return cfg.jsts;
    } catch {}
  }
  const cands = DEFAULT_SERVERS[lang] || [];
  for (const cand of cands) {
    if (commandExists(cand[0])) return cand;
  }
  return null;
}

const SEVERITY_LABEL = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' };

class LspClient {
  constructor(workspace, lang, serverCmd, opts = {}) {
    this.workspace = path.resolve(workspace);
    this.lang = lang;
    this.serverCmd = serverCmd;
    this.requestTimeoutMs = Math.max(500, Number(opts.requestTimeoutMs) || 8000);
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.docVersions = new Map(); // uri -> version
    this.diagnostics = new Map(); // uri -> Array<diag>
    this.diagWaiters = new Map(); // uri -> Array<{ resolve, timer }>
    this.rawBuf = Buffer.alloc(0);
    this.initialized = false;
    this.starting = null;
    this.closed = false;
  }

  _sendMessage(msg) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return false;
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    const header = Buffer.from('Content-Length: ' + body.length + '\r\n\r\n', 'ascii');
    try {
      this.child.stdin.write(Buffer.concat([header, body]));
      return true;
    } catch {
      return false;
    }
  }

  _onData(chunk) {
    this.rawBuf = this.rawBuf.length ? Buffer.concat([this.rawBuf, chunk]) : chunk;
    while (true) {
      const sep = this.rawBuf.indexOf('\r\n\r\n');
      if (sep < 0) break;
      const header = this.rawBuf.subarray(0, sep).toString('ascii');
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        this.rawBuf = this.rawBuf.subarray(sep + 4);
        continue;
      }
      const len = Number(m[1]);
      const msgStart = sep + 4;
      if (this.rawBuf.length < msgStart + len) break;
      const bodyStr = this.rawBuf.subarray(msgStart, msgStart + len).toString('utf8');
      this.rawBuf = this.rawBuf.subarray(msgStart + len);
      let obj;
      try { obj = JSON.parse(bodyStr); } catch { continue; }
      this._handleMessage(obj);
    }
  }

  _handleMessage(obj) {
    if (obj.id != null && (obj.result !== undefined || obj.error !== undefined)) {
      const entry = this.pending.get(obj.id);
      if (!entry) return;
      this.pending.delete(obj.id);
      clearTimeout(entry.timer);
      if (obj.error) entry.reject(new Error(obj.error.message || JSON.stringify(obj.error)));
      else entry.resolve(obj.result);
      return;
    }
    if (obj.method === 'textDocument/publishDiagnostics' && obj.params && obj.params.uri) {
      const uri = obj.params.uri;
      const abs = fromUri(uri);
      const rel = path.relative(this.workspace, abs).split(path.sep).join('/');
      const diags = (Array.isArray(obj.params.diagnostics) ? obj.params.diagnostics : []).map((d) => ({
        file: rel,
        line: d.range && d.range.start ? d.range.start.line + 1 : 1,
        column: d.range && d.range.start ? d.range.start.character + 1 : 1,
        severity: SEVERITY_LABEL[d.severity] || 'warning',
        code: d.code != null ? String(d.code) : '',
        message: String(d.message || ''),
      }));
      this.diagnostics.set(uri, diags);
      const waiters = this.diagWaiters.get(uri);
      if (waiters && waiters.length) {
        this.diagWaiters.delete(uri);
        for (const w of waiters) {
          clearTimeout(w.timer);
          w.resolve(diags);
        }
      }
      return;
    }
    // Reply cleanly to server-initiated configuration/apply requests
    if (obj.id != null && obj.method) {
      this._sendMessage({ jsonrpc: '2.0', id: obj.id, result: null });
    }
  }

  request(method, params, timeoutMs) {
    if (this.closed) return Promise.reject(new Error('LSP client closed'));
    const id = this.nextId++;
    const ms = Math.max(200, Number(timeoutMs) || this.requestTimeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('LSP timeout: ' + method));
      }, ms);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      const ok = this._sendMessage({ jsonrpc: '2.0', id, method, params });
      if (!ok) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error('LSP write failed'));
      }
    });
  }

  notify(method, params) {
    return this._sendMessage({ jsonrpc: '2.0', method, params });
  }

  async start() {
    if (this.initialized) return true;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      this.closed = false;
      const [cmd, ...args] = this.serverCmd;
      this.child = spawn(cmd, args, {
        cwd: this.workspace,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child.stdout.on('data', (b) => this._onData(b));
      this.child.stderr.on('data', () => {});
      this.child.on('exit', () => {
        this.initialized = false;
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('LSP server exited'));
        }
        this.pending.clear();
      });

      const rootUri = toUri(this.workspace);
      await this.request('initialize', {
        processId: process.pid,
        rootUri,
        rootPath: this.workspace,
        capabilities: {
          textDocument: {
            synchronization: { didSave: true, dynamicRegistration: false },
            publishDiagnostics: { relatedInformation: false },
            definition: { linkSupport: false },
            references: {},
            hover: { contentFormat: ['plaintext', 'markdown'] },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          },
          workspace: { workspaceFolders: true },
        },
        workspaceFolders: [{ uri: rootUri, name: path.basename(this.workspace) }],
      });
      this.notify('initialized', {});
      this.initialized = true;
      return true;
    })();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  waitDiagnostics(uri, waitMs = 350) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const list = this.diagWaiters.get(uri) || [];
        const idx = list.findIndex((w) => w.timer === timer);
        if (idx >= 0) list.splice(idx, 1);
        resolve(this.diagnostics.get(uri) || []);
      }, Math.max(50, Number(waitMs) || 350));
      if (typeof timer.unref === 'function') timer.unref();
      let list = this.diagWaiters.get(uri);
      if (!list) { list = []; this.diagWaiters.set(uri, list); }
      list.push({ resolve, timer });
    });
  }

  async syncFile(absPath, text, opts = {}) {
    await this.start();
    const abs = path.resolve(absPath);
    const uri = toUri(abs);
    const content = text != null ? String(text) : fs.readFileSync(abs, 'utf8');
    const waitMs = opts.diagWaitMs == null ? 350 : Number(opts.diagWaitMs);
    const waitP = waitMs > 0 ? this.waitDiagnostics(uri, waitMs) : Promise.resolve(this.diagnostics.get(uri) || []);

    const prevVer = this.docVersions.get(uri);
    if (prevVer == null) {
      this.docVersions.set(uri, 1);
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: getLanguageId(abs), version: 1, text: content },
      });
    } else {
      const nextVer = prevVer + 1;
      this.docVersions.set(uri, nextVer);
      this.notify('textDocument/didChange', {
        textDocument: { uri, version: nextVer },
        contentChanges: [{ text: content }],
      });
    }
    return await waitP;
  }

  async ensureOpen(absPath) {
    const abs = path.resolve(absPath);
    const uri = toUri(abs);
    if (!this.docVersions.has(uri)) {
      const text = fs.readFileSync(abs, 'utf8');
      await this.syncFile(abs, text, { diagWaitMs: 0 });
    }
    return uri;
  }

  async definition(absPath, line = 1, character = 0) {
    await this.start();
    const uri = await this.ensureOpen(absPath);
    return await this.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: Math.max(0, Number(line) - 1), character: Math.max(0, Number(character)) },
    });
  }

  async references(absPath, line = 1, character = 0, includeDeclaration = true) {
    await this.start();
    const uri = await this.ensureOpen(absPath);
    return await this.request('textDocument/references', {
      textDocument: { uri },
      position: { line: Math.max(0, Number(line) - 1), character: Math.max(0, Number(character)) },
      context: { includeDeclaration },
    });
  }

  async hover(absPath, line = 1, character = 0) {
    await this.start();
    const uri = await this.ensureOpen(absPath);
    return await this.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: Math.max(0, Number(line) - 1), character: Math.max(0, Number(character)) },
    });
  }

  async documentSymbol(absPath) {
    await this.start();
    const uri = await this.ensureOpen(absPath);
    return await this.request('textDocument/documentSymbol', { textDocument: { uri } });
  }

  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    for (const [, waiters] of this.diagWaiters) {
      for (const w of waiters) { clearTimeout(w.timer); w.resolve([]); }
    }
    this.diagWaiters.clear();
    if (this.child) {
      try {
        if (this.initialized) {
          await Promise.race([
            this.request('shutdown', null, 600).catch(() => {}),
            new Promise((r) => setTimeout(r, 600)),
          ]);
          this.notify('exit', null);
        }
      } catch {}
      try { this.child.kill('SIGKILL'); } catch {}
      this.child = null;
    }
    this.initialized = false;
  }
}

class LspPool {
  constructor() {
    this.clients = new Map(); // `${canon}|${lang}|${cmdKey}` -> LspClient
  }

  getClient(workspace, langOrPath, opts = {}) {
    const lang = EXT_TO_LANG[path.extname(String(langOrPath || '')).toLowerCase()] || String(langOrPath || '');
    if (!lang) return null;
    const cmd = resolveServerCommand(lang, opts.serverCmd);
    if (!cmd) return null;
    let canon;
    try { canon = fs.realpathSync(workspace); } catch { canon = path.resolve(workspace); }
    const key = canon + '|' + lang + '|' + cmd.join('\0');
    let client = this.clients.get(key);
    if (!client || client.closed) {
      client = new LspClient(canon, lang, cmd, opts);
      this.clients.set(key, client);
    }
    return client;
  }

  status() {
    const out = [];
    for (const [key, c] of this.clients) {
      out.push({ key: key.split('|')[1], workspace: c.workspace, initialized: c.initialized, closed: c.closed, docs: c.docVersions.size });
    }
    return out;
  }

  async shutdownAll() {
    const all = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(all.map((c) => c.shutdown().catch(() => {})));
  }
}

const sharedPool = new LspPool();
process.on('exit', () => {
  for (const c of sharedPool.clients.values()) {
    if (c.child) try { c.child.kill('SIGKILL'); } catch {}
  }
});

function formatLocations(workspace, raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.filter(Boolean).map((loc) => {
    const uri = loc.uri || loc.targetUri || '';
    const range = loc.range || loc.targetSelectionRange || loc.targetRange || {};
    const abs = fromUri(uri);
    const rel = abs ? path.relative(path.resolve(workspace), abs).split(path.sep).join('/') : uri;
    return {
      path: rel,
      line: range.start ? range.start.line + 1 : 1,
      column: range.start ? range.start.character + 1 : 1,
    };
  });
}

async function queryLsp(workspace, args = {}, opts = {}) {
  const action = String(args.action || 'diagnostics').toLowerCase();
  if (action === 'status') {
    return { ok: true, data: { active: sharedPool.status() } };
  }
  const rel = String(args.path || '').replace(/^\.\//, '');
  if (!rel) return { ok: false, code: 'invalid_args', error: 'path is required for lsp.query' };
  const canon = path.resolve(workspace);
  const abs = path.resolve(canon, rel);
  const checkRel = path.relative(canon, abs);
  if (checkRel.startsWith('..') || path.isAbsolute(checkRel)) {
    return { ok: false, code: 'out_of_scope', error: 'path outside workspace: ' + rel };
  }
  const client = sharedPool.getClient(canon, rel, opts);
  if (!client) {
    return {
      ok: false,
      code: 'lsp_unavailable',
      error: 'no language server installed for ' + (detectLspLang(rel) || rel),
    };
  }
  try {
    if (action === 'diagnostics') {
      const text = args.text != null ? String(args.text) : fs.readFileSync(abs, 'utf8');
      const diags = await client.syncFile(abs, text, { diagWaitMs: args.waitMs || 350 });
      return { ok: true, data: { path: rel, diagnostics: diags } };
    }
    if (action === 'definition') {
      const raw = await client.definition(abs, args.line || 1, args.character != null ? args.character : ((args.column || 1) - 1));
      return { ok: true, data: { path: rel, locations: formatLocations(canon, raw) } };
    }
    if (action === 'references') {
      const raw = await client.references(abs, args.line || 1, args.character != null ? args.character : ((args.column || 1) - 1));
      return { ok: true, data: { path: rel, locations: formatLocations(canon, raw) } };
    }
    if (action === 'hover') {
      const raw = await client.hover(abs, args.line || 1, args.character != null ? args.character : ((args.column || 1) - 1));
      return { ok: true, data: { path: rel, hover: raw || null } };
    }
    if (action === 'symbols') {
      const raw = await client.documentSymbol(abs);
      return { ok: true, data: { path: rel, symbols: Array.isArray(raw) ? raw : [] } };
    }
    return { ok: false, code: 'invalid_args', error: 'unknown lsp action: ' + action };
  } catch (e) {
    return { ok: false, code: 'lsp_error', error: String(e.message || e) };
  }
}

async function diagnosticsForFiles(workspace, relPaths = [], opts = {}) {
  const out = [];
  for (const rel of relPaths) {
    const res = await queryLsp(workspace, { action: 'diagnostics', path: rel, waitMs: opts.waitMs || 350 }, opts);
    if (res.ok && res.data && Array.isArray(res.data.diagnostics)) {
      out.push(...res.data.diagnostics);
    }
  }
  return out;
}

module.exports = {
  LspClient,
  LspPool,
  sharedPool,
  detectLspLang,
  resolveServerCommand,
  queryLsp,
  diagnosticsForFiles,
};
