/**
 * Microsoft Edge / Playwright CDP connection & launcher helpers (v9).
 * Parameterized with zero dependency on agent.js.
 */

'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

let chromium = null;
let playwrightError = null;
let playwrightLoaded = false;
let cdpPatchApplied = false;

function loadPlaywright() {
  if (playwrightLoaded) return chromium;
  playwrightLoaded = true;
  for (const mod of ['playwright-core', 'playwright']) {
    try {
      ({ chromium } = require(mod));
      playwrightError = null;
      break;
    } catch (e) {
      playwrightError = e;
    }
  }
  return chromium;
}

function getPlaywrightError() {
  return playwrightError;
}

/*
 * Intercept Browser.setDownloadBehavior at the WebSocket layer so signed-in work
 * profiles in Edge that reject download-context management still connect cleanly over CDP.
 */
function patchEdgeCDP(baseDir = __dirname) {
  if (cdpPatchApplied) return;
  cdpPatchApplied = true;
  if (process.env.HARNESS_PATCH_SETDOWNLOAD === '0') return;
  try {
    const candidates = [
      process.env.HARNESS_WS_BUNDLE,
      path.join(baseDir, 'node_modules', 'playwright-core', 'lib', 'utilsBundle.js'),
      path.join(baseDir, 'node_modules', 'playwright', 'node_modules', 'playwright-core', 'lib', 'utilsBundle.js'),
      path.join(baseDir, 'node_modules', 'playwright', 'lib', 'utilsBundle.js'),
    ].filter(Boolean);
    let WS = null;
    for (const p of candidates) {
      try {
        const mod = require(p);
        if (mod && mod.ws && mod.ws.prototype && mod.ws.prototype.send) { WS = mod.ws; break; }
      } catch {}
    }
    if (!WS) return;
    const origSend = WS.prototype.send;
    WS.prototype.send = function patchedSend(data, options, cb) {
      let msg = null;
      try { msg = JSON.parse(typeof data === 'string' ? data : data.toString('utf8')); } catch {}
      if (msg && msg.method === 'Browser.setDownloadBehavior') {
        const self = this;
        setImmediate(() => {
          const fake = JSON.stringify({ id: msg.id, result: {} });
          try { self.dispatchEvent(new MessageEvent('message', { data: fake })); }
          catch { try { self.emit('message', fake); } catch {} }
        });
        if (typeof cb === 'function') cb();
        return;
      }
      return origSend.call(this, data, options, cb);
    };
  } catch {}
}

function findEdgeExecutable(preferredBin = '') {
  if (preferredBin && fs.existsSync(preferredBin)) return preferredBin;

  const candidates = [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    path.join(os.homedir(), 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  for (const name of ['microsoft-edge', 'microsoft-edge-stable', 'msedge']) {
    try {
      const p = execFileSync('which', [name], { encoding: 'utf8' }).trim();
      if (p) return p;
    } catch {}
  }
  return null;
}

async function cdpVersion(base, timeoutMs = 1500) {
  try {
    const res = await fetch(String(base).replace(/\/+$/, '') + '/json/version', {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function waitForCdp(base, timeoutMs, log = () => {}) {
  const deadline = Date.now() + timeoutMs;
  let lastLog = 0;
  while (Date.now() < deadline) {
    const v = await cdpVersion(base, 1200);
    if (v) return v;
    if (Date.now() - lastLog > 5000) {
      log('WAITING: Edge CDP at ' + base + ' ...');
      lastLog = Date.now();
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function launchEdgeBrowser(opts = {}) {
  const cdp = opts.cdp || 'http://127.0.0.1:9222';
  const makeError = opts.makeError || ((code, msg) => Object.assign(new Error(msg), { code }));
  const log = opts.log || (() => {});
  if (await cdpVersion(cdp)) return false;

  const edge = findEdgeExecutable(opts.edgeBin || '');
  if (!edge) {
    throw makeError('no_edge', 'Microsoft Edge not found. Install Edge or set EDGE_BIN=/path/to/edge.');
  }
  const profileDir = opts.profileDir || path.join(os.tmpdir(), 'edge-profile');
  fs.mkdirSync(profileDir, { recursive: true });
  let port = '9222';
  try { port = new URL(cdp).port || port; } catch {}
  log('LAUNCH: ' + edge);
  log('PROFILE: ' + profileDir);
  const child = spawn(edge, [
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--no-default-browser-check',
    opts.chatUrl || 'https://copilot.cloud.microsoft/chat',
  ], { detached: true, stdio: 'ignore' });
  child.unref();

  const v = await waitForCdp(cdp, 45000, log);
  if (!v) {
    throw makeError('cdp_launch',
      'Edge did not expose CDP at ' + cdp + '. Close any Edge window using '
      + profileDir + ' and try again (or launch Edge manually with '
      + '--remote-debugging-port=' + port + ' --user-data-dir=<dir>).');
  }
  return true;
}

async function startMockBrowser(opts = {}) {
  const makeError = opts.makeError || ((code, msg) => Object.assign(new Error(msg), { code }));
  const log = opts.log || (() => {});
  const edge = findEdgeExecutable(opts.edgeBin || '');
  if (!edge) {
    throw makeError('no_edge', 'Microsoft Edge not found. Install Edge or set EDGE_BIN=/path/to/edge.');
  }
  const html = opts.htmlPath || path.join(__dirname, 'mock', 'copilot.html');
  if (!fs.existsSync(html)) {
    throw makeError('no_mock', 'Missing mock page: ' + html);
  }
  if (process.env.HARNESS_MOCK_CDP) {
    const cdp = process.env.HARNESS_MOCK_CDP;
    const chatUrl = process.env.HARNESS_MOCK_URL || pathToFileURL(html).href;
    const v = await waitForCdp(cdp, 15000, log);
    if (!v) throw makeError('mock_cdp', 'External mock CDP is not reachable: ' + cdp);
    log('MOCK: external CDP ' + cdp);
    return { cdp, chatUrl, pid: null, profileDir: null };
  }

  const port = await getFreePort();
  const profileDir = path.join(os.tmpdir(), 'copilot-harness-mock-' + process.pid);
  fs.mkdirSync(profileDir, { recursive: true });
  const url = pathToFileURL(html).href;

  const args = [
    '--headless=new',
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1400,900',
    url,
  ];
  const child = spawn(edge, args, { detached: true, stdio: 'ignore' });
  child.unref();

  const cdp = 'http://127.0.0.1:' + port;
  const v = await waitForCdp(cdp, 30000, log);
  if (!v) {
    if (opts.onFailed) opts.onFailed(child.pid, profileDir);
    throw makeError('mock_cdp', 'Headless Edge did not expose CDP on port ' + port);
  }
  log('MOCK: headless Edge ' + v.Browser + ' on ' + cdp);
  return { cdp, chatUrl: url, pid: child.pid, profileDir };
}

module.exports = {
  loadPlaywright,
  getPlaywrightError,
  patchEdgeCDP,
  findEdgeExecutable,
  cdpVersion,
  waitForCdp,
  getFreePort,
  launchEdgeBrowser,
  startMockBrowser,
};
