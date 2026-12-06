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
const policy = require('./policy');
const ignore = require('./ignore');

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_CONTENT_LENGTH = 16 * 1024 * 1024;

const DEFAULT_SERVERS = {
  ts: [['typescript-language-server', '--stdio']],
  js: [['typescript-language-server', '--stdio']],
  python: [['basedpyright-langserver', '--stdio'], ['pyright-langserver', '--stdio'], ['pylsp']],
  go: [['gopls']],
  rust: [['rust-analyzer']],
  cpp: [['clangd']],
  java: [['jdtls']],
  kotlin: [['kotlin-language-server']],
};

const EXT_TO_LANG = {
  '.ts': 'ts', '.tsx': 'ts',
  '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.cjs': 'js',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'cpp', '.h': 'cpp', '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp',
  '.java': 'java',
  '.kt': 'kotlin', '.kts': 'kotlin',
};

const LANGUAGE_ID = {
  '.ts': 'typescript', '.tsx': 'typescriptreact',
  '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript', '.cjs': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.hpp': 'cpp',
  '.java': 'java',
  '.kt': 'kotlin', '.kts': 'kotlin',
};

function codePointColToUtf16(lineText, cpIndex) {
  const s = String(lineText || '');
  const target = Math.max(0, Number(cpIndex) || 0);
  if (target === 0 || !/[\uD800-\uDFFF]/.test(s)) return Math.min(target, s.length);
  let cp = 0;
  let u16 = 0;
  while (u16 < s.length && cp < target) {
    const code = s.charCodeAt(u16);
    u16 += (code >= 0xD800 && code <= 0xDBFF && u16 + 1 < s.length) ? 2 : 1;
    cp++;
  }
  return u16;
}

function utf16ColToCodePoint(lineText, utf16Index) {
  const s = String(lineText || '');
  const target = Math.max(0, Math.min(Number(utf16Index) || 0, s.length));
  if (target === 0 || !/[\uD800-\uDFFF]/.test(s)) return target;
  let cp = 0;
  let u16 = 0;
  while (u16 < target) {
    const code = s.charCodeAt(u16);
    u16 += (code >= 0xD800 && code <= 0xDBFF && u16 + 1 < s.length) ? 2 : 1;
    cp++;
  }
  return cp;
}

