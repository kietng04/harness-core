#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const dirIdx = args.indexOf('--dir');
const cwd = dirIdx >= 0 && args[dirIdx + 1] ? args[dirIdx + 1] : process.cwd();
const promptIdx = args.indexOf('--');
const prompt = promptIdx >= 0 ? args.slice(promptIdx + 1).join(' ') : '';
const sessionID = 'ses_subagent_fake';
let text;

if (prompt.includes('SUBAGENT ROLE:')) {
  text = [
    '```bash',
    'DONE',
    'SUBAGENT_REPORT: backend Calculator lives in backend/src/main/java/com/example/Calculator.java',
    '```',
  ].join('\n');
} else {
  const marker = path.join(cwd, '.fake-parent-turn');
  const turn = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8').trim()) || 0 : 0;
  fs.writeFileSync(marker, String(turn + 1));
  if (turn === 0) {
    text = [
      '```bash',
      JSON.stringify({
        version: 1,
        actions: [{
          tool: 'agent.spawn',
          args: {
            role: 'explore',
            goal: 'find the backend Calculator implementation',
            budgetTurns: 2,
            timeoutMs: 30000,
          },
        }],
      }),
      '```',
    ].join('\n');
  } else {
    text = '```bash\nDONE\nParent received the subagent report.\n```';
  }
}

const events = [
  { type: 'step_start', timestamp: Date.now(), sessionID, part: { id: 'p1', messageID: 'm1', sessionID, type: 'step-start' } },
  {
    type: 'text', timestamp: Date.now(), sessionID,
    part: { id: 'p2', messageID: 'm1', sessionID, type: 'text', text, time: { start: Date.now(), end: Date.now() } },
  },
  {
    type: 'step_finish', timestamp: Date.now(), sessionID,
    part: { id: 'p3', messageID: 'm1', sessionID, type: 'step-finish', reason: 'stop', tokens: { total: 1, input: 1, output: 1, reasoning: 0, cache: { write: 0, read: 0 } }, cost: 0 },
  },
];
for (const event of events) process.stdout.write(JSON.stringify(event) + '\n');
