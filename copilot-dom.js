/**
 * Copilot / Edge DOM selectors, tab ownership, and page interaction helpers (v10).
 * Parameterized with zero dependency on agent.js (no circular requires).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/* Retune here when Copilot changes markup. Run --probe to check counts. */
const SEL = {
  composer: [
    '#m365-chat-editor-target-element',
    'span[contenteditable="true"][role="textbox"][aria-label="Message Copilot"]',
    '[contenteditable="true"][role="textbox"]',
    '[contenteditable="true"][aria-label*="Message Copilot"]',
    '[data-copilot-initial-focus][contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    '[contenteditable="true"][data-testid="composer"]',
    '[data-testid="composer-input"]',
    'textarea[data-testid="composer-input"]',
    'textarea[aria-label*="Message"]',
    'textarea[placeholder*="Message"]',
    '#userInput',
    'textarea#userInput',
    'div[contenteditable="true"]',
    'span[contenteditable="true"]',
    'textarea',
  ],
  send: [
    'button[data-testid="send-button"]',
    'button[data-testid="send"]',
    'button[data-testid="submit-button"]',
    'button[aria-label="Send"]',
    'button[aria-label="Send message"]',
    'button[aria-label*="Send message"]',
    'button[aria-label*="Submit"]',
    'button[title="Send"]',
    'button[title="Send message"]',
    '[data-testid="send-button"]',
  ],
  userTurn: [
    '[data-testid="user-message"]',
    '[data-testid="user-message-div"]',
    '[data-content="user-message"]',
    'article.user',
    '[data-testid="conversation-turn"].user',
    '.user-message',
  ],
  stop: [
    'button[data-testid="stop-button"]',
    'button[data-testid="stop"]',
    'button[aria-label="Stop generating"]',
    'button[aria-label="Stop responding"]',
    'button[aria-label*="Stop"]',
    'button[title="Stop generating"]',
    'button[title="Stop responding"]',
  ],
  code: [
    '[data-code-block="true"]',
    '[data-testid="code-block"] pre',
    '[aria-label="Code editor"]',
    'pre code',
    'pre',
  ],
  turn: [
    '[data-testid="conversation-turn"]',
    '[data-testid="copilot-message-div"]',
    '[data-testid="copilot-message-reply-div"]',
    '[data-testid="chat-message"]',
    '[data-testid="message"]',
    '[data-content="ai-message"]',
    '[data-testid="ai-message"]',
    '[role="article"]',
    'article',
  ],
  newChat: [
    'button[data-testid="new-chat"]',
    'button[aria-label="New chat"]',
    'button[aria-label*="New chat"]',
    'a[aria-label="New chat"]',
    '[title="New chat"]',
    'button:has-text("New chat")',
    'a:has-text("New chat")',
    '[role="button"]:has-text("New chat")',
  ],
  attach: [
    'button[aria-label*="Attach"]',
    'button[title*="Attach"]',
    'button[aria-label*="Upload"]',
    'button[title*="Upload"]',
    'button[data-testid*="attach"]',
    'button[data-testid*="upload"]',
    'button[aria-label="Add and manage sources"]',
    '[data-testid="PlusMenuButton"]',
    'label[for*="file"]',
  ],
  fileInput: 'input[type="file"]',
};

const PAGE_OWNER_KEY = 'harness.workspace';

function checkTextProvider(opts = {}) {
  if (typeof opts.isTextProvider === 'function') return !!opts.isTextProvider();
  if (typeof opts.isTextProvider === 'boolean') return opts.isTextProvider;
  const p = String((opts.CFG && opts.CFG.provider) || opts.provider || '').toLowerCase();
  return p === 'opencode' || ['api', 'openai', 'anthropic', 'gemini'].includes(p);
}

function isCopilotUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'copilot.com' || host.endsWith('.copilot.com')
      || host === 'copilot.microsoft.com' || host.endsWith('.copilot.microsoft.com')
      || host === 'copilot.cloud.microsoft' || host.endsWith('.copilot.cloud.microsoft')
      || host === 'm365.cloud.microsoft' || host.endsWith('.m365.cloud.microsoft');
  } catch {
    return false;
  }
}

