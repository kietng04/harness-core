#!/usr/bin/env node
'use strict';

/*
 * PR1/PR2/PR3 regression: workspace test runner, diagnostics parsing and
 * unified-diff apply/rollback. Uses only node/git, no Maven or network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const tools = require('../repo-tools');
const exec = require('../workspace-exec');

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-exec-'));
function git(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

async function main() {
  process.env.HARNESS_EXECUTION_BACKEND = 'local';
  fs.writeFileSync(path.join(root, 'a.js'), 'const a = 1;\n');
  git(['init', '-q'], root);
  git(['config', 'user.email', 'exec@example.com'], root);
  git(['config', 'user.name', 'Exec'], root);
  git(['add', '.'], root);
  git(['commit', '-qm', 'base'], root);

  const diag = exec.parseDiagnostics(root, [
    'src/a.java:[12,4] cannot find symbol',
    'src/b.ts(3,9): error TS2322: Type string is not assignable to number',
    'src/c.js:7:2: error: Unexpected token',
  ].join('\n'));
  check('diagnostics count', diag.length, 3);
  check('java diagnostic', diag[0].file, 'src/a.java');
  check('java line', diag[0].line, 12);
  check('ts diagnostic', diag[1].file, 'src/b.ts');
  includes('ts message', diag[1].message, 'not assignable');
  check('generic diagnostic', diag[2].file, 'src/c.js');

  const failureLines = exec.parseTestFailures([
    'not ok 12 Math adds numbers',
    '[ERROR] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0',
    'java.lang.AssertionError: expected:<5> but was:<-1>',
  ].join('\n'));
  includes('test failure not ok', failureLines.join('\n'), 'not ok 12');
  includes('test failure assertion', failureLines.join('\n'), 'AssertionError');

  // Custom test command: a failing assertion must be reported as failed.
  const testFail = await tools.runToolAsync(root, 'workspace.test', {
    command: process.execPath + ' -e "console.error(\'AssertionError: expected 5\'); process.exit(1)"',
    timeoutMs: 5000,
  });
  check('workspace.test ok', testFail.ok, true);
  check('workspace.test failed', testFail.data.status, 'failed');
  includes('workspace.test failures', JSON.stringify(testFail.data.failures), 'AssertionError');

  const diagTool = await tools.runToolAsync(root, 'workspace.diagnostics', {
    command: 'echo "src/a.js:2:3: error: broken"',
    timeoutMs: 5000,
  });
  check('diagnostics tool ok', diagTool.ok, true);
  check('diagnostics tool status', diagTool.data.status, 'errors');
  check('diagnostics tool parsed', diagTool.data.diagnostics[0].file, 'src/a.js');

  const located = tools.runTool(root, 'repo.locate', {
    stack: 'Error: boom\n    at a (src/a.js:1:1)\n    at b (src/a.js:2:1)',
  });
  check('locate stack ok', located.ok, true);
  check('locate stack path', located.data.stack[0].path, 'src/a.js');
  check('locate stack line', located.data.stack[0].line, 1);

  // Unified diff apply + rollback.
  const diff = [
    'diff --git a/a.js b/a.js',
    '--- a/a.js',
    '+++ b/a.js',
    '@@ -1 +1 @@',
    '-const a = 1;',
    '+const a = 2;',
    '',
  ].join('\n');
  const applied = tools.runTool(root, 'repo.apply_patch', { format: 'unified', diff });
  check('unified apply ok', applied.ok, true);
  check('unified content', fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'const a = 2;\n');
  check('unified journal', /\.harness\/journal\/patch-/.test(applied.data.journal || ''), true);
  const rolled = tools.runTool(root, 'repo.rollback', { journal: applied.data.journal });
  check('unified rollback ok', rolled.ok, true);
  check('unified rollback content', fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'const a = 1;\n');

  const fix = await tools.runToolAsync(root, 'repo.fix_verify', {
    changes: [{ path: 'a.js', find: 'const a = 1;', replace: 'const a = 9;' }],
    diagnostics: false,
    test: true,
    testCommand: process.execPath + ' -e "process.exit(require(\'fs\').readFileSync(\'a.js\',\'utf8\').includes(\'const a = 9\') ? 0 : 1)"',
    timeoutMs: 5000,
  });
  check('fix_verify ok', fix.ok, true);
  check('fix_verify status', fix.data.status, 'passed');
  check('fix_verify applied', fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'const a = 9;\n');
  check('fix_verify test status', fix.data.test.status, 'passed');
  tools.runTool(root, 'repo.rollback', { journal: fix.data.patch.journal });

  // Create a file with unified diff, then rollback should remove it.
  const createDiff = [
    'diff --git a/new.js b/new.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/new.js',
    '@@ -0,0 +1 @@',
    '+module.exports = 1;',
    '',
  ].join('\n');
  const created = tools.runTool(root, 'repo.apply_patch', { format: 'unified', diff: createDiff });
  check('unified create ok', created.ok, true);
  check('unified create exists', fs.existsSync(path.join(root, 'new.js')), true);
  const rollbackCreate = tools.runTool(root, 'repo.rollback', { journal: created.data.journal });
  check('unified create rollback', rollbackCreate.ok, true);
  check('unified create removed', fs.existsSync(path.join(root, 'new.js')), false);

  if (failures) {
    console.error('\nWORKSPACE EXEC FAILED: ' + failures + ' assertion(s)');
    process.exitCode = 1;
  } else {
    console.log('WORKSPACE EXEC OK - test failures, diagnostics, unified diff apply/rollback');
  }
}

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exitCode = 1;
}).finally(() => {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
});
