#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const AGENT = path.join(ROOT, 'agent.js');
const FAKE = path.join(ROOT, 'bench', 'fixtures', 'fake-subagent-opencode.js');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-subagent-test-'));

function git(args) {
  return spawnSync('git', args, { cwd: temp, encoding: 'utf8' });
}

let failures = 0;
function check(name, actual, expected) {
  if (actual !== expected) {
    failures++;
    console.error('FAIL ' + name + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}
function includes(name, haystack, needle) {
  check(name, String(haystack || '').includes(needle), true);
}

try {
  fs.mkdirSync(path.join(temp, 'backend', 'src'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'backend', 'src', 'Calculator.java'), 'class Calculator {}\n');
  git(['init', '-q']);
  git(['config', 'user.email', 'sub@example.com']);
  git(['config', 'user.name', 'Sub']);
  git(['add', '.']);
  git(['commit', '-qm', 'base']);

  const home = path.join(temp, 'home');
  const res = spawnSync(process.execPath, [
    AGENT,
    '--provider', 'opencode',
    '--model', 'fixture/subagent',
    '--opencode-bin', FAKE,
    '--workdir', temp,
    '--max-turns', '4',
    '--max-total-ms', '60000',
    '--yolo',
    '--json',
    '--no-attach',
    'delegate the exploration',
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      HARNESS_HOME: home,
      HARNESS_EXECUTION_BACKEND: 'local',
      HARNESS_LANG: 'en',
      HARNESS_GIT: '0',
    },
  });
  const out = (res.stdout || '') + '\n' + (res.stderr || '');
  const m = out.match(/^__HARNESS_RESULT__(\{.*\})$/m);
  const result = m ? JSON.parse(m[1]) : null;
  check('parent exit', res.status, 0);
  check('parent done', result && result.status, 'done');
  const toolFiles = [];
  const runsDir = path.join(home, 'runs');
  try {
    for (const run of fs.readdirSync(runsDir)) {
      const turns = path.join(runsDir, run, 'turns');
      for (const turn of fs.readdirSync(turns)) {
        const p = path.join(turns, turn, 'tool-result.json');
        if (fs.existsSync(p)) toolFiles.push(p);
      }
    }
  } catch {}
  const toolText = toolFiles.map((p) => fs.readFileSync(p, 'utf8')).join('\n');
  includes('subagent report returned', toolText, 'SUBAGENT_REPORT');
  includes('subagent result shape', toolText, '"subagent"');
  includes('subagent role', toolText, 'explore');
  includes('subagent snapshot removed flag', toolText, 'snapshotRemoved');
  check('subagent does not expose deleted path', /"workspace"\s*:\s*"\/var\/folders/.test(toolText), false);

  const subagents = require('../subagents');
  const stale = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-subagent-stale-'));
  const old = new Date(Date.now() - 7 * 3600 * 1000);
  fs.utimesSync(stale, old, old);
  const pruned = subagents.prune(temp, { maxAgeMs: 60000 });
  check('stale snapshot pruned', pruned.removed, 1);
  check('stale snapshot removed', fs.existsSync(stale), false);

  if (failures) {
    console.error('TOOL RESULT:\n' + toolText.slice(-4000));
    console.error(out.slice(-6000));
    console.error('\nSUBAGENT FAILED: ' + failures + ' assertion(s)');
    process.exitCode = 1;
  } else {
    console.log('SUBAGENT OK - provider-backed child session, isolated worktree, report returned');
  }
} finally {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
}