function draftMatch(userText, draft) {
  const normalize = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const u = normalize(userText);
  const d = normalize(draft).slice(0, 80);
  if (!u || !d) return false;
  return u.includes(d) || d.includes(u.slice(0, 80));
}

async function firstVisible(page, selectors, timeoutMs = 5000, opts = {}) {
  if (checkTextProvider(opts)) return { __opencode: true, isVisible: async () => true };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // Single-CDP-roundtrip selector probe instead of 15-30 sequential locator RPCs
    const hit = await page.evaluate((sels) => {
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      for (const sel of sels) {
        if (sel.includes(':has-text(')) continue;
        let nodes;
        try { nodes = document.querySelectorAll(sel); } catch { continue; }
        for (let i = 0; i < nodes.length; i++) {
          if (vis(nodes[i])) return { sel, index: i };
        }
      }
      return null;
    }, selectors).catch(() => null);
    if (hit) {
      const loc = page.locator(hit.sel).nth(hit.index);
      if (await loc.isVisible().catch(() => false)) return loc;
    }
    // Fallback for Playwright-only pseudo selectors (:has-text)
    for (const sel of selectors) {
      if (!sel.includes(':has-text(')) continue;
      let count = 0;
      try { count = await page.locator(sel).count(); } catch { continue; }
      for (let i = 0; i < count; i++) {
        const loc = page.locator(sel).nth(i);
        if (await loc.isVisible().catch(() => false)) return loc;
      }
    }
    await page.waitForTimeout(100);
  }
  return null;
}

async function findSendButton(page, timeoutMs = 1500, opts = {}) {
  const sels = (opts.SEL || SEL).send;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await page.evaluate((sendSels) => {
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      for (const sel of sendSels) {
        let nodes;
        try { nodes = document.querySelectorAll(sel); } catch { continue; }
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          if (!vis(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
          return { sel, index: i };
        }
      }
      return null;
    }, sels).catch(() => null);
    if (hit) {
      const loc = page.locator(hit.sel).nth(hit.index);
      if (await loc.isVisible().catch(() => false)) return { loc, selector: hit.sel };
    }
    await page.waitForTimeout(100);
  }
  return null;
}

/*
 * One CDP round-trip per poll: stop-button state + code blocks + turn count.
 */
async function snapshot(page, opts = {}) {
  const sels = opts.SEL || SEL;
  return page.evaluate((s) => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    let generating = false;
    for (const sel of s.stop) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (const el of nodes) {
        if (visible(el)) { generating = true; break; }
      }
      if (generating) break;
    }

    const blocks = [];
    const seenEl = new Set();

    // Scope code blocks to the LAST assistant turn when one can be identified,
    // so a stale block from an earlier message can never be mistaken for the
    // current reply. Falls back to the whole page for unknown DOM shapes.
    let scope = null;
    for (const sel of s.turn) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (visible(nodes[i])) { scope = nodes[i]; break; }
      }
      if (scope) break;
    }
    const root = scope || document;

    for (const sel of s.code) {
      let nodes;
      try { nodes = root.querySelectorAll(sel); } catch { continue; }
      for (const el of nodes) {
        if (!visible(el)) continue;
        // Keep the innermost element only: a data-code-block wrapper and its
        // <pre>/<code> child carry the same text. Never dedupe by TEXT: two
        // turns may legitimately produce the exact same command, and dropping
        // the second copy makes the reply invisible to waitForReply.
        if (el.querySelector('pre, code')) continue;
        if (seenEl.has(el)) continue;
        seenEl.add(el);
        const t = (el.innerText || '').trim();
        if (t) blocks.push(t);
      }
    }

    let turns = 0;
    for (const sel of s.turn) {
      let n = 0;
      try { n = document.querySelectorAll(sel).length; } catch { continue; }
      if (n > 0) { turns = n; break; }
    }

    const userTexts = [];
    const seenUser = new Set();
    for (const sel of s.userTurn) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (const el of nodes) {
        if (!visible(el) || seenUser.has(el)) continue;
        seenUser.add(el);
        const t = (el.innerText || '').trim();
        if (t) userTexts.push(t);
      }
    }

    let composerText = '';
    for (const sel of s.composer) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (const el of nodes) {
        if (!visible(el)) continue;
        composerText = (el.innerText || el.value || '').trim();
        break;
      }
      if (composerText) break;
    }

    return { generating, blocks, turns, userTurns: userTexts.length, userTexts, composerText };
  }, {
    stop: sels.stop,
    code: sels.code,
    turn: sels.turn,
    userTurn: sels.userTurn,
    composer: sels.composer,
  })
    .catch(() => ({ generating: false, blocks: [], turns: 0, userTurns: 0, userTexts: [], composerText: '' }));
}

