#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const AGENT = path.join(ROOT, 'agent.js');
const FAKE = path.join(ROOT, 'bench', 'fixtures', 'fake-fallback-opencode.js');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-fallback-'));
const home = path.join(temp, 'home');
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
  const res = spawnSync(process.execPath, [
    AGENT,
    '--provider', 'opencode',
    '--model', 'fixture/bad',
    '--opencode-bin', FAKE,
    '--workdir', temp,
    '--max-turns', '3',
    '--max-total-ms', '30000',
    '--yolo',
    '--json',
    'simple goal',
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      HARNESS_HOME: home,
      HARNESS_EXECUTION_BACKEND: 'local',
      HARNESS_FALLBACK_MODELS: 'fixture/good',
      HARNESS_LANG: 'en',
    },
  });
  const out = (res.stdout || '') + '\n' + (res.stderr || '');
  const m = out.match(/^__HARNESS_RESULT__(\{.*\})$/m);
  const result = m ? JSON.parse(m[1]) : null;
  check('fallback exit', res.status, 0);
  check('fallback done', result && result.status, 'done');
  check('fallback model', result && result.provider && result.provider.model, 'fixture/good');
  includes('fallback log', out, 'PROVIDER FALLBACK');

  if (failures) {
    console.error(out.slice(-5000));
    console.error('\nFALLBACK FAILED: ' + failures + ' assertion(s)');
    process.exitCode = 1;
  } else {
    console.log('FALLBACK OK - rate limit switched to the configured model and completed');
  }
} finally {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
}
