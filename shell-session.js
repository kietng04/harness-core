'use strict';

/*
 * Warm Persistent Bash Session (`shell-session.js`)
 *
 * Keeps a single `/bin/bash --noprofile --norc` child alive across commands,
 * preserving working directory (`cd`), exported env vars, shell functions,
 * and virtualenvs while eliminating per-command fork+exec+rc startup cost.
 *
 * Uses a unique per-command cryptographic sentinel marker on stdout/stderr so
 * exit code, bounded output, live line streaming, and hard timeouts (with clean
 * process-group kill & transparent respawn) behave identically to one-shot runs.
 */

const crypto = require('crypto');
const { spawn } = require('child_process');
const osSandbox = require('./os-sandbox');

class PersistentShell {
  constructor(cwd, opts = {}) {
    this.cwd = cwd || process.cwd();
    this.env = opts.env || process.env;
    this.shellBin = opts.shellBin || '/bin/bash';
    this.sandboxMode = opts.sandboxMode || process.env.HARNESS_MODE || 'yolo';
    this.noNetwork = !!opts.noNetwork;
    this.harnessHome = opts.harnessHome || process.env.HARNESS_HOME || '';
    this.extraDenyReadPaths = opts.extraDenyReadPaths || null;
    this.sandboxed = false;
    this.sandboxBackend = 'off';
    this._sandboxCleanup = null;
    this.child = null;
    this.queue = Promise.resolve();
    this.runs = 0;
    this.respawns = 0;
    this.closed = false;
    this.activeJob = null;
  }

  _spawn() {
    if (this.closed) throw new Error('PersistentShell is closed');
    if (this.child && !this.child.killed && this.child.exitCode === null) return this.child;
    if (this._sandboxCleanup) {
      try { this._sandboxCleanup(); } catch {}
      this._sandboxCleanup = null;
    }
    const args = this.shellBin.endsWith('bash') ? ['--noprofile', '--norc'] : [];
    const wrapped = osSandbox.wrapCommand(this.shellBin, args, {
      mode: this.sandboxMode,
      network: this.noNetwork ? false : (process.env.HARNESS_NO_NETWORK === '1' ? false : true),
      workspace: this.cwd,
      harnessHome: this.harnessHome,
      extraDenyReadPaths: this.extraDenyReadPaths,
      env: this.env,
    });
    this.sandboxed = !!wrapped.sandboxed;
    this.sandboxBackend = wrapped.backend || 'off';
    this._sandboxCleanup = wrapped.cleanup;
    const child = spawn(wrapped.bin, wrapped.args, {
      cwd: this.cwd,
      env: wrapped.env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.respawns++;
    if (child.stdin) child.stdin.on('error', () => {});
    if (this.shellBin.endsWith('bash')) {
      try { child.stdin.write('set -o pipefail\n'); } catch {}
    }

    const onChunk = (buf, isErr) => {
      if (this.child !== child) return;
      const job = this.activeJob;
      if (!job) return;
      job.handleData(buf, isErr);
    };
    child.stdout.on('data', (b) => onChunk(b, false));
    child.stderr.on('data', (b) => onChunk(b, true));
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      if (this._sandboxCleanup) { try { this._sandboxCleanup(); } catch {} this._sandboxCleanup = null; }
      const job = this.activeJob;
      if (job) job.handleExit(code, signal);
    });
    child.on('error', (err) => {
      if (this.child !== child) return;
      this.child = null;
      if (this._sandboxCleanup) { try { this._sandboxCleanup(); } catch {} this._sandboxCleanup = null; }
      const job = this.activeJob;
      if (job) job.handleError(err);
    });
    return child;
  }

  _killChildGroup() {
    const c = this.child;
    this.child = null;
    this.activeJob = null;
    if (this._sandboxCleanup) {
      try { this._sandboxCleanup(); } catch {}
      this._sandboxCleanup = null;
    }
    if (!c) return;
    try {
      if (process.platform === 'win32') c.kill('SIGKILL');
      else process.kill(-c.pid, 'SIGKILL');
    } catch {
      try { c.kill('SIGKILL'); } catch {}
    }
  }

  warmup() {
    this._spawn();
    return this.exec('true', { timeoutMs: 3000 });
  }