async function waitForSubmit(page, before, draft, timeoutMs, opts = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await page.waitForTimeout(100);
    const s = await snapshot(page, opts);
    const newTurns = s.userTurns > (before.userTurns || 0);
    const matched = newTurns && s.userTexts.some((t) => draftMatch(t, draft));
    if (matched) {
      return { confirmed: true, method: 'user-turn', userTurns: s.userTurns, composerText: s.composerText };
    }
    if (s.generating && !before.generating) {
      return { confirmed: true, method: 'generating', userTurns: s.userTurns, composerText: s.composerText };
    }
  }
  const s = await snapshot(page, opts);
  return {
    confirmed: false,
    method: 'none',
    userTurns: s.userTurns,
    composerText: s.composerText,
    draftStillPresent: draftMatch(s.composerText, draft),
  };
}

async function marks(page, opts = {}) {
  const s = await snapshot(page, opts);
  return {
    blocks: s.blocks.length,
    turns: s.turns,
    userTurns: s.userTurns,
    userTexts: new Set(s.userTexts.map((t) => t.trim())),
    composerText: s.composerText,
    generating: s.generating,
    texts: new Set(s.blocks.map((b) => b.trim())),
  };
}

/* Saved only on failure, for debugging the scraped page. */
async function dumpPage(page, tag, opts = {}) {
  const cfg = opts.CFG || opts;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const home = cfg.home || path.join(os.homedir(), '.copilot-harness');
  if (checkTextProvider(opts)) {
    try {
      const dir = path.join(home, 'runs', cfg.runId || 'adhoc');
      fs.mkdirSync(dir, { recursive: true });
      const p = path.join(dir, tag + '.txt');
      const text = (opts.state && opts.state.lastProviderText) || opts.lastProviderText;
      const body = text || '(no provider text)';
      fs.writeFileSync(p, body, 'utf8');
      log('provider text saved: ' + p);
      return p;
    } catch {
      return null;
    }
  }
  try {
    const text = await page.evaluate(() => document.body.innerText);
    const p = path.join(home, tag + '.txt');
    fs.writeFileSync(p, text, 'utf8');
    log('page text saved: ' + p);
    return p;
  } catch {
    return null;
  }
}

function allPages(browser) {
  const pages = [];
  for (const ctx of browser.contexts()) {
    for (const pg of ctx.pages()) {
      if (!pg.isClosed()) pages.push(pg);
    }
  }
  return pages;
}

async function composerVisibleInPage(page, opts = {}) {
  const sels = (opts.SEL || SEL).composer;
  try {
    return await page.evaluate((list) => {
      const vis = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      for (const sel of list) {
        let nodes;
        try { nodes = document.querySelectorAll(sel); } catch { continue; }
        for (const el of nodes) {
          if (vis(el)) return true;
        }
      }
      return false;
    }, sels);
  } catch {
    return false;
  }
}

function pageHost(page) {
  try { return new URL(page.url()).hostname.toLowerCase(); } catch { return ''; }
}

async function pageOwner(page) {
  try {
    return await page.evaluate((key) => {
      try { return sessionStorage.getItem(key) || ''; } catch { return ''; }
    }, PAGE_OWNER_KEY);
  } catch {
    return '';
  }
}

async function setPageOwner(page, workspace) {
  try {
    await page.evaluate(({ key, value }) => {
      try { sessionStorage.setItem(key, value); } catch {}
    }, { key: PAGE_OWNER_KEY, value: workspace });
  } catch {}
}

