'use strict';

/*
 * Structured plan state. `.harness/PLAN.md` stays as a human-readable mirror;
 * `.harness/PLAN.json` is the machine state used by the Stop gate, compaction
 * and progress events.
 */

const fs = require('fs');
const path = require('path');

const STATUSES = new Set(['pending', 'in_progress', 'done', 'blocked']);

function planPath(workspace) {
  return path.join(workspace, '.harness', 'PLAN.json');
}

function empty() {
  return { version: 1, steps: [], next: '', updatedAt: null };
}

function sanitizeLine(s, max) {
  return String(s || '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

function atomicWrite(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + '.tmp.' + process.pid + '.' + Math.random().toString(16).slice(2, 8);
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function nextStepNum(steps) {
  let max = 0;
  for (const s of steps) {
    const m = /^s(\d+)$/.exec(String((s && s.id) || ''));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return Math.max(max, steps.length) + 1;
}

function statusMark(status) {
  if (status === 'done') return '[x]';
  if (status === 'in_progress') return '[~]';
  if (status === 'blocked') return '[!]';
  return '[ ]';
}

function normalizeStep(step, i, existingSteps = []) {
  if (!step || typeof step !== 'object') return null;
  const text = sanitizeLine(step.text || step.title || '', 300);
  if (!text) return null;
  const status = STATUSES.has(step.status) ? step.status : 'pending';
  const fallbackId = existingSteps.length ? ('s' + nextStepNum(existingSteps)) : ('s' + (i + 1));
  return {
    id: String(step.id || fallbackId).slice(0, 80),
    text,
    status,
    evidence: sanitizeLine(step.evidence || '', 500),
  };
}

function normalize(value) {
  const base = empty();
  if (!value || typeof value !== 'object') return base;
  base.steps = (Array.isArray(value.steps) ? value.steps : []).slice(0, 30)
    .map((s, i) => normalizeStep(s, i)).filter(Boolean);
  base.next = sanitizeLine(value.next || '', 500);
  base.updatedAt = value.updatedAt || null;
  return base;
}

function load(workspace) {
  try {
    return normalize(JSON.parse(fs.readFileSync(planPath(workspace), 'utf8')));
  } catch {
    return empty();
  }
}

function save(workspace, plan) {
  const value = normalize(plan);
  value.updatedAt = new Date().toISOString();
  atomicWrite(planPath(workspace), JSON.stringify(value, null, 2) + '\n');
  // Keep the Markdown mirror for users and existing sessions.
  const md = ['# PLAN', ''];
  for (const step of value.steps) {
    md.push('- ' + statusMark(step.status) + ' ' + step.text
      + (step.evidence ? ' — ' + step.evidence : ''));
  }
  if (value.next) md.push('', 'Next: ' + value.next);
  atomicWrite(path.join(workspace, '.harness', 'PLAN.md'), md.join('\n') + '\n');
  return value;
}

function update(workspace, args = {}) {
  const current = load(workspace);
  const warnings = [];
  const next = normalize({
    steps: Array.isArray(args.steps) ? args.steps : current.steps,
    next: args.next != null ? args.next : current.next,
  });
  if (Array.isArray(args.add)) {
    for (const item of args.add.slice(0, 10)) {
      const step = normalizeStep(item, next.steps.length, next.steps);
      if (step) next.steps.push(step);
    }
  }
  if (args.complete) {
    const cid = String(args.complete);
    let found = false;
    for (const step of next.steps) {
      if (step.id === cid) {
        step.status = 'done';
        if (args.evidence != null) step.evidence = sanitizeLine(args.evidence, 500);
        found = true;
      }
    }
    if (!found) warnings.push('unknown step id for complete: ' + cid);
  }
  if (args.status && args.id) {
    const uid = String(args.id);
    if (!STATUSES.has(args.status)) {
      warnings.push('invalid status: ' + args.status);
    } else {
      let found = false;
      for (const step of next.steps) {
        if (step.id === uid) {
          step.status = args.status;
          if (args.evidence != null) step.evidence = sanitizeLine(args.evidence, 500);
          found = true;
        }
      }
      if (!found) warnings.push('unknown step id: ' + uid);
    }
  }
  if (args.next == null) {
    const openStep = next.steps.find((s) => s.status === 'in_progress') || next.steps.find((s) => s.status !== 'done');
    if (openStep && (!next.next || args.complete)) {
      next.next = openStep.text;
    } else if (!openStep && next.steps.length && args.complete) {
      next.next = '';
    }
  }
  const saved = save(workspace, next);
  if (warnings.length) saved.warnings = warnings;
  return saved;
}

function counts(plan) {
  const safe = normalize(plan);
  const total = safe.steps.length;
  const done = safe.steps.filter((s) => s.status === 'done').length;
  const open = safe.steps.filter((s) => s.status !== 'done');
  return { total, done, remaining: total - done, open };
}

function summary(plan, max = 1600) {
  const safe = normalize(plan);
  const c = counts(safe);
  const lines = ['PLAN ' + c.done + '/' + c.total];
  for (const step of safe.steps.slice(0, 12)) {
    lines.push('- ' + statusMark(step.status) + ' [' + step.id + '] ' + step.text
      + (step.evidence ? ' — ' + step.evidence : ''));
  }
  if (safe.steps.length > 12) {
    lines.push('…and ' + (safe.steps.length - 12) + ' more step(s)');
  }
  if (safe.next) lines.push('NEXT: ' + safe.next);
  const text = lines.join('\n');
  return text.length > max ? text.slice(0, max) + '\n…' : text;
}

module.exports = { planPath, empty, load, save, update, counts, summary, STATUSES };
