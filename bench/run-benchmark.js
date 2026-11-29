#!/usr/bin/env node
'use strict';

/*
 * Run SWE-PolyBench tasks through harness-core + OpenCode.
 *
 * Examples:
 *   node bench/run-benchmark.js --validate
 *   node bench/run-benchmark.js --calibrate
 *   node bench/run-benchmark.js --phase baseline --tasks primary
 *   node bench/run-benchmark.js --phase candidate --tasks primary --resume
 *
 * Every task gets a clean checkout of the dataset base commit. The agent
 * workspace never contains the hidden test patch or the solution patch.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const bench = require('./lib/bench');

const DEFAULTS = {
  phase: 'baseline',
  model: 'opencode-go/deepseek-v4.1-flash',
  maxTurns: 15,
  maxTurnMs: 300000,
  maxTotalMs: 1800000,
  testTimeoutMs: 600000,
  tasks: 'primary',
};

function usage() {
  return [
    'Usage: node bench/run-benchmark.js [options]',
    '',
    '  --validate                 apply each solution patch + hidden tests, expect pass',
    '  --calibrate                run hidden tests on clean base (P2P environment baseline)',
    '  --phase <name>             baseline | candidate | any label (default baseline)',
    '  --tasks <selector>         primary | holdout | all | id1,id2 (default primary)',
    '  --model <provider/model>   default opencode-go/deepseek-v4.1-flash',
    '  --max-turns <n>            default 15',
    '  --max-turn-ms <n>          default 300000',
    '  --max-total-ms <n>         default 1800000',
    '  --test-timeout-ms <n>      default 600000',
    '  --resume                   reuse completed task records in the phase file',
    '  --force                    rerun completed tasks',
    '  --keep                     keep successful agent/grade workspaces',
    '  --dry-run                  print selected tasks and commands, run nothing',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = { ...DEFAULTS, resume: false, force: false, keep: false, dryRun: false, validate: false, calibrate: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--validate') opts.validate = true;
    else if (arg === '--calibrate') opts.calibrate = true;
    else if (arg === '--resume') opts.resume = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--phase') opts.phase = next();
    else if (arg === '--tasks') opts.tasks = next();
    else if (arg === '--model') opts.model = next();
    else if (arg === '--max-turns') opts.maxTurns = Number(next());
    else if (arg === '--max-turn-ms') opts.maxTurnMs = Number(next());
    else if (arg === '--max-total-ms') opts.maxTotalMs = Number(next());
    else if (arg === '--test-timeout-ms') opts.testTimeoutMs = Number(next());
    else throw new Error('unknown argument: ' + arg);
  }
  for (const key of ['maxTurns', 'maxTurnMs', 'maxTotalMs', 'testTimeoutMs']) {
    if (!Number.isFinite(opts[key]) || opts[key] <= 0) throw new Error('bad --' + key);
  }
  return opts;
}

function selectTasks(tasksDoc, selector) {
  if (selector === 'all') return tasksDoc.tasks;
  if (selector === 'primary') return tasksDoc.tasks.filter((t) => t.group === 'primary');
  if (selector === 'holdout') return tasksDoc.tasks.filter((t) => t.group === 'holdout');
  const ids = selector.split(',').map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const id of ids) {
    const task = tasksDoc.tasks.find((t) => t.id === id);
    if (!task) throw new Error('unknown task: ' + id);
    out.push(task);
  }
  return out;
}

function parseHarnessResult(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('__HARNESS_RESULT__')) continue;
    try { return JSON.parse(lines[i].slice('__HARNESS_RESULT__'.length)); } catch { return null; }
  }
  return null;
}

function checkModel(model) {
  const provider = String(model).split('/')[0];
  let res = spawnSync('opencode', ['models', provider], { encoding: 'utf8', timeout: 60000 });
  let models = String(res.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!models.includes(model)) {
    res = spawnSync('opencode', ['models'], { encoding: 'utf8', timeout: 60000 });
    models = String(res.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  if (!models.includes(model)) {
    throw new Error('model not in local catalog: ' + model + '\nAvailable:\n' + models.join('\n'));
  }
}

function sha256File(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
}

function harnessIdentity() {
  return {
    agent: sha256File(path.join(bench.ROOT, 'agent.js')),
    provider: sha256File(path.join(bench.ROOT, 'opencode-provider.js')),
    projectCommands: sha256File(path.join(bench.ROOT, 'project-commands.js')),
    node: process.version,
    opencode: (() => {
      try { return spawnSync('opencode', ['--version'], { encoding: 'utf8' }).stdout.trim(); } catch { return null; }
    })(),
  };
}

async function captureAgentPatch(task, workspace, runDir) {
  const link = path.join(workspace, 'node_modules');
  try { fs.rmSync(link, { recursive: true, force: true }); } catch {}
  await bench.git(['add', '-A'], workspace);
  const diff = await bench.git(['diff', '--cached', '--binary', '--', '.'], workspace);
  const status = await bench.git(['status', '--porcelain'], workspace);
  await bench.git(['reset', '-q'], workspace);
  const patchFile = path.join(runDir, 'agent.patch');
  bench.ensureDir(path.dirname(patchFile));
  fs.writeFileSync(patchFile, diff.stdout || '');
  fs.writeFileSync(path.join(runDir, 'git-status.txt'), status.stdout || '');
  const lines = (status.stdout || '').split(/\r?\n/).filter(Boolean);
  return {
    patch: diff.stdout || '',
    patchFile,
    files: lines.map((l) => l.slice(3)).filter(Boolean),
    bytes: Buffer.byteLength(diff.stdout || ''),
  };
}

function summarizeAgent(result, wallMs, logFile, workspace) {
  return {
    status: result ? result.status : 'no_result',
    reason: result ? result.reason || '' : 'harness did not print __HARNESS_RESULT__',
    code: result ? result.code || '' : '',
    turns: result ? result.turns : null,
    summary: result ? (result.summary || '').slice(0, 2000) : '',
    durationMs: wallMs,
    wallMs,
    promptBytes: result && result.metrics ? result.metrics.promptBytes : null,
    promptChars: result && result.metrics ? result.metrics.promptChars : null,
    sends: result && result.metrics ? result.metrics.sends : null,
    contextSavedBytes: result && result.context ? result.context.savedBytes : null,
    providerSessionID: result && result.provider ? result.provider.sessionID : null,
    testRuns: result ? (result.testRuns || []) : [],
    harnessLog: bench.relativeToRoot(logFile),
    workspace: bench.relativeToRoot(workspace),
  };
}

async function runAgentTask(task, options, runDir) {
  const workspace = path.join(runDir, 'workspace');
  await bench.cloneAt(task.repo, task.baseCommit, workspace);
  await bench.ensureNodeModules(task, workspace);
  const home = path.join(runDir, 'home');
  bench.ensureDir(home);
  const logFile = path.join(runDir, 'harness.log');
  const goal = bench.buildGoal(task);
  const args = [
    path.join(bench.ROOT, 'agent.js'),
    '--provider', 'opencode',
    '--model', options.model,
    '--workdir', workspace,
    '--max-turns', String(options.maxTurns),
    '--max-turn-ms', String(options.maxTurnMs),
    '--max-total-ms', String(options.maxTotalMs),
    '--auto-compact', '1000',
    '--yolo',
    '--json',
    '--events',
    goal,
  ];
  const env = bench.childEnv({
    HARNESS_HOME: home,
    HARNESS_PROVIDER: 'opencode',
    HARNESS_MODEL: options.model,
    HARNESS_LANG: 'en',
    HARNESS_MODE: 'yolo',
    HARNESS_GIT: '0',
    HARNESS_EXECUTION_BACKEND: 'local',
    MAX_TURNS: String(options.maxTurns),
    MAX_TURN_MS: String(options.maxTurnMs),
    MAX_TOTAL_MS: String(options.maxTotalMs),
    OPENCODE_TIMEOUT_MS: String(options.maxTurnMs),
    CHECKPOINT_EVERY: '1000',
    AUTO_COMPACT_TURNS: '1000',
  });
  const started = Date.now();
  const res = await bench.runCapture(process.execPath, args, {
    cwd: bench.ROOT,
    env,
    timeoutMs: options.maxTotalMs + 120000,
  });
  const wallMs = Date.now() - started;
  bench.ensureDir(path.dirname(logFile));
  fs.writeFileSync(logFile, [
    '# task: ' + task.id,
    '# model: ' + options.model,
    '# workspace: ' + workspace,
    '# exit: ' + (res.code == null ? '-' : res.code),
    '# timed_out: ' + res.timedOut,
    '# duration_ms: ' + wallMs,
    '',
    '--- stdout ---',
    res.stdout,
    '--- stderr ---',
    res.stderr,
  ].join('\n'));
  const result = parseHarnessResult(res.stdout);
  const patch = await captureAgentPatch(task, workspace, runDir);
  return { result, wallMs, logFile, workspace, patch, exitCode: res.code, timedOut: res.timedOut };
}

async function loadCalibration() {
  return bench.readJson(path.join(bench.BENCH, 'results', 'calibration.json'), null);
}

async function ensureCalibration(tasks, options, runDir, log) {
  let doc = await loadCalibration();
  if (!doc || doc.version !== 1) doc = { version: 1, tasks: {} };
  let changed = false;
  for (const task of tasks) {
    if (doc.tasks[task.id] && doc.tasks[task.id].status === 'ok') continue;
    log('  calibrate ' + task.id + ' ...');
    const rec = await bench.calibrateTask(task, options, runDir);
    doc.tasks[task.id] = rec;
    changed = true;
    log('    -> ' + rec.status + (rec.testCommand ? ' · ' + rec.testCommand : '')
      + (rec.error ? ' · ' + rec.error : ''));
  }
  if (changed) bench.writeJson(path.join(bench.BENCH, 'results', 'calibration.json'), doc);
  return doc;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage() + '\n');
    return;
  }
  const doc = bench.loadTasks();
  if (!doc) throw new Error('missing bench/tasks.json; run python3 bench/select-tasks.py');
  const tasks = selectTasks(doc, options.tasks);

  process.stdout.write('SWE-PolyBench Verified · ' + (doc.datasetRevision || '').slice(0, 12) + '\n');
  process.stdout.write('phase=' + options.phase + ' · model=' + options.model
    + ' · tasks=' + tasks.map((t) => t.id).join(',') + '\n');
  if (options.dryRun) {
    for (const task of tasks) {
      const cmd = bench.buildTestCommand(task);
      process.stdout.write('  ' + task.id + ' · ' + task.language + ' · ' + cmd.label + '\n');
    }
    return;
  }

  if (!options.validate && !options.calibrate) checkModel(options.model);
  const phaseFile = path.join(bench.BENCH, 'results', options.phase + '.json');
  const previous = bench.readJson(phaseFile, null);
  const results = previous && previous.version === 1 && previous.tasks ? previous.tasks : {};
  const runRoot = path.join(bench.RUNS, options.phase + '-' + new Date().toISOString().replace(/[:.]/g, '-'));
  bench.ensureDir(runRoot);
  const log = (s) => process.stdout.write(s + '\n');

  if (options.validate) {
    const out = { version: 1, model: null, startedAt: new Date().toISOString(), tasks: {} };
    for (const task of tasks) {
      log('validate solution ' + task.id + ' ...');
      const rec = await bench.validateSolution(task, options, runRoot);
      out.tasks[task.id] = rec;
      log('  -> ' + rec.status + (rec.check ? ' · f2p failed=' + rec.check.counts.f2pFailed : '')
        + (rec.error ? ' · ' + rec.error : ''));
      bench.writeJson(path.join(bench.BENCH, 'results', 'solution-validation.json'), out);
    }
    log('solution validation: ' + Object.values(out.tasks).filter((r) => r.status === 'pass').length
      + '/' + tasks.length + ' pass');
    return;
  }

  if (options.calibrate) {
    const out = { version: 1, startedAt: new Date().toISOString(), tasks: {} };
    for (const task of tasks) {
      log('calibrate ' + task.id + ' ...');
      const rec = await bench.calibrateTask(task, options, runRoot);
      out.tasks[task.id] = rec;
      log('  -> ' + rec.status + (rec.testCommand ? ' · ' + rec.testCommand : '')
        + (rec.error ? ' · ' + rec.error : ''));
      bench.writeJson(path.join(bench.BENCH, 'results', 'calibration.json'), out);
    }
    return;
  }

  const calibration = await ensureCalibration(tasks, options, runRoot, log);
  const phaseDoc = {
    version: 1,
    dataset: doc.dataset,
    datasetRevision: doc.datasetRevision,
    phase: options.phase,
    model: options.model,
    harness: harnessIdentity(),
    limits: {
      maxTurns: options.maxTurns,
      maxTurnMs: options.maxTurnMs,
      maxTotalMs: options.maxTotalMs,
      testTimeoutMs: options.testTimeoutMs,
    },
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    runRoot: bench.relativeToRoot(runRoot),
    tasks: results,
  };
  bench.writeJson(phaseFile, phaseDoc);

  let quotaStopped = false;
  for (const task of tasks) {
    if (quotaStopped) break;
    const prior = results[task.id];
    if (prior && prior.agent && !options.force && options.resume
      && ['done', 'partial', 'blocked', 'timed_out'].includes(prior.agent.status)) {
      log('skip ' + task.id + ' (already recorded)');
      continue;
    }
    const taskDir = path.join(runRoot, task.id);
    bench.ensureDir(taskDir);
    const t0 = Date.now();
    log('');
    log('=== ' + task.id + ' (' + task.language + ') · ' + task.baseCommit.slice(0, 12));
    let agent = null;
    let grade = null;
    let error = '';
    try {
      const run = await runAgentTask(task, options, taskDir);
      agent = summarizeAgent(run.result, run.wallMs, run.logFile, run.workspace);
      agent.exitCode = run.exitCode;
      agent.timedOut = run.timedOut;
      agent.patchBytes = run.patch.bytes;
      agent.patchFiles = run.patch.files.slice(0, 40);
      agent.patchFile = bench.relativeToRoot(run.patch.patchFile);
      log('  agent: ' + agent.status + (agent.code ? ' [' + agent.code + ']' : '')
        + ' · turns=' + agent.turns + ' · ' + Math.round(agent.wallMs / 1000) + 's'
        + ' · patch=' + agent.patchBytes + 'B');
      if (agent.code && /^provider_/.test(agent.code)) {
        error = agent.code + ': ' + (agent.reason || '');
      }
      const rec = calibration.tasks[task.id];
      grade = await bench.gradeTask(task, run.patch.patch, rec && rec.status === 'ok' ? rec : null, options, taskDir);
      log('  verifier: ' + grade.status
        + (grade.check ? ' · f2pFailed=' + grade.check.counts.f2pFailed
          + ' · p2pRegressions=' + grade.check.counts.p2pRegressions : '')
        + (grade.reason ? ' · ' + grade.reason : '')
        + ' · ' + Math.round((grade.durationMs || 0) / 1000) + 's');
      if (grade.check && grade.check.f2p.failed.length) {
        log('    f2p: ' + grade.check.f2p.failed.slice(0, 3).join(' | '));
      }
      if (grade.check && grade.check.p2p.regressions.length) {
        log('    p2p: ' + grade.check.p2p.regressions.slice(0, 3).join(' | '));
      }
    } catch (e) {
      error = String(e.message || e);
      log('  ERROR: ' + error);
    }

    results[task.id] = {
      task: task.id,
      group: task.group,
      language: task.language,
      repo: task.repo,
      baseCommit: task.baseCommit,
      status: grade && grade.status === 'pass' ? 'pass'
        : (error ? 'error' : (grade ? 'fail' : 'error')),
      error,
      agent,
      verifier: grade,
      calibration: calibration.tasks[task.id]
        ? {
          status: calibration.tasks[task.id].status,
          p2pFailures: Object.entries(calibration.tasks[task.id].p2p || {})
            .filter(([, v]) => v !== 'pass').map(([k]) => k).slice(0, 20),
        }
        : null,
      durationMs: Date.now() - t0,
      paths: {
        workspace: bench.relativeToRoot(path.join(taskDir, 'workspace')),
        grade: bench.relativeToRoot(path.join(taskDir, 'grade', task.id)),
        harnessLog: agent ? agent.harnessLog : null,
        testLog: grade ? bench.relativeToRoot(path.join(taskDir, 'grade', task.id + '.test.log')) : null,
        agentPatch: agent ? agent.patchFile : null,
      },
    };
    phaseDoc.updatedAt = new Date().toISOString();
    bench.writeJson(phaseFile, phaseDoc);

    if (agent && agent.code && ['provider_rate_limit', 'provider_auth', 'provider_model'].includes(agent.code)) {
      quotaStopped = true;
      log('stopping: provider/quota error; checkpoint saved at ' + bench.relativeToRoot(phaseFile));
    }
  }

  const rows = Object.values(results);
  const passed = rows.filter((r) => r.status === 'pass').length;
  log('');
  log('RESULT ' + passed + '/' + rows.length + ' pass · ' + bench.relativeToRoot(phaseFile));
  for (const r of rows) {
    log('  ' + (r.status === 'pass' ? 'PASS' : r.status.toUpperCase())
      + ' ' + r.task
      + (r.agent ? ' · turns=' + r.agent.turns + ' · ' + Math.round((r.agent.durationMs || 0) / 1000) + 's'
        + ' · prompt=' + r.agent.promptBytes + 'B' : '')
      + (r.error ? ' · ' + r.error.split('\n')[0].slice(0, 160) : ''));
  }
}

main().catch((e) => {
  process.stderr.write('FATAL: ' + (e.stack || e.message) + '\n');
  process.exitCode = 1;
});
