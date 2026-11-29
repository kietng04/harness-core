#!/usr/bin/env node
'use strict';

/*
 * Render benchmark JSON into a compact Markdown table for the handoff.
 * Usage: node bench/summarize.js baseline candidate
 */

const fs = require('fs');
const path = require('path');

const BENCH = path.resolve(__dirname);
const files = process.argv.slice(2);
const phases = files.length ? files : ['baseline', 'candidate'];

function load(name) {
  const file = path.join(BENCH, 'results', name.endsWith('.json') ? name : name + '.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function fmt(n, suffix = '') {
  if (n == null || !Number.isFinite(Number(n))) return '-';
  return String(n) + suffix;
}

const docs = phases.map((p) => ({ name: p.replace(/\.json$/, ''), doc: load(p) })).filter((x) => x.doc);
if (!docs.length) {
  console.error('no benchmark results found');
  process.exit(1);
}

for (const { name, doc } of docs) {
  const rows = Object.values(doc.tasks || {});
  const pass = rows.filter((r) => r.status === 'pass').length;
  console.log('## ' + name + ' · ' + pass + '/' + rows.length + ' pass · model=' + (doc.model || '-'));
  console.log('');
  console.log('| task | language | result | turns | time | prompt bytes | verifier reason |');
  console.log('|---|---|---|---:|---:|---:|---|');
  for (const r of rows) {
    const a = r.agent || {};
    const v = r.verifier || {};
    const reason = r.error || v.reason || '';
    console.log('| ' + r.task
      + ' | ' + r.language
      + ' | ' + r.status
      + ' | ' + fmt(a.turns)
      + ' | ' + fmt(Math.round((r.durationMs || 0) / 1000), 's')
      + ' | ' + fmt(a.promptBytes)
      + ' | ' + String(reason).replace(/\|/g, '/').slice(0, 120)
      + ' |');
  }
  console.log('');
  const totalPrompt = rows.reduce((s, r) => s + Number(r.agent && r.agent.promptBytes || 0), 0);
  const totalTurns = rows.reduce((s, r) => s + Number(r.agent && r.agent.turns || 0), 0);
  const totalSaved = rows.reduce((s, r) => s + Number(r.agent && r.agent.contextSavedBytes || 0), 0);
  console.log('Totals: turns=' + totalTurns + ' · prompt=' + totalPrompt + 'B · saved=' + totalSaved + 'B');
  console.log('');
}
