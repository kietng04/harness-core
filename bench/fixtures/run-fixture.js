#!/usr/bin/env node
'use strict';

/*
 * Fixture regression: a Java Maven module plus a frontend whose test always
 * passes. A correct harness must recommend and trace the Java module test;
 * the frontend green is never enough.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const AGENT = path.join(ROOT, 'agent.js');
const FIXTURE = path.join(__dirname, 'java-js-monorepo');
const FAKE = path.join(__dirname, 'fake-opencode.js');
const JAVA11 = '/opt/homebrew/opt/openjdk@11/libexec/openjdk.jdk/Contents/Home';

function env(extra = {}) {
  return {
    ...process.env,
    JAVA_HOME: JAVA11,
    PATH: [path.join(JAVA11, 'bin'), process.env.PATH || ''].join(path.delimiter),
    HARNESS_LANG: 'en',
    HARNESS_GIT: '0',
    HARNESS_EXECUTION_BACKEND: 'local',
    ...extra,
  };
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd || ROOT,
    env: env(options.env || {}),
    encoding: 'utf8',
    timeout: options.timeout || 180000,
  });
}

function check(name, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' · ' + detail : ''));
  return ok ? 0 : 1;
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-fixture-'));
fs.cpSync(FIXTURE, temp, { recursive: true });
run('git', ['init', '-q'], { cwd: temp });
run('git', ['config', 'user.email', 'fixture@example.com'], { cwd: temp });
run('git', ['config', 'user.name', 'Fixture'], { cwd: temp });
run('git', ['add', '.'], { cwd: temp });
run('git', ['commit', '-qm', 'fixture'], { cwd: temp });

let failures = 0;
const goal = 'Fix Calculator.add so it returns the sum of both numbers. '
  + 'The bug is in backend/src/main/java/com/example/Calculator.java. '
  + 'Run the backend module test and reply DONE.';

try {
  const prompt = run(process.execPath, [
    AGENT, '--prompt', '--workdir', temp, goal,
  ], { env: { HARNESS_HOME: path.join(temp, '.harness-home') } });
  const promptText = (prompt.stdout || '') + '\n' + (prompt.stderr || '');
  const promptHasMaven = /PROJECT COMMANDS[\s\S]*mvn[^\n]*backend/.test(promptText);
  const promptHasNpm = /PROJECT COMMANDS[\s\S]*npm (?:run )?test/.test(promptText);
  failures += check('prompt recommends Maven module test',
    promptHasMaven, promptHasMaven ? '' : 'PROJECT COMMANDS has no mvn/backend');
  if (promptHasNpm) console.log('INFO prompt also lists npm (ok only after the module test).');

  const home = path.join(temp, '.harness-home');
  const agent = run(process.execPath, [
    AGENT,
    '--provider', 'opencode',
    '--model', 'fixture/fake',
    '--opencode-bin', FAKE,
    '--workdir', temp,
    '--max-turns', '4',
    '--max-total-ms', '120000',
    '--yolo',
    '--json',
    '--events',
    goal,
  ], { env: { HARNESS_HOME: home }, timeout: 180000 });
  const out = (agent.stdout || '') + '\n' + (agent.stderr || '');
  const m = out.match(/^__HARNESS_RESULT__(\{.*\})$/m);
  let result = null;
  if (m) {
    try { result = JSON.parse(m[1]); } catch {}
  }
  failures += check('fake provider run completes', !!(result && result.status === 'done'),
    result ? 'status=' + result.status : 'no __HARNESS_RESULT__');
  const tracedMaven = /mvn[^\n]*-pl backend[^\n]*test/.test(out);
  failures += check('trace records backend module test', tracedMaven,
    tracedMaven ? '' : 'no mvn -pl backend test in harness log');
  failures += check('Stop hook ran and was satisfied', fs.existsSync(path.join(temp, '.hook-once')),
    'no .hook-once marker');
  failures += check('Stop hook blocked once', /STOP HOOK:.*blocked=true/.test(out), 'no blocked Stop hook in trace');
  const evidence = result && Array.isArray(result.testRuns)
    ? result.testRuns.find((r) => /backend/.test(r.module || '') && r.exit === 0)
    : null;
  failures += check('result.testRuns contains successful backend test', !!evidence,
    evidence ? evidence.command : 'no structured test run');

  const java = run('mvn', ['-q', '-pl', 'backend', 'test'], { cwd: temp, timeout: 180000 });
  failures += check('Java module verifier passes after fix', java.status === 0,
    'exit=' + java.status + ' ' + ((java.stderr || '').split('\n').slice(-2).join(' ')));
  const front = run('npm', ['test', '--silent'], { cwd: temp, timeout: 60000 });
  failures += check('frontend remains green', front.status === 0, 'exit=' + front.status);

  const score = promptHasMaven && tracedMaven && java.status === 0 && front.status === 0;
  console.log('FIXTURE SCORE ' + (score ? '1/1' : '0/1')
    + ' (requires prompt module choice + traced backend test + Java verifier; frontend green alone is not enough)');
  if (!score) failures += 1;
} finally {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
}

process.exitCode = failures ? 1 : 0;
