/**
 * Verification manifest & independent review helpers for harness-core (v9).
 * Parameterized with zero dependency on agent.js (no circular requires).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(value).sort()
    .map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function fileDigest(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return 'not-a-file';
    return sha256(fs.readFileSync(abs));
  } catch {
    return 'missing';
  }
}

function fileStatDigest(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return 'not-a-file';
    return [st.size, Math.floor(st.mtimeMs), st.ino].join(':');
  } catch {
    return 'missing';
  }
}

function defaultMakeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function loadVerificationSpec(file, opts = {}) {
  if (!file) return null;
  const makeError = opts.makeError || defaultMakeError;
  const invalidVerify = (msg) => makeError('verification_invalid', msg);
  const absFile = path.resolve(file);
  let raw;
  try {
    raw = fs.readFileSync(absFile, 'utf8');
  } catch (e) {
    throw makeError('verification_unavailable', 'Cannot read --verify manifest ' + absFile + ': ' + e.message);
  }
  let spec;
  try {
    spec = JSON.parse(raw);
  } catch (e) {
    throw invalidVerify('--verify manifest is not valid JSON: ' + e.message);
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw invalidVerify('--verify manifest must contain an object.');
  }
  if (spec.version !== 1) throw invalidVerify('--verify manifest version must be 1.');

  let workspace;
  try {
    workspace = fs.realpathSync(opts.workdir || process.cwd());
  } catch (e) {
    throw makeError('bad_workdir', 'Cannot resolve workspace: ' + e.message);
  }

  const inputPaths = Array.isArray(spec.inputPaths) ? spec.inputPaths : [];
  if (!inputPaths.length) throw invalidVerify('inputPaths must list at least one workspace file.');
  if (inputPaths.length > 200) throw invalidVerify('too many inputPaths (max 200).');
  const seenInputs = new Set();
  const normalizedInputs = [];
  for (const p of inputPaths) {
    if (typeof p !== 'string' || !p.trim()) throw invalidVerify('inputPaths entries must be non-empty strings.');
    if (path.isAbsolute(p)) throw invalidVerify('inputPaths must be relative to the workspace: ' + p);
    const rel = path.normalize(p);
    if (rel === '..' || rel.startsWith('..' + path.sep)) {
      throw invalidVerify('inputPath escapes the workspace: ' + p);
    }
    if (rel === '.harness' || rel.startsWith('.harness' + path.sep)) {
      throw invalidVerify('inputPaths must not include .harness: ' + p);
    }
    if (seenInputs.has(rel)) throw invalidVerify('duplicate inputPath: ' + rel);
    seenInputs.add(rel);
    const abs = path.resolve(workspace, rel);
    if (!isInside(workspace, abs)) throw invalidVerify('inputPath escapes the workspace: ' + p);
    let real = abs;
    try { real = fs.realpathSync(abs); } catch {}
    if (!isInside(workspace, real)) {
      throw invalidVerify('inputPath resolves outside the workspace: ' + p);
    }
    normalizedInputs.push(rel);
  }

  const checks = Array.isArray(spec.checks) ? spec.checks : [];
  if (!checks.length) throw invalidVerify('checks must not be empty.');
  if (checks.length > 20) throw invalidVerify('too many checks (max 20).');
  const ids = new Set();
  const normChecks = [];
  for (const c of checks) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw invalidVerify('each check must be an object.');
    const id = String(c.id || '').trim();
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) {
      throw invalidVerify('check id must match [A-Za-z0-9._-]+: ' + JSON.stringify(c.id));
    }
    if (ids.has(id)) throw invalidVerify('duplicate check id: ' + id);
    ids.add(id);

    const command = String(c.command || '');
    if (!command || !path.isAbsolute(command)) {
      throw invalidVerify('check ' + id + ': command must be an absolute path.');
    }
    let st;
    try { st = fs.statSync(command); } catch {
      throw makeError('verification_unavailable', 'check ' + id + ': command not found: ' + command);
    }
    if (!st.isFile()) throw invalidVerify('check ' + id + ': command is not a file: ' + command);
    try { fs.accessSync(command, fs.constants.X_OK); } catch {
      throw makeError('verification_unavailable', 'check ' + id + ': command is not executable: ' + command);
    }

    if (c.args != null && !Array.isArray(c.args)) {
      throw invalidVerify('check ' + id + ': args must be an array.');
    }
    const args = (c.args || []).map((a) => String(a));
    const timeoutMs = c.timeoutMs == null ? 30000 : Number(c.timeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 120000) {
      throw invalidVerify('check ' + id + ': timeoutMs must be between 100 and 120000.');
    }
    normChecks.push({ id, command, args, timeoutMs: Math.floor(timeoutMs) });
  }

  const toolFiles = [];
  const addTool = (f) => {
    if (!f || !path.isAbsolute(f)) return;
    try { if (!fs.statSync(f).isFile()) return; } catch { return; }
    if (!toolFiles.includes(f)) toolFiles.push(f);
  };
  for (const c of normChecks) {
    addTool(c.command);
    for (const a of c.args) addTool(a);
  }

  return {
    path: absFile,
    hash: sha256(canonicalJson({ version: 1, inputPaths: normalizedInputs, checks: normChecks })
      + '\n' + toolFiles.map((f) => f + ':' + fileStatDigest(f)).join('\n')),
    workspace,
    inputPaths: normalizedInputs,
    checks: normChecks,
    toolFiles,
  };
}

function fingerprintVerification(spec) {
  const parts = [];
  for (const rel of spec.inputPaths) {
    parts.push('input:' + rel + ':' + fileDigest(path.resolve(spec.workspace, rel)));
  }
  for (const f of spec.toolFiles) parts.push('tool:' + f + ':' + fileStatDigest(f));
  return sha256(parts.join('\n'));
}

async function runVerificationCheck(check, attempt, opts = {}) {
  const started = Date.now();
  const workdir = opts.workdir || process.cwd();
  const killTree = opts.killTree || ((pid) => { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} } });
  let timedOut = false;
  let result;
  try {
    result = await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let done = false;
      let timer = null;
      let closeGrace = null;
      const finish = (value) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (closeGrace) clearTimeout(closeGrace);
        resolve(value);
      };
      let child;
      try {
        child = spawn(check.command, check.args, {
          cwd: workdir,
          shell: false,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
            HOME: process.env.HOME || os.homedir(),
            TMPDIR: os.tmpdir(),
            LANG: 'C',
            LC_ALL: 'C',
          },
        });
      } catch (e) {
        finish({ status: 'unavailable', exitCode: null, output: 'spawn failed: ' + e.message });
        return;
      }
      const append = (current, chunk) => (current + chunk.toString('utf8')).slice(-8000);
      child.stdout.on('data', (b) => { stdout = append(stdout, b); });
      child.stderr.on('data', (b) => { stderr = append(stderr, b); });
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
        closeGrace = setTimeout(() => {
          finish({
            status: 'timed_out',
            exitCode: null,
            signal: 'SIGKILL',
            output: (stdout + '\n' + stderr).trim(),
          });
        }, 250);
      }, check.timeoutMs);
      child.on('error', (e) => {
        finish({ status: 'unavailable', exitCode: null, output: 'spawn error: ' + e.message });
      });
      child.on('close', (code, signal) => {
        finish({
          status: timedOut ? 'timed_out' : (code === 0 ? 'passed' : 'failed'),
          exitCode: timedOut ? null : (code == null ? 1 : code),
          signal: signal || null,
          output: (stdout + '\n' + stderr).trim(),
        });
      });
    });
  } catch (e) {
    result = { status: 'unavailable', exitCode: null, output: e.message };
  }
  const durationMs = Date.now() - started;
  let artifactRef = null;
  if (opts.runDir) {
    try {
      const dir = path.join(opts.runDir, 'verify');
      fs.mkdirSync(dir, { recursive: true });
      const outPath = path.join(dir, check.id + '-' + String(attempt).padStart(3, '0') + '.txt');
      fs.writeFileSync(outPath, [
        '# check: ' + check.id,
        '# command: ' + check.command + (check.args.length ? ' ' + check.args.join(' ') : ''),
        '# status: ' + result.status,
        '# exit: ' + (result.exitCode == null ? '-' : result.exitCode),
        '# duration: ' + durationMs + 'ms',
        '',
        result.output || '',
      ].join('\n'));
      artifactRef = path.relative(opts.runDir, outPath).split(path.sep).join('/');
    } catch {}
  }
  const out = String(result.output || '');
  const clamped = out.length > 2000 ? ('...[truncated ' + (out.length - 2000) + ' chars]...\n' + out.slice(-2000)) : out;
  return {
    id: check.id,
    status: result.status,
    exitCode: result.exitCode,
    durationMs,
    signal: result.signal || null,
    output: clamped,
    artifactRef,
  };
}

function verificationIssues(ver) {
  return (ver && Array.isArray(ver.checks) ? ver.checks : [])
    .filter((c) => c.status !== 'passed')
    .map((c) => {
      const out = String(c.output || '').split('\n').slice(-8).join('\n');
      return '- ' + c.id + ': ' + c.status
        + (c.exitCode != null ? ' (exit ' + c.exitCode + ')' : '')
        + (out ? '\n' + out : '');
    })
    .join('\n');
}

function cleanProgressText(text, maxLen = 200) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function parseReviewReply(text, expectedRevision, progressText = cleanProgressText) {
  const raw = String(text || '').trim();
  const first = raw.split('\n')[0].trim();
  if (!/^REVIEW(?![\w=])/i.test(first)) {
    return { status: 'invalid', reason: 'missing REVIEW marker', findings: [], verdict: '' };
  }
  let obj;
  try {
    obj = JSON.parse(raw.slice(first.length).trim());
  } catch (e) {
    return { status: 'invalid', reason: 'review JSON is invalid: ' + e.message, findings: [], verdict: '' };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { status: 'invalid', reason: 'review must be a JSON object', findings: [], verdict: '' };
  }
  const verdict = String(obj.verdict || '');
  if (!['ok', 'findings'].includes(verdict)) {
    return { status: 'invalid', reason: 'review verdict must be ok or findings', findings: [], verdict };
  }
  const revision = String(obj.revision || '');
  if (!revision || revision !== expectedRevision) {
    return {
      status: 'invalid',
      reason: 'review revision mismatch (expected ' + expectedRevision + ', got ' + (revision || 'none') + ')',
      findings: [],
      verdict,
      revision,
    };
  }
  const findings = (Array.isArray(obj.findings) ? obj.findings : []).slice(0, 20)
    .map((f) => ({
      issue: progressText(f && f.issue, 300),
      affectedCriteria: progressText(f && f.affectedCriteria, 200),
      evidence: progressText(f && f.evidence, 300),
      severity: progressText(f && f.severity, 40),
    }))
    .filter((f) => f.issue);
  if (verdict === 'findings' && !findings.length) {
    return { status: 'invalid', reason: 'verdict findings without findings[]', findings: [], verdict };
  }
  if (verdict === 'ok' && findings.length) {
    return { status: 'invalid', reason: 'verdict ok with findings[]', findings: [], verdict };
  }
  return {
    status: 'reviewed',
    verdict,
    findings,
    revision,
    evidenceRef: progressText(obj.evidenceRef, 200),
  };
}

function extractReviewDecision(text, expectedRevision, reviewMode = 'optional') {
  const parsed = parseReviewReply(text, expectedRevision);
  const allowDone = parsed.status === 'reviewed'
    ? parsed.verdict === 'ok'
    : reviewMode !== 'required';
  return { ...parsed, allowDone };
}

function formatReviewFindings(review) {
  return (review && Array.isArray(review.findings) ? review.findings : []).map((f, i) => [
    (i + 1) + '. ' + f.issue,
    f.affectedCriteria ? '   criteria: ' + f.affectedCriteria : '',
    f.evidence ? '   evidence: ' + f.evidence : '',
  ].filter(Boolean).join('\n')).join('\n');
}

module.exports = {
  sha256,
  canonicalJson,
  isInside,
  fileDigest,
  fileStatDigest,
  loadVerificationSpec,
  fingerprintVerification,
  runVerificationCheck,
  verificationIssues,
  parseReviewReply,
  extractReviewDecision,
  formatReviewFindings,
};
