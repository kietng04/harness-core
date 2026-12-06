'use strict';

/*
 * Warm Persistent Index Daemon (`index-daemon.js`)
 *
 * Keeps BM25F inverted index, HCT3 binary trigram Bloom filter, PageRank repo
 * graph, and symbol map warm in memory across CLI invocations, updated in
 * real time via `fs.watch` and served over a short Unix domain socket.
 *
 * Cross-process search/grep/map drops to ~1-2 ms without any cold build.
 */

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const repoSearch = require('./repo-search');
const repoTools = require('./repo-tools');
const codeIntel = require('./code-intel');

const MAX_SERVER_BUF = 2 * 1024 * 1024;
const MAX_CLIENT_BUF = 16 * 1024 * 1024;

function canonicalRoot(root) {
  try { return fs.realpathSync(root); } catch { return path.resolve(root); }
}

function rootHash(root) {
  return crypto.createHash('sha256').update(canonicalRoot(root)).digest('hex').slice(0, 16);
}

function secureUidSocketDir() {
  const baseDir = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const uid = typeof process.getuid === 'function' ? process.getuid() : '0';
  const dir = path.join(baseDir, 'hc-u' + uid);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('insecure daemon socket dir: ' + dir);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error('daemon socket dir uid mismatch: ' + dir);
    }
    try { fs.chmodSync(dir, 0o700); } catch {}
  } catch {}
  return dir;
}

function safeUnlinkSocket(sockPath) {
  if (process.platform === 'win32' || !sockPath) return;
  try {
    const st = fs.lstatSync(sockPath);
    if (st.isSocket()) fs.unlinkSync(sockPath);
  } catch {}
}

/*
 * Keep Unix socket path short (< 42 chars, well under macOS 104-byte sun_path limit)
 * and isolated inside a 0700 per-UID directory.
 */
function socketPathFor(root) {
  const h = rootHash(root);
  if (process.platform === 'win32') return '\\\\.\\pipe\\hc-d-' + h;
  return path.join(secureUidSocketDir(), 'hc-d-' + h + '.sock');
}

function metaPathFor(root) {
  return path.join(canonicalRoot(root), '.harness', 'index', 'daemon.json');
}

function warmupWorkspace(root) {
  const canon = canonicalRoot(root);
  const t0 = Date.now();
  const trigram = repoSearch.ensureTrigramIndex(canon, { maxMs: 5000 });
  const cache = repoSearch.search(canon, { query: 'warmup', limit: 1, buildTimeoutMs: 5000 });
  const graph = codeIntel.buildWorkspaceGraph(repoSearch, canon, ['.'], 8);
  codeIntel.rankFilesPageRank(graph, []);
  return {
    root: canon,
    files: cache.ok ? cache.data.index.files : trigram.files,
    edges: graph.edges.length,
    warmupMs: Date.now() - t0,
  };
}

function dispatchRpc(root, method, params = {}) {
  switch (method) {
    case 'ping':
      return { ok: true, data: { pong: true, pid: process.pid, root } };
    case 'search':
      return repoSearch.search(root, params);
    case 'grep':
      return repoSearch.search(root, { backend: 'node', ...params, match: params.match || 'literal', instant: true });
    case 'map':
      return repoTools.mapRepo(root, params);
    case 'symbol':
      return repoTools.symbolRepo(root, params);
    case 'references':
      return repoTools.referencesRepo(root, params);
    case 'locate':
      return repoTools.locateRepo(root, params);
    case 'outline':
      return repoTools.outlineRepo(root, params);
    case 'invalidate': {
      const files = Array.isArray(params.files) ? params.files : [];
      if (files.length) {
        repoSearch.updateTrigramFiles(root, files);
        codeIntel.invalidateFiles(root, files);
      } else {
        repoSearch.invalidateWalkCache(root);
        codeIntel.invalidateFiles(root);
      }
      return { ok: true, data: { invalidated: files.length || 'all' } };
    }
    default:
      return { ok: false, code: 'invalid_method', error: 'unknown daemon method: ' + method };
  }
}

/*
 * Start an in-process or standalone warm index daemon server for `root`.
 */
