/**
 * Pure text, reply parsing, and protocol prompt helpers for harness-core (v10).
 * Zero dependency on agent.js (no circular requires).
 */

'use strict';

const policy = require('./policy');

function scrubSecrets(text) {
  return policy.redactSecrets(text);
}

function clampTail(text, max) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  return '[... trimmed to the last ' + max + ' chars ...]\n' + s.slice(-max);
}

function clampMiddle(text, max) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  if (max <= 30) return s.slice(0, Math.max(0, max));
  const half = Math.floor((max - 30) / 2);
  return s.slice(0, half) + '\n... (middle omitted) ...\n' + s.slice(-half);
}

function parsePlan(text) {
  let total = 0;
  let done = 0;
  const open = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*[-*]\s*\[([ xX~!])\]\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    total++;
    if (m[1].toLowerCase() === 'x') done++;
    else if (open.length < 8) open.push(m[2].slice(0, 120));
  }
  return { total, done, open, remaining: total - done };
}

function canonicalScript(script) {
  return String(script || '')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim() && !/^\s*#/.test(line))
    .join('\n');
}

function mergeRanges(ranges) {
  const rs = (ranges || [])
    .map(([a, b]) => [Number(a), Number(b)])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && a > 0 && b >= a)
    .sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const r of rs) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

function cleanBlock(text) {
  const lines = String(text || '')
    .replace(/\r/g, '')
    // Copilot's code renderer sometimes emits NBSP or zero-width characters
    // (especially on blank lines inside heredocs). Bash treats NBSP as a word.
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .split('\n')
    .filter((line) => !/^\s*(copy|copy code)\s*$/i.test(line));

  // Some layouts put the language label inside the scraped text.
  if (lines.length > 1 && /^(bash|sh|shell|zsh|console|powershell)$/i.test(lines[0].trim())) lines.shift();

  return lines.join('\n').trim();
}

/*
 * OpenCode returns assistant text, not a Copilot code-editor block. Accept the
 * first fenced block (with or without a language label) or a bare protocol
 * reply. Prose is deliberately rejected so the normal FORMAT nudge runs
 * instead of executing prose as a shell script.
 */
function extractOpenCodeBlock(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  const fence = t.match(/```[^\n`]*\r?\n([\s\S]*?)```/);
  if (fence) return fence[1].trim();
  const first = t.split('\n')[0].trim();
  if (/^(DONE|BLOCKED|COMPACT|ATTACH)(?![\w=])/i.test(first)) return t;
  if (/^#\s*note:/i.test(first)) return t;
  if (/^(bash|sh|shell|zsh|console)\s*$/i.test(first)) return t.split('\n').slice(1).join('\n').trim();
  return '';
}

function parseReply(text) {
  const t = String(text || '').trim();
  if (!t) return { kind: 'empty' };

  const first = t.split('\n')[0].trim();

  // Typed local tool envelope. Bash stays the default fallback.
  if (first.startsWith('{')) {
    try {
      const action = JSON.parse(t);
      if (action && typeof action === 'object' && action.version === 1
        && Array.isArray(action.actions)) {
        return { kind: 'actions', actions: action.actions.slice(0, 12) };
      }
      if (action && typeof action === 'object' && action.version === 1
        && typeof action.tool === 'string') {
        return { kind: 'tool', action };
      }
    } catch {}
  }

  // A lone language label is not a script. Do NOT strip "bash" when it is
  // followed by a filename: "bash run.sh" is a valid command.
  if (/^(bash|sh|shell|zsh|console|powershell)$/i.test(first) && t.split('\n').length === 1) {
    return { kind: 'empty' };
  }

  if (/^DONE(?![\w=])/i.test(first)) {
    const summary = t.slice(first.length).trim();
    return { kind: 'done', summary: summary || '(no summary)' };
  }

  if (/^BLOCKED(?![\w=])/i.test(first)) {
    const summary = t.slice(first.length).trim();
    return { kind: 'blocked', summary: summary || '(no reason given)' };
  }

  if (/^COMPACT(?![\w=])/i.test(first)) {
    const summary = t.slice(first.length).trim();
    return { kind: 'compact', summary: summary || '(no summary)' };
  }

  if (/^ATTACH(?![\w=])/i.test(first)) {
    const raw = t.slice(first.length).trim();
    let payload = null;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = null;
    }
    return { kind: 'attach', payload, raw };
  }

  return { kind: 'script', script: t };
}

function requestedSkill(script) {
  const m = String(script || '').match(/^\s*#\s*skill\s*:\s*(.+)$/im);
  return m ? m[1].trim() : '';
}

function languageLine(lang = 'vi') {
  if (/^(vi|vn)/i.test(lang || '')) {
    return 'LANGUAGE: Vietnamese (tiếng Việt) for # note, DONE/BLOCKED summaries, progress text and review findings. '
      + 'Keep shell commands, code, file paths, JSON keys and protocol words unchanged.';
  }
  return 'LANGUAGE: ' + (lang || 'en') + '. Keep code and protocol words unchanged.';
}

function batchToolLines() {
  return [
    '- Independent lookups: use tool.batch with up to 3 read actions, optional id.',
    '  {"version":1,"tool":"tool.batch","args":{"actions":[{"id":"def","tool":"repo.search",',
    '   "args":{"query":"restoreCheckpoint","match":"literal","scope":["src"],"limit":3}},',
    '   {"id":"tests","tool":"repo.search","args":{"query":"stale_revision","match":"literal",',
    '   "scope":["test"],"limit":3}}]}}',
    '- Results keep input order and include id/status per action. Run sequentially when the',
    '  next query needs a path or symbol returned by the previous one.',
  ];
}

function finalTurnInstruction() {
  return 'FINAL TURN (action budget used)\n'
    + '- You may NOT run more commands or attach files in this invocation.\n'
    + '- Reply with exactly ONE fenced block whose first line is DONE + summary if the goal is complete.\n'
    + '- Or BLOCKED + what you need from the user.\n'
    + '- Any bash script or ATTACH here stops the run as partial and keeps the last result.';
}

module.exports = {
  parseReply,
  cleanBlock,
  canonicalScript,
  requestedSkill,
  extractOpenCodeBlock,
  mergeRanges,
  parsePlan,
  clampMiddle,
  clampTail,
  scrubSecrets,
  languageLine,
  batchToolLines,
  finalTurnInstruction,
};