  exec(script, opts = {}) {
    const run = () => this._execOnce(script, opts);
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  _execOnce(script, opts = {}) {
    if (this.closed) return Promise.resolve({ exit: 1, output: 'PersistentShell closed', durationMs: 0, bytes: 0 });
    const started = Date.now();
    const timeoutMs = Math.max(200, Number(opts.timeoutMs) || 300000);
    const maxBytes = Math.max(1024, Number(opts.maxBytes) || 512 * 1024);
    const onLine = typeof opts.onLine === 'function' ? opts.onLine : null;
    const id = crypto.randomBytes(6).toString('hex');
    const markerPrefix = '__HCS_' + id + '_';
    const markerRe = new RegExp(markerPrefix + '(-?\\d+)__\\r?\\n?');

    return new Promise((resolve) => {
      let child;
      try {
        child = this._spawn();
      } catch (e) {
        resolve({ exit: 1, output: 'SPAWN ERROR: ' + e.message, durationMs: Date.now() - started, bytes: 0 });
        return;
      }

      let settled = false;
      let stdoutBuf = '';
      let outText = '';
      let bytes = 0;
      let liveBuf = '';
      let timedOut = false;

      const finish = (exit, signal = null, extraErr = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.activeJob === job) this.activeJob = null;
        if (liveBuf && onLine) {
          try { onLine(liveBuf); } catch {}
        }
        this.runs++;
        const finalOut = (extraErr ? (outText + (outText && !outText.endsWith('\n') ? '\n' : '') + extraErr) : outText)
          .slice(0, maxBytes);
        resolve({
          exit,
          signal,
          timedOut,
          output: finalOut,
          bytes,
          durationMs: Date.now() - started,
          persistent: true,
        });
      };

      const appendOutput = (str) => {
        if (!str) return;
        bytes += Buffer.byteLength(str);
        const combined = outText + str;
        if (combined.length <= maxBytes) {
          outText = combined;
        } else {
          const headSize = Math.floor(maxBytes * 0.25);
          const tailSize = Math.max(256, maxBytes - headSize - 24);
          outText = combined.slice(0, headSize) + '\n…[output truncated]…\n' + combined.slice(-tailSize);
        }
        if (onLine) {
          liveBuf += str.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
          let nl;
          while ((nl = liveBuf.indexOf('\n')) >= 0) {
            const line = liveBuf.slice(0, nl);
            liveBuf = liveBuf.slice(nl + 1);
            try { onLine(line); } catch {}
          }
        }
      };

      const job = {
        handleData: (buf, isErr) => {
          if (settled) return;
          const s = buf.toString('utf8');
          if (isErr) {
            appendOutput(s);
            return;
          }
          stdoutBuf += s;
          const m = markerRe.exec(stdoutBuf);
          if (m) {
            const before = stdoutBuf.slice(0, m.index);
            appendOutput(before);
            stdoutBuf = stdoutBuf.slice(m.index + m[0].length);
            finish(Number(m[1]), null);
            return;
          }
          // Hold back up to markerPrefix.length + 12 bytes in case marker spans chunks
          const hold = markerPrefix.length + 14;
          if (stdoutBuf.length > hold) {
            const flush = stdoutBuf.slice(0, stdoutBuf.length - hold);
            stdoutBuf = stdoutBuf.slice(stdoutBuf.length - hold);
            appendOutput(flush);
          }
        },
        handleExit: (code, signal) => {
          if (settled) return;
          if (stdoutBuf) { appendOutput(stdoutBuf); stdoutBuf = ''; }
          const exit = timedOut ? 124 : (signal ? 124 : (code == null ? 1 : code));
          finish(exit, signal || (timedOut ? 'SIGKILL' : null));
        },
        handleError: (err) => {
          if (settled) return;
          finish(1, null, 'SHELL ERROR: ' + err.message);
        },
      };

      this.activeJob = job;

      const timer = setTimeout(() => {
        timedOut = true;
        this._killChildGroup();
        finish(124, 'SIGKILL', 'SCRIPT TIMEOUT after ' + timeoutMs + 'ms');
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const body = String(script || '').replace(/\r\n?/g, '\n');
      const payload = body + '\n__hcs_rc=$?\nprintf "\\n' + markerPrefix + '%d__\\n" "$__hcs_rc"\n';
      try {
        child.stdin.write(payload);
      } catch (e) {
        finish(1, null, 'SHELL WRITE ERROR: ' + e.message);
      }
    });
  }

  get pid() {
    return this.child ? this.child.pid : null;
  }

  stats() {
    return {
      cwd: this.cwd,
      pid: this.pid,
      alive: !!(this.child && !this.child.killed && this.child.exitCode === null),
      runs: this.runs,
      respawns: this.respawns,
      closed: this.closed,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this._killChildGroup();
  }
}

module.exports = { PersistentShell };