async function waitForComposer(page, timeoutMs, why, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const sels = (opts.SEL || SEL).composer;
  const deadline = Date.now() + timeoutMs;
  let lastLog = 0;
  while (Date.now() < deadline) {
    const composer = await firstVisible(page, sels, 1500, opts);
    if (composer) return true;
    if (Date.now() - lastLog > 15000) {
      log('WAITING: ' + (why || 'Copilot composer') + ' (sign in in the Edge window if asked)');
      lastLog = Date.now();
    }
    await page.waitForTimeout(500);
  }
  return false;
}

async function waitForAnyComposer(browser, timeoutMs, why, opts = {}) {
  const cfg = opts.CFG || opts;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const chatUrl = cfg.chatUrl || 'https://copilot.cloud.microsoft/chat';
  const deadline = Date.now() + timeoutMs;
  let lastLog = 0;
  let wanted = '';
  try { wanted = new URL(chatUrl).hostname.toLowerCase(); } catch {}

  while (Date.now() < deadline) {
    const pages = allPages(browser);
    const copilot = pages.filter((pg) => isCopilotUrl(pg.url()));
    copilot.sort((a, b) => {
      return (pageHost(a) === wanted ? 0 : 1) - (pageHost(b) === wanted ? 0 : 1);
    });

    for (const pg of copilot) {
      if (await composerVisibleInPage(pg, opts)) {
        await pg.bringToFront().catch(() => {});
        return pg;
      }
    }

    if (Date.now() - lastLog > 15000) {
      log('WAITING: ' + (why || 'Copilot composer') + ' (sign in in the Edge window if asked)');
      log('  pages: ' + pages.map((p) => p.url()).join(' | ').slice(0, 600));
      lastLog = Date.now();
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}

async function findCopilotPage(browser, opts = {}) {
  const cfg = opts.CFG || opts;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const workdir = cfg.workdir || process.cwd();
  const chatUrl = cfg.chatUrl || 'https://copilot.cloud.microsoft/chat';
  const env = opts.env || process.env;

  let canonical;
  try { canonical = fs.realpathSync(workdir); } catch { canonical = path.resolve(workdir); }
  const pages = allPages(browser).filter((pg) => isCopilotUrl(pg.url()));
  for (const pg of pages) {
    if (await pageOwner(pg) === canonical && await composerVisibleInPage(pg, opts)) {
      log('TAB: reusing owned Copilot tab for workspace');
      return pg;
    }
  }

  const contexts = browser.contexts();
  const ctx = contexts.find((c) => c.pages().some((p) => isCopilotUrl(p.url())))
    || (contexts.length ? contexts[0] : await browser.newContext());
  const page = await ctx.newPage();
  if (env.HARNESS_SUBAGENT === '1' && typeof opts.onSubagentPage === 'function') {
    opts.onSubagentPage(page);
  }
  try {
    await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitForComposer(page, 30000, 'Copilot composer', opts);
    await setPageOwner(page, canonical);
  } catch (e) {
    if (env.HARNESS_SUBAGENT === '1') {
      if (typeof opts.onSubagentPage === 'function') opts.onSubagentPage(null);
      try { if (!page.isClosed()) await page.close(); } catch {}
    }
    throw e;
  }
  log('TAB: opened dedicated Copilot tab for workspace');
  return page;
}

async function injectMockFlags(page, opts = {}) {
  const env = opts.env || process.env;
  // Tests can script replies from a JSON file. Each entry is either a reply
  // string or {reply}. After the list is exhausted, fallback is used.
  const repliesPath = env.HARNESS_MOCK_REPLIES;
  if (repliesPath) {
    const parsed = JSON.parse(fs.readFileSync(repliesPath, 'utf8'));
    await page.evaluate((data) => { window.__mockReplies = data; }, parsed);
  }

  const flags = {
    hideSend: env.HARNESS_MOCK_HIDE_SEND === '1',
    hideStop: env.HARNESS_MOCK_HIDE_STOP === '1',
    ignoreFirstEnter: env.HARNESS_MOCK_IGNORE_ENTER === 'first',
    ignoreAllEnter: env.HARNESS_MOCK_IGNORE_ENTER === 'all',
    sendDelayMs: Number(env.HARNESS_MOCK_SEND_DELAY_MS) || 0,
  };
  await page.evaluate((f) => {
    window.__mockFlags = f;
    if (f.hideSend) {
      const b = document.getElementById('send');
      if (b) b.style.display = 'none';
    }
    if (f.hideStop) {
      const b = document.getElementById('stop');
      if (b) b.style.display = 'none';
    }
  }, flags);
}

async function findMockPage(browser, opts = {}) {
  const cfg = opts.CFG || opts;
  const workdir = cfg.workdir || process.cwd();
  const chatUrl = cfg.chatUrl;
  let canonical;
  try { canonical = fs.realpathSync(workdir); } catch { canonical = path.resolve(workdir); }
  const contexts = browser.contexts();
  const ctx = contexts.length ? contexts[0] : await browser.newContext();
  for (const page of ctx.pages()) {
    if (!page.url().startsWith('file:')) continue;
    if (await pageOwner(page) === canonical) {
      await page.bringToFront();
      await waitForComposer(page, 15000, 'mock composer', opts);
      await injectMockFlags(page, opts);
      return page;
    }
  }

  const page = await ctx.newPage();
  await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(300);
  await waitForComposer(page, 15000, 'mock composer', opts);
  await setPageOwner(page, canonical);
  await injectMockFlags(page, opts);
  return page;
}

async function resetChat(page, opts = {}) {
  const cfg = opts.CFG || opts;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const sels = opts.SEL || SEL;
  const chatUrl = cfg.chatUrl || 'https://copilot.cloud.microsoft/chat';

  if (checkTextProvider(opts)) {
    if (typeof opts.onResetTextProvider === 'function') {
      opts.onResetTextProvider();
    } else {
      if (opts.opencodeClient && typeof opts.opencodeClient.reset === 'function') {
        opts.opencodeClient.reset();
      }
      if (opts.state) {
        delete opts.state.providerSessionID;
        if (cfg.model !== undefined) opts.state.providerModel = cfg.model;
        if (typeof opts.saveState === 'function') {
          try { opts.saveState(); } catch {}
        }
      }
    }
    log('RESET: starting a fresh ' + (cfg.provider || 'text') + ' session');
    return;
  }
  log('RESET: starting a fresh Copilot chat');
  const btn = await firstVisible(page, sels.newChat, 2500, opts);
  if (btn) {
    await btn.click({ timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(800);
  } else {
    // Navigating to the base URL usually drops the conversation; if Copilot
    // restores it, the next prompt is still self-contained, so this is safe.
    await page.goto(chatUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  }
  await firstVisible(page, sels.composer, 30000, opts);
  await page.waitForTimeout(500);
}

async function probe(page, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const sels = opts.SEL || SEL;
  await page.bringToFront();
  log('URL: ' + page.url());

  // SEL also contains a plain string (fileInput); only arrays are selector groups.
  const groups = {};
  for (const [key, value] of Object.entries(sels)) {
    if (Array.isArray(value)) groups[key] = value;
  }

  const report = await page.evaluate((s) => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const out = {};
    for (const [group, list] of Object.entries(s)) {
      out[group] = list.map((sel) => {
        let total = 0;
        let shown = 0;
        try {
          const nodes = document.querySelectorAll(sel);
          total = nodes.length;
          for (const n of nodes) if (visible(n)) shown++;
        } catch {}
        return { sel, total, visible: shown };
      });
    }
    out.bodyTextLength = document.body.innerText.length;
    return out;
  }, groups).catch(() => ({ error: 'page navigated during probe' }));

  for (const [group, rows] of Object.entries(report)) {
    if (!Array.isArray(rows)) { log(group + ': ' + rows); continue; }
    log('');
    log('[' + group + ']');
    for (const r of rows) log('  ' + r.visible + '/' + r.total + '  ' + r.sel);
  }
  return report;
}

module.exports = {
  SEL,
  PAGE_OWNER_KEY,
  isCopilotUrl,
  draftMatch,
  firstVisible,
  findSendButton,
  snapshot,
  waitForSubmit,
  marks,
  pageOwner,
  setPageOwner,
  dumpPage,
  allPages,
  composerVisibleInPage,
  pageHost,
  waitForComposer,
  waitForAnyComposer,
  findMockPage,
  injectMockFlags,
  findCopilotPage,
  resetChat,
  probe,
};