function startDaemon(root, opts = {}) {
  const canon = canonicalRoot(root);
  const sockPath = opts.socketPath || socketPathFor(canon);
  const metaPath = metaPathFor(canon);
  const idleMs = opts.idleMs == null ? 10 * 60 * 1000 : Math.max(0, Number(opts.idleMs));
  const startedAt = Date.now();
  let queries = 0;
  let watchEvents = 0;
  let watcher = null;
  let idleTimer = null;
  let closed = false;

  if (process.platform !== 'win32') {
    if (opts.socketPath) {
      try { fs.mkdirSync(path.dirname(sockPath), { recursive: true, mode: 0o700 }); } catch {}
    } else {
      secureUidSocketDir();
    }
    safeUnlinkSocket(sockPath);
  }

  const warmStats = warmupWorkspace(canon);

  const pendingChanged = new Set();
  let flushTimer = null;
  const flushChanged = () => {
    flushTimer = null;
    if (!pendingChanged.size || closed) return;
    const batch = [...pendingChanged];
    pendingChanged.clear();
    try {
      repoSearch.invalidateWalkCache(canon);
      repoSearch.updateTrigramFiles(canon, batch);
      codeIntel.invalidateFiles(canon, batch);
    } catch {}
  };

  if (opts.watch !== false) {
    try {
      watcher = fs.watch(canon, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = String(filename).split(path.sep).join('/');
        if (!rel || rel.startsWith('.git/') || rel === '.git' || rel.startsWith('.harness/') || rel === '.harness') return;
        watchEvents++;
        pendingChanged.add(rel);
        if (!flushTimer) {
          flushTimer = setTimeout(flushChanged, 45);
          if (typeof flushTimer.unref === 'function') flushTimer.unref();
        }
      });
      if (typeof watcher.unref === 'function') watcher.unref();
      watcher.on('error', () => {});
    } catch {
      watcher = null;
    }
  }

  const resetIdle = () => {
    if (!idleMs) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { close(); }, idleMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  };

  const server = net.createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > MAX_SERVER_BUF) {
        try { conn.write(JSON.stringify({ id: null, ok: false, code: 'payload_too_large', error: 'daemon request exceeded 2MB' }) + '\n'); } catch {}
        try { conn.destroy(); } catch {}
        buf = '';
        return;
      }
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        resetIdle();
        let req;
        try { req = JSON.parse(line); } catch (e) {
          conn.write(JSON.stringify({ id: null, ok: false, error: 'bad json: ' + e.message }) + '\n');
          continue;
        }
        const id = req.id != null ? req.id : null;
        if (req.method === 'stats') {
          conn.write(JSON.stringify({
            id,
            ok: true,
            data: {
              pid: process.pid,
              root: canon,
              socket: sockPath,
              uptimeMs: Date.now() - startedAt,
              queries,
              watchEvents,
              watching: !!watcher,
              ...warmStats,
            },
          }) + '\n');
          continue;
        }
        if (req.method === 'shutdown') {
          conn.write(JSON.stringify({ id, ok: true, data: { stopping: true } }) + '\n', () => {
            setImmediate(close);
          });
          continue;
        }
        queries++;
        let result;
        try {
          result = dispatchRpc(canon, req.method, req.params || {});
        } catch (e) {
          result = { ok: false, code: 'daemon_error', error: String(e.message || e) };
        }
        try { conn.write(JSON.stringify({ id, ...result }) + '\n'); } catch {}
      }
    });
    conn.on('error', () => {});
  });

  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (watcher) { try { watcher.close(); } catch {} watcher = null; }
    try { fs.rmSync(metaPath, { force: true }); } catch {}
    if (process.platform !== 'win32') {
      safeUnlinkSocket(sockPath);
    }
    return new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      server.removeListener('error', reject);
      if (process.platform !== 'win32') {
        try { fs.chmodSync(sockPath, 0o600); } catch {}
      }
      if (opts.unrefServer && typeof server.unref === 'function') server.unref();
      try {
        fs.mkdirSync(path.dirname(metaPath), { recursive: true });
        const tmpMeta = metaPath + '.tmp.' + process.pid;
        fs.writeFileSync(tmpMeta, JSON.stringify({
          version: 1,
          pid: process.pid,
          root: canon,
          socket: sockPath,
          startedAt,
        }, null, 2));
        fs.renameSync(tmpMeta, metaPath);
      } catch {}
      resetIdle();
      resolve({
        pid: process.pid,
        root: canon,
        socketPath: sockPath,
        metaPath,
        warmStats,
        flushPending: flushChanged,
        close,
      });
    });
  });
}

