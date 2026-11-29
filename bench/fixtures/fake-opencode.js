#!/usr/bin/env node
'use strict';

/*
 * Deterministic stand-in for `opencode run --format json` used by the fixture.
 * It exercises the provider-agnostic path that Copilot UI also uses: one JSON
 * action per reply.
 *
 * Turn 1: repo.fix_verify with the unified diff + module test.
 * Turn 2: DONE.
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
  const diff = fs.readFileSync(path.join(cwd, 'fix.patch'), 'utf8');
  text = [
    '```bash',
    JSON.stringify({
      version: 1,
      actions: [{
        tool: 'repo.fix_verify',
        args: {
          format: 'unified',
          diff,
          diagnostics: false,
          test: true,
          testModule: 'backend',
          timeoutMs: 120000,
        },
      }],
    }),
    '```',
  ].join('\n');
} else {
  text = [
    '```bash',
    'DONE',
    'Applied the backend fix and verified it with the Maven module test.',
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
