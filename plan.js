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

function normalizeStep(step, i) {
  if (!step || typeof step !== 'object') return null;
  const text = String(step.text || step.title || '').trim();
  if (!text) return null;
  const status = STATUSES.has(step.status) ? step.status : 'pending';
  return {
    id: String(step.id || ('s' + (i + 1))).slice(0, 80),
    text: text.slice(0, 300),
    status,
    evidence: String(step.evidence || '').slice(0, 500),
  };
}

function normalize(value) {
  const base = empty();
  if (!value || typeof value !== 'object') return base;
  base.steps = (Array.isArray(value.steps) ? value.steps : []).slice(0, 30)
    .map(normalizeStep).filter(Boolean);
  base.next = String(value.next || '').slice(0, 500);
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
  fs.mkdirSync(path.dirname(planPath(workspace)), { recursive: true });
  fs.writeFileSync(planPath(workspace), JSON.stringify(value, null, 2) + '\n');
  // Keep the Markdown mirror for users and existing sessions.
  const md = ['# PLAN', ''];
  for (const step of value.steps) {
    md.push('- [' + (step.status === 'done' ? 'x' : ' ') + '] ' + step.text
      + (step.evidence ? ' — ' + step.evidence : ''));
  }
  if (value.next) md.push('', 'Next: ' + value.next);
  fs.writeFileSync(path.join(workspace, '.harness', 'PLAN.md'), md.join('\n') + '\n');
  return value;
}

function update(workspace, args = {}) {
  const current = load(workspace);
  const next = normalize({
    steps: Array.isArray(args.steps) ? args.steps : current.steps,
    next: args.next != null ? args.next : current.next,
  });
  if (Array.isArray(args.add)) {
    for (const item of args.add.slice(0, 10)) {
      const step = normalizeStep(item, next.steps.length);
      if (step) next.steps.push(step);
    }
  }
  if (args.complete) {
    for (const step of next.steps) {
      if (step.id === String(args.complete)) step.status = 'done';
    }
  }
  if (args.status && args.id) {
    for (const step of next.steps) {
      if (step.id === String(args.id) && STATUSES.has(args.status)) step.status = args.status;
    }
  }
  return save(workspace, next);
}

function counts(plan) {
  const total = plan.steps.length;
  const done = plan.steps.filter((s) => s.status === 'done').length;
  const open = plan.steps.filter((s) => s.status !== 'done');
  return { total, done, remaining: total - done, open };
}

function summary(plan, max = 1600) {
  const c = counts(plan);
  const lines = ['PLAN ' + c.done + '/' + c.total];
  for (const step of plan.steps.slice(0, 12)) {
    lines.push('- [' + (step.status === 'done' ? 'x' : ' ') + '] ' + step.text
      + (step.evidence ? ' — ' + step.evidence : ''));
  }
  if (plan.next) lines.push('NEXT: ' + plan.next);
  const text = lines.join('\n');
  return text.length > max ? text.slice(0, max) + '\n…' : text;
}

module.exports = { planPath, empty, load, save, update, counts, summary, STATUSES };
