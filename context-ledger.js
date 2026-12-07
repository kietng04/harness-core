'use strict';

/*
 * Small local context ledger: knows what was sent, its digest, chat epoch and
 * whether an edit made it stale. It does not decide DONE and does not call a
 * model.
 */

const crypto = require('crypto');

function digest(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function create() {
  return {
    epoch: 0,
    items: {},
    reads: {},
    sentItems: 0,
    promptBytes: 0,
    duplicateBytes: 0,
    savedBytes: 0,
    staleItems: 0,
    dedupedReads: 0,
    sessionChars: 0,
  };
}

function ensure(state) {
  if (!state.context || typeof state.context !== 'object') state.context = create();
  const c = state.context;
  c.items = c.items && typeof c.items === 'object' ? c.items : {};
  c.reads = c.reads && typeof c.reads === 'object' ? c.reads : {};
  c.epoch = Number(c.epoch) || 0;
  for (const key of ['sentItems', 'promptBytes', 'duplicateBytes', 'savedBytes', 'staleItems', 'dedupedReads', 'sessionChars']) {
    c[key] = Number(c[key]) || 0;
  }
  return c;
}

const MAX_READ_CACHE_ENTRIES = 500;
const MAX_ITEM_ENTRIES = 500;
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

function normRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function pathKey(p) {
  const norm = normRelPath(p);
  return process.platform === 'darwin' ? norm.toLowerCase() : norm;
}

function setOwn(obj, key, val) {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, { value: val, writable: true, enumerable: true, configurable: true });
  } else {
    obj[key] = val;
  }
}

function pruneMapObject(obj, limit) {
  const keys = Object.keys(obj);
  if (keys.length <= limit) return;
  const drop = keys.length - limit;
  for (let i = 0; i < drop; i++) delete obj[keys[i]];
}

function record(state, id, type, text, turn) {
  const c = ensure(state);
  const key = pathKey(id);
  const d = digest(text);
  const bytes = Buffer.byteLength(String(text || ''));
  const prev = hasOwn(c.items, key) ? c.items[key] : null;
  const duplicate = prev && prev.digest === d && prev.epoch === c.epoch && !prev.stale;
  if (duplicate) c.duplicateBytes += bytes;
  else c.sentItems++;
  setOwn(c.items, key, {
    id,
    type,
    digest: d,
    bytes,
    epoch: c.epoch,
    lastSentTurn: turn,
    stale: false,
  });
  pruneMapObject(c.items, MAX_ITEM_ENTRIES);
  c.promptBytes += bytes;
  return c.items[key];
}

function preparePrompt(state, sections, message, fresh) {
  const c = ensure(state);
  const list = Array.isArray(sections) ? sections.filter((s) => s && s.text) : [];
  const sent = fresh ? list : list.filter(({ id, text }) => {
    if (id === 'history' || id === 'handoff') return false;
    const key = pathKey(id);
    const previous = hasOwn(c.items, key) ? c.items[key] : null;
    return !previous || previous.stale || previous.epoch !== c.epoch || previous.digest !== digest(text);
  });
  const render = (items) => [...items.map(({ text }) => text), message].filter(Boolean).join('\n\n');
  const text = render(sent) || 'Continue the current goal. Reply with exactly one fenced block.';
  const savedBytes = fresh ? 0 : Math.max(0, Buffer.byteLength(render(list)) - Buffer.byteLength(text));
  return { text, sent, savedBytes };
}

function recordPrompt(state, prompt, turn) {
  const sent = prompt && Array.isArray(prompt.sent) ? prompt.sent : [];
  for (const { id, text } of sent) record(state, id, id, text, turn);
  const c = ensure(state);
  c.savedBytes += Number(prompt && prompt.savedBytes) || 0;
  c.sessionChars += String((prompt && prompt.text) || '').length;
}

function recordReadRange(state, relPath, from, to, fileDigest, turn, bytes = 0, mode = '') {
  const c = ensure(state);
  const norm = normRelPath(relPath);
  const keyNorm = pathKey(relPath);
  const suffix = mode ? (':' + String(mode)) : '';
  const key = keyNorm + ':' + Number(from) + '-' + Number(to) + suffix;
  setOwn(c.reads, key, {
    path: norm,
    from: Number(from),
    to: Number(to),
    digest: String(fileDigest || ''),
    mode: String(mode || ''),
    epoch: c.epoch,
    turn,
    bytes: Number(bytes) || 0,
  });
  pruneMapObject(c.reads, MAX_READ_CACHE_ENTRIES);
}

function findCachedRead(state, relPath, from, to, fileDigest, mode = '') {
  const dig = typeof fileDigest === 'string' ? fileDigest : '';
  if (!dig) return null;
  const c = ensure(state);
  const keyNorm = pathKey(relPath);
  const fromN = Number(from);
  const toN = Number(to);
  const modeStr = String(mode || '');
  const suffix = modeStr ? (':' + modeStr) : '';
  const key = keyNorm + ':' + fromN + '-' + toN + suffix;
  let hit = hasOwn(c.reads, key) ? c.reads[key] : null;
  if (!hit && process.platform === 'darwin') {
    for (const r of Object.values(c.reads)) {
      if (r && pathKey(r.path) === keyNorm && r.from === fromN && r.to === toN && String(r.mode || '') === modeStr) {
        hit = r;
        break;
      }
    }
  }
  if (!hit || hit.epoch !== c.epoch || hit.digest !== dig) return null;
  c.dedupedReads++;
  c.savedBytes += Number(hit.bytes) || 0;
  return hit;
}

function invalidate(state, pathOrIds) {
  const c = ensure(state);
  const list = (Array.isArray(pathOrIds) ? pathOrIds : [pathOrIds]).map((x) => pathKey(x)).filter(Boolean);
  let changed = 0;
  for (const item of Object.values(c.items)) {
    const normId = pathKey(item.id);
    if (list.some((needle) => normId === needle || normId.startsWith(needle + ':') || normId.startsWith(needle + '/'))) {
      if (!item.stale) changed++;
      item.stale = true;
    }
  }
  for (const [k, r] of Object.entries(c.reads)) {
    const rPath = pathKey(r && r.path);
    const normKey = pathKey(k);
    if (list.some((needle) => rPath === needle || rPath.startsWith(needle + '/') || normKey.startsWith(needle + ':'))) {
      delete c.reads[k];
    }
  }
  c.staleItems += changed;
  return changed;
}

function newEpoch(state) {
  const c = ensure(state);
  c.epoch++;
  c.reads = {};
  c.sessionChars = 0;
  for (const item of Object.values(c.items)) {
    if (item.epoch !== c.epoch && !item.stale) {
      item.stale = true;
      c.staleItems++;
    }
  }
  return c.epoch;
}

function summary(state) {
  const c = ensure(state);
  return {
    epoch: c.epoch,
    items: Object.keys(c.items).length,
    sentItems: c.sentItems,
    promptBytes: c.promptBytes,
    duplicateBytes: c.duplicateBytes,
    savedBytes: c.savedBytes,
    staleItems: c.staleItems,
    dedupedReads: c.dedupedReads,
    sessionChars: c.sessionChars,
    estimatedTokens: Math.ceil(c.sessionChars / 3.5),
  };
}

module.exports = {
  create, ensure, record, preparePrompt, recordPrompt,
  recordReadRange, findCachedRead,
  invalidate, newEpoch, summary, digest,
  normRelPath, pathKey,
};
