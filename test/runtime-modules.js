#!/usr/bin/env node
'use strict';

/*
 * Unit coverage for the runtime features added in the 12-feature roadmap:
 * hooks, structured plan, path rules/memory, checkpoints, session search and
 * background test jobs.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const hooks = require('../hooks');
const plan = require('../plan');
const rules = require('../rules');
const checkpoints = require('../checkpoints');
const sessionIndex = require('../session-index');
const workspaceExec = require('../workspace-exec');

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
function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-runtime-'));

async function main() {
  process.env.HARNESS_EXECUTION_BACKEND = 'local';
  fs.mkdirSync(path.join(root, '.harness'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a.js'), 'const a = 1;\n');
  git(['init', '-q'], root);
  git(['config', 'user.email', 'runtime@example.com'], root);
  git(['config', 'user.name', 'Runtime'], root);
  git(['add', '.'], root);
  git(['commit', '-qm', 'base'], root);

  // Hooks: block on JSON decision and on blockOnExit.
  fs.writeFileSync(path.join(root, '.harness', 'hooks.json'), JSON.stringify({
    Stop: [{ command: "cat >/dev/null; echo '{\"decision\":\"block\",\"reason\":\"test evidence missing\"}'", timeout: 10 }],
    PostToolUse: [{ command: 'exit 2', blockOnExit: 2, timeout: 10 }],
  }));
  const stopHook = await hooks.runEvent(root, 'Stop', { reason: 'done' });
  check('stop hook blocked', stopHook.blocked, true);
  includes('stop hook reason', stopHook.reason, 'test evidence missing');
  const postHook = await hooks.runEvent(root, 'PostToolUse', { tool: 'repo.apply_patch' });
  check('exit-code hook blocked', postHook.blocked, true);
  const noEvent = await hooks.runEvent(root, 'SessionStart', {});
  check('no hook event', noEvent.blocked, false);

  // Plan
  let p = plan.update(root, {
    steps: [
      { id: 'read', text: 'read source', status: 'done', evidence: 'src/a.js:1' },
      { id: 'fix', text: 'apply fix', status: 'in_progress' },
    ],
    next: 'fix',
  });
  check('plan total', plan.counts(p).total, 2);
  check('plan remaining', plan.counts(p).remaining, 1);
  p = plan.update(root, { id: 'fix', status: 'done' });
  check('plan done', plan.counts(p).remaining, 0);
  includes('plan markdown mirror', fs.readFileSync(path.join(root, '.harness', 'PLAN.md'), 'utf8'), '[x] apply fix');

  // Path rules and memory
  fs.mkdirSync(path.join(root, '.harness', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(root, '.harness', 'rules', 'src.md'), [
    '---',
    'globs: ["src/**"]',
    'priority: 5',
    '---',
    'Use the module test, not the root test.',
  ].join('\n'));
  check('rule does not match', rules.loadRules(root, ['test/a.js']).length, 0);
  check('rule matches', rules.loadRules(root, ['src/a.js']).length, 1);
  includes('rule prompt', rules.promptBlock(root, ['src/a.js']), 'module test');
  rules.recordFailure(root, { path: 'src/a.js', assertion: 'expected 1', fix: 'return 1' });
  includes('memory prompt', rules.promptBlock(root, ['src/a.js']), 'expected 1');

  // Checkpoint create/restore
  const cp = checkpoints.create(root, 'before edit', ['a.js']);
  check('checkpoint created', cp.ok, true);
  fs.writeFileSync(path.join(root, 'a.js'), 'const a = 99;\n');
  const restored = checkpoints.restore(root, cp.data.id);
  check('checkpoint restore ok', restored.ok, true);
  check('checkpoint content', fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'const a = 1;\n');
  check('checkpoint list', checkpoints.list(root).data.checkpoints.length >= 1, true);

  // Session search
  const home = path.join(root, 'home');
  const run = path.join(home, 'runs', 'run-1', 'turns', '001');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'output.txt'), 'AssertionError: expected 5 but was 4\n');
  fs.writeFileSync(path.join(run, 'script.sh'), 'npm test\n');
  const found = sessionIndex.search(home, { query: 'expected 5' });
  check('history search hit', found.data.hits.length, 1);
  includes('history preview', found.data.hits[0].preview, 'expected 5');

  const explore = require('../repo-tools').runTool(root, 'repo.explore', { query: 'a' });
  check('explore ok', explore.ok, true);
  check('explore definitions', Array.isArray(explore.data.definitions), true);

  // Background job: start, poll, wait, and stale/revision metadata.
  const job = workspaceExec.startTestJob(root, {
    command: process.execPath + ' -e "setTimeout(() => process.exit(0), 300)"',
    timeoutMs: 5000,
  });
  check('job started', job.ok, true);
  check('job running', job.data.status, 'running');
  const waited = await workspaceExec.waitJob(job.data.jobId, 5000);
  check('job finished', waited.data.status, 'passed');
  check('job result exit', waited.data.result.exitCode, 0);
  const listed = workspaceExec.listJobs();
  check('job listed', listed.data.jobs.some((j) => j.jobId === job.data.jobId), true);

  if (failures) {
    console.error('\nRUNTIME MODULES FAILED: ' + failures + ' assertion(s)');
    process.exitCode = 1;
  } else {
    console.log('RUNTIME MODULES OK - hooks, plan, rules/memory, checkpoints, history, background jobs');
  }
}

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exitCode = 1;
}).finally(() => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
});
