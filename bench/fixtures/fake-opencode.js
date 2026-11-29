#!/usr/bin/env node
'use strict';

/*
 * Deterministic stand-in for `opencode run --format json` used by the fixture.
 * It never consumes model quota.
 *
 * Turn 1: apply the fix with bash.
 * Turn 2: call the typed workspace.test tool for the Maven backend module.
 * Turn 3: reply DONE.
 */

const fs = require('fs');
const path = require('path');

const cwd = (() => {
  const i = process.argv.indexOf('--dir');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : process.cwd();
})();
const sessionID = 'ses_fixture_local';
const marker = path.join(cwd, '.fixture-provider-state');
const turn = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8').trim()) || 0 : 0;

let text;
if (turn === 0) {
  text = [
    '```bash',
    '# note: apply the backend fix before running the module test',
    'git apply fix.patch',
    '```',
  ].join('\n');
} else if (turn === 1) {
  text = [
    '```bash',
    '{"version":1,"tool":"workspace.test","args":{"module":"backend","timeoutMs":120000}}',
    '```',
  ].join('\n');
} else {
  text = [
    '```bash',
    'DONE',
    'Fixed Calculator.add and verified the backend Maven module.',
    '```',
  ].join('\n');
}
fs.writeFileSync(marker, String(turn + 1) + '\n');

const events = [
  {
    type: 'step_start',
    timestamp: Date.now(),
    sessionID,
    part: { id: 'prt_fixture_start', messageID: 'msg_fixture', sessionID, type: 'step-start' },
  },
  {
    type: 'text',
    timestamp: Date.now(),
    sessionID,
    part: {
      id: 'prt_fixture_text',
      messageID: 'msg_fixture',
      sessionID,
      type: 'text',
      text,
      time: { start: Date.now(), end: Date.now() },
    },
  },
  {
    type: 'step_finish',
    timestamp: Date.now(),
    sessionID,
    part: {
      id: 'prt_fixture_finish',
      messageID: 'msg_fixture',
      sessionID,
      type: 'step-finish',
      reason: 'stop',
      tokens: { total: 10, input: 5, output: 5, reasoning: 0, cache: { write: 0, read: 0 } },
      cost: 0,
    },
  },
];
for (const event of events) process.stdout.write(JSON.stringify(event) + '\n');
