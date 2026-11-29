#!/usr/bin/env node
'use strict';

/*
 * End-to-end test with a real headless Edge and a fake Copilot page.
 * It exercises the same code path as production: CDP attach, composer,
 * streaming, code-block scraping, parsing, bash execution, attachment upload,
 * state persistence, and DONE.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const AGENT = path.join(ROOT, 'agent.js');

let failures = 0;
function check(name, actual, expected) {
  if (actual !== expected) {
    failures++;
    console.error('FAIL ' + name + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-e2e-work-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-e2e-home-'));

try {
  fs.writeFileSync(path.join(work, 'AGENTS.md'), 'PROJECT_MARKER\n');
  const repliesFile = path.join(home, 'replies.json');
  fs.writeFileSync(repliesFile, JSON.stringify([
    {
      includes: ['GOAL: mock e2e', 'AVAILABLE SKILLS', 'PROJECT_MARKER'],
      reply: 'bash\npwd\necho mock-ok\necho UPDATED_NOTE_MARKER > .harness/NOTES.md',
    },
    {
      includes: ['LAST RESULT', 'mock-ok', 'UPDATED_NOTE_MARKER'],
      excludes: ['GOAL:', 'AVAILABLE SKILLS', 'PROJECT_MARKER', 'RECENT ACTIONS'],
      reply: 'bash\necho "hello from mock" > mock-output.txt\ncat mock-output.txt',
    },
    {
      includes: ['CONTEXT COMPACT', 'LATEST LOCAL RESULT', 'hello from mock'],
      excludes: ['AVAILABLE SKILLS', 'PROJECT_MARKER'],
      reply: 'COMPACT\nHANDOFF_MARKER: next, attach mock-output.txt',
    },
    {
      includes: ['GOAL: mock e2e', 'AVAILABLE SKILLS', 'PROJECT_MARKER', 'UPDATED_NOTE_MARKER',
        'HANDOFF FROM PREVIOUS CHAT', 'HANDOFF_MARKER', 'LAST RESULT', 'hello from mock'],
      reply: 'ATTACH\n{"file":"mock-output.txt"}',
    },
    {
      includes: ['ATTACHMENT SENT: mock-output.txt'],
      excludes: ['GOAL:', 'AVAILABLE SKILLS', 'PROJECT_MARKER', 'UPDATED_NOTE_MARKER',
        'HANDOFF_MARKER', 'LAST RESULT', 'RECENT ACTIONS'],
      reply: 'DONE\nMock loop complete.\nattachment={{attachment}}\nsends={{sends}}',
    },
  ]));
  const started = Date.now();
  const res = spawnSync(process.execPath, [
    AGENT,
    '--mock',
    '--yolo',
    '--json',
    '--events',
    '--auto-compact', '2',
    '--workdir', work,
    '--max-turns', '8',
    'mock e2e',
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 240000,
    env: {
      ...process.env,
      HARNESS_HOME: home,
      HARNESS_MOCK_REPLIES: repliesFile,
      POLL_MS: '200',
      POST_GEN_GRACE_MS: '1500',
      MAX_TURN_MS: '60000',
      MAX_TOTAL_MS: '180000',
    },
  });
  const took = ((Date.now() - started) / 1000).toFixed(1);
  const out = (res.stdout || '') + '\n' + (res.stderr || '');

  check('exit code', res.status, 0);
  check('completed', /=== GOAL COMPLETE ===/.test(out), true);
  check('attached log', /attached: mock-output\.txt/.test(out), true);

  const match = String(res.stdout || '').match(/^__HARNESS_RESULT__(\{.*\})$/m);
  check('json marker', !!match, true);
  let result = null;
  if (match) {
    result = JSON.parse(match[1]);
    check('result status', result.status, 'done');
    check('result verification', result.verification && result.verification.status, 'unconfigured');
    check('summary attachment', /attachment=mock-output\.txt/.test(result.summary || ''), true);
    check('all provider sends counted', result.metrics.sends, 5);
    check('context epoch advanced', result.context.epoch, 1);
  }

  const sends = String(res.stdout || '').split('\n')
    .filter((line) => line.startsWith('__HARNESS_EVENT__'))
    .map((line) => JSON.parse(line.slice('__HARNESS_EVENT__'.length)))
    .filter((event) => event.type === 'provider.waiting')
    .map((event) => event.payload);
  check('context send order', sends.map((send) => send.contextMode).join(','), 'bootstrap,delta,bootstrap,delta');
  const deltaSends = sends.filter((send) => send.contextMode === 'delta');
  const savedBytes = deltaSends.reduce((sum, send) => sum + send.contextSavedBytes, 0);
  const deltaBytes = deltaSends.reduce((sum, send) => sum + send.promptBytes, 0);
  check('delta sends save more than half', savedBytes > deltaBytes, true);
  if (result) check('confirmed savings in result', result.context.savedBytes, savedBytes);

  const file = path.join(work, 'mock-output.txt');
  check('file exists', fs.existsSync(file), true);
  check('file contents', fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '', 'hello from mock');
  check('session saved', fs.existsSync(path.join(work, '.harness', 'session.json')), true);

  if (failures) {
    console.error('\n--- agent output ---');
    console.error(out.slice(-12000));
    process.exitCode = 1;
  } else {
    const reduction = Math.round(100 * savedBytes / (savedBytes + deltaBytes));
    console.log('E2E OK (' + took + 's) - delta prompts, auto-compact, fresh context, ATTACH, DONE');
    console.log('  Delta prompts: ' + deltaBytes + ' bytes sent, ' + savedBytes + ' bytes saved (' + reduction + '%)');
  }
} finally {
  try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
}