function killProcessTree(child) {
  if (!child) return;
  try {
    if (process.platform !== 'win32' && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); return; } catch {}
    }
    child.kill('SIGKILL');
  } catch {}
}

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
    this.docLines = new Map(); // uri -> Array<string>
    this.diagnostics = new Map(); // uri -> Array<diag>
    this.diagWaiters = new Map(); // uri -> Array<{ resolve, timer }>
    this._chunks = [];
    this._totalBytes = 0;
    this._expectedBodyLen = -1;
    this.initialized = false;
    this.starting = null;
    this.closed = false;
  }

  _toUtf16Char(uri, line0, cpChar) {
    const ch = Math.max(0, Number(cpChar) || 0);
    const lines = this.docLines.get(uri);
    if (!lines || line0 < 0 || line0 >= lines.length) return ch;
    return codePointColToUtf16(lines[line0], ch);
  }

  _fromUtf16Char(uri, line0, u16Char) {
    const ch = Math.max(0, Number(u16Char) || 0);
    const lines = this.docLines.get(uri);
    if (!lines || line0 < 0 || line0 >= lines.length) return ch;
    return utf16ColToCodePoint(lines[line0], ch);
  }

  _failAll(err) {
    this.initialized = false;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
    for (const [, waiters] of this.diagWaiters) {
      for (const w of waiters) { clearTimeout(w.timer); w.resolve([]); }
    }
    this.diagWaiters.clear();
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
    if (!chunk || !chunk.length) return;
    this._chunks.push(chunk);
    this._totalBytes += chunk.length;
    if (this._totalBytes > MAX_CONTENT_LENGTH + MAX_HEADER_BYTES) {
      this._chunks = [];
      this._totalBytes = 0;
      this._expectedBodyLen = -1;
      return;
    }
    while (true) {
      if (this._expectedBodyLen < 0) {
        if (this._totalBytes < 4) break;
        const buf = this._chunks.length === 1 ? this._chunks[0] : Buffer.concat(this._chunks, this._totalBytes);
        const sep = buf.indexOf('\r\n\r\n');
        if (sep < 0) {
          if (buf.length > MAX_HEADER_BYTES) {
            this._chunks = [];
            this._totalBytes = 0;
          } else {
            this._chunks = [buf];
          }
          break;
        }
        const header = buf.subarray(0, sep).toString('ascii');
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        const rest = buf.subarray(sep + 4);
        this._chunks = rest.length ? [rest] : [];
        this._totalBytes = rest.length;
        if (!m) continue;
        const len = Number(m[1]);
        if (!Number.isFinite(len) || len < 0 || len > MAX_CONTENT_LENGTH) {
          this._chunks = [];
          this._totalBytes = 0;
          this._expectedBodyLen = -1;
          break;
        }
        this._expectedBodyLen = len;
      }
      if (this._totalBytes < this._expectedBodyLen) break;
      const buf = this._chunks.length === 1 ? this._chunks[0] : Buffer.concat(this._chunks, this._totalBytes);
      const len = this._expectedBodyLen;
      this._expectedBodyLen = -1;
      const bodyStr = buf.subarray(0, len).toString('utf8');
      const rem = buf.subarray(len);
      this._chunks = rem.length ? [rem] : [];
      this._totalBytes = rem.length;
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
      const diags = (Array.isArray(obj.params.diagnostics) ? obj.params.diagnostics : []).map((d) => {
        const line0 = d.range && d.range.start ? Math.max(0, Number(d.range.start.line) || 0) : 0;
        const u16Col = d.range && d.range.start ? Math.max(0, Number(d.range.start.character) || 0) : 0;
        return {
          file: rel,
          line: line0 + 1,
          column: this._fromUtf16Char(uri, line0, u16Col) + 1,
          severity: SEVERITY_LABEL[d.severity] || 'warning',
          code: d.code != null ? String(d.code) : '',
          message: String(d.message || ''),
        };
      });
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
      try {
        this.child = spawn(cmd, args, {
          cwd: this.workspace,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        });
      } catch (spawnErr) {
        this.closed = true;
        this.child = null;
        throw spawnErr;
      }
      const child = this.child;
      if (child.stdin) child.stdin.on('error', () => {});
      if (child.stdout) {
        child.stdout.on('error', () => {});
        child.stdout.on('data', (b) => this._onData(b));
      }
      if (child.stderr) {
        child.stderr.on('error', () => {});
        child.stderr.on('data', () => {});
      }
      child.on('error', (err) => {
        if (this.child === child) this.child = null;
        this.closed = true;
        this._failAll(new Error('LSP spawn error: ' + String(err && err.message || err)));
      });
      child.on('exit', () => {
        if (this.child === child) this.child = null;
        this._failAll(new Error('LSP server exited'));
      });

      const rootUri = toUri(this.workspace);
      try {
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
      } catch (initErr) {
        killProcessTree(child);
        if (this.child === child) this.child = null;
        this.closed = true;
        throw initErr;
      }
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
    this.docLines.set(uri, content.split('\n'));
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
    const line0 = Math.max(0, Number(line) - 1);
    return await this.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: line0, character: this._toUtf16Char(uri, line0, character) },
    });
  }

  async references(absPath, line = 1, character = 0, includeDeclaration = true) {
    await this.start();
    const uri = await this.ensureOpen(absPath);
    const line0 = Math.max(0, Number(line) - 1);
    return await this.request('textDocument/references', {
      textDocument: { uri },
      position: { line: line0, character: this._toUtf16Char(uri, line0, character) },
      context: { includeDeclaration },
    });
  }

  async hover(absPath, line = 1, character = 0) {
    await this.start();
    const uri = await this.ensureOpen(absPath);
    const line0 = Math.max(0, Number(line) - 1);
    return await this.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: line0, character: this._toUtf16Char(uri, line0, character) },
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
      killProcessTree(this.child);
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
    if (c.child) killProcessTree(c.child);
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
  let canon;
  try { canon = fs.realpathSync(workspace); } catch { canon = path.resolve(workspace); }
  const abs = path.resolve(canon, rel);
  const checkRel = path.relative(canon, abs);
  if (checkRel.startsWith('..') || path.isAbsolute(checkRel)) {
    return { ok: false, code: 'out_of_scope', error: 'path outside workspace: ' + rel };
  }
  const normRel = checkRel.split(path.sep).join('/');
  let realAbs = abs;
  try {
    realAbs = fs.realpathSync(abs);
  } catch {
    try {
      const parentReal = fs.realpathSync(path.dirname(abs));
      realAbs = path.join(parentReal, path.basename(abs));
    } catch { realAbs = abs; }
  }
  const realRel = path.relative(canon, realAbs);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    return { ok: false, code: 'out_of_scope', error: 'symlink escapes workspace: ' + rel };
  }
  const normRealRel = realRel.split(path.sep).join('/');
  if (
    policy.SECRET_RE.test(normRel) || policy.SECRET_RE.test(path.basename(abs)) ||
    policy.SECRET_RE.test(normRealRel) || policy.SECRET_RE.test(path.basename(realAbs))
  ) {
    return { ok: false, code: 'secret_blocked', error: 'refusing to expose sensitive file to LSP: ' + rel };
  }
  const ig = ignore.getIgnoreMatcher(canon, { includeGitignore: false, includeCursorignore: true });
  if (ig.isCursorIgnored(normRel) || ig.isCursorIgnored(normRealRel)) {
    return { ok: false, code: 'ignored_path', error: 'path is ignored by .cursorignore: ' + rel };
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
  codePointColToUtf16,
  utf16ColToCodePoint,
  queryLsp,
  diagnosticsForFiles,
};