/*
 * Fast Unix-socket RPC client. Immediately resolves `{ ok: false, fallback: true }`
 * when no live daemon exists so callers can transparently fall back.
 */
function queryDaemon(root, method, params = {}, timeoutMs = 400) {
  const canon = canonicalRoot(root);
  const sockPath = socketPathFor(canon);
  if (process.platform !== 'win32' && !fs.existsSync(sockPath)) {
    return Promise.resolve({ ok: false, fallback: true, error: 'daemon not running' });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.destroy(); } catch {}
      resolve(val);
    };
    const client = net.createConnection(sockPath);
    const timer = setTimeout(() => {
      finish({ ok: false, fallback: true, error: 'daemon timeout' });
    }, Math.max(50, Number(timeoutMs) || 400));
    if (typeof timer.unref === 'function') timer.unref();

    let buf = '';
    client.setEncoding('utf8');
    client.on('connect', () => {
      const id = 1;
      client.write(JSON.stringify({ id, method, params }) + '\n');
    });
    client.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > MAX_CLIENT_BUF) {
        finish({ ok: false, fallback: true, error: 'daemon response exceeded 16MB' });
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(line);
          delete parsed.id;
          finish(parsed);
        } catch (e) {
          finish({ ok: false, fallback: true, error: 'bad daemon reply: ' + e.message });
        }
      }
    });
    client.on('error', (e) => {
      finish({ ok: false, fallback: true, error: String(e.code || e.message) });
    });
  });
}

async function ensureDaemon(root, opts = {}) {
  const canon = canonicalRoot(root);
  const ping = await queryDaemon(canon, 'ping', {}, 150);
  if (ping && ping.ok) {
    return { ok: true, alreadyRunning: true, socketPath: socketPathFor(canon), ...ping.data };
  }
  const idleMs = opts.idleMs == null ? 10 * 60 * 1000 : Number(opts.idleMs);
  const child = spawn(process.execPath, [__filename, '--root', canon, '--idle-ms', String(idleMs)], {
    cwd: canon,
    detached: true,
    stdio: 'ignore',
  });
  child.on('error', () => {});
  child.unref();
  const deadline = Date.now() + (opts.waitMs || 3000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
    const res = await queryDaemon(canon, 'ping', {}, 150);
    if (res && res.ok) {
      return { ok: true, alreadyRunning: false, socketPath: socketPathFor(canon), ...res.data };
    }
  }
  return { ok: false, error: 'daemon failed to start within timeout' };
}

async function stopDaemon(root) {
  const canon = canonicalRoot(root);
  const res = await queryDaemon(canon, 'shutdown', {}, 400);
  if (res && res.ok) return { ok: true, stopped: true };
  // Stale cleanup if socket/meta remained
  safeUnlinkSocket(socketPathFor(canon));
  try { fs.rmSync(metaPathFor(canon), { force: true }); } catch {}
  return { ok: true, stopped: false };
}

async function statusDaemon(root) {
  const canon = canonicalRoot(root);
  const res = await queryDaemon(canon, 'stats', {}, 250);
  if (res && res.ok) return { ok: true, running: true, ...res.data };
  return { ok: true, running: false, socket: socketPathFor(canon), root: canon };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  let root = process.cwd();
  let idleMs = 10 * 60 * 1000;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1]) root = argv[++i];
    else if (argv[i] === '--idle-ms' && argv[i + 1]) idleMs = Number(argv[++i]);
  }
  startDaemon(root, { idleMs }).then(() => {
    // Keep alive until shutdown or idle timeout
  }).catch((e) => {
    process.stderr.write('index-daemon failed: ' + (e.message || e) + '\n');
    process.exit(1);
  });
}

module.exports = {
  socketPathFor,
  metaPathFor,
  warmupWorkspace,
  startDaemon,
  queryDaemon,
  ensureDaemon,
  stopDaemon,
  statusDaemon,
};
