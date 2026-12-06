'use strict';

/*
 * Zero-Dependency OS-Level Execution Sandbox (`os-sandbox.js`)
 *
 * Enforces kernel-level filesystem write boundaries around bash commands:
 *   - macOS (`darwin`): `/usr/bin/sandbox-exec` (Apple Seatbelt)
 *   - Linux (`linux`):  `bwrap` (Bubblewrap user-namespace mount isolation)
 *
 * Modes:
 *   - `readonly`: blocks ALL filesystem writes across workspace & host (even via
 *     `python -c`, `perl`, `ruby`, compiled binaries, or nested shell scripts),
 *     allowing writes ONLY to `/dev/null`, `/dev/tty`, an ephemeral per-run
 *     scratch directory, and `.harness/{PLAN,NOTES,REVIEW}.md`.
 *   - `workspace-write` (`isolated` or `HARNESS_OS_SANDBOX=1`): allows writes
 *     ONLY inside the canonical workspace, `HARNESS_HOME`, and temp directories,
 *     while kernel-blocking writes to `.git/hooks`, `.git/config`, `.cursor`,
 *     `.harness/hooks.json`, and `$HOME/{.ssh,.aws,.gnupg}`.
 *
 * Automatically self-probes at startup and degrades gracefully when running inside
 * restricted containers where nested sandboxing is unavailable.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let cachedCap = null;

const HOST_SECRET_READ_PATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.netrc',
  '.npmrc',
  '.pypirc',
  'Library/Keychains',
  '.config/gcloud',
  '.config/gh',
];

function realOrResolved(p) {
  const abs = path.resolve(String(p || '.'));
  try { return fs.realpathSync(abs); } catch { return abs; }
}

function escapeSeatbeltString(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveHostSecretTargets(extra = []) {
  const home = os.homedir();
  const seen = new Set();
  const out = [];
  const add = (p) => {
    if (!p) return;
    const abs = path.resolve(String(p));
    const real = realOrResolved(abs);
    for (const candidate of [abs, real]) {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        out.push(candidate);
      }
    }
  };
  for (const rel of HOST_SECRET_READ_PATHS) add(path.join(home, rel));
  if (Array.isArray(extra)) {
    for (const e of extra) if (e) add(e);
  }
  return out;
}

function probeSandbox(force = false) {
  if (process.env.HARNESS_SANDBOX === '0') {
    return { available: false, backend: 'disabled', readProtect: false, networkBlock: false };
  }
  if (cachedCap && !force) return cachedCap;

  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    try {
      const r = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
        timeout: 1500,
        stdio: 'ignore',
      });
      if (r.status === 0) {
        cachedCap = { available: true, backend: 'seatbelt', bin: '/usr/bin/sandbox-exec', readProtect: true, networkBlock: true };
        return cachedCap;
      }
    } catch {}
  }

  if (process.platform === 'linux') {
    try {
      const which = spawnSync('which', ['bwrap'], { encoding: 'utf8', timeout: 1000 });
      const bin = which.status === 0 ? String(which.stdout || '').trim() : '';
      if (bin) {
        const r = spawnSync(bin, ['--ro-bind', '/', '/', '/bin/true'], { timeout: 1500, stdio: 'ignore' });
        if (r.status === 0) {
          cachedCap = { available: true, backend: 'bwrap', bin, readProtect: true, networkBlock: true };
          return cachedCap;
        }
      }
    } catch {}
  }

  if (process.platform === 'win32') {
    cachedCap = { available: false, backend: 'win32-restricted-env', readProtect: false, networkBlock: false };
    return cachedCap;
  }

  cachedCap = { available: false, backend: 'none', readProtect: false, networkBlock: false };
  return cachedCap;
}

function buildSeatbeltProfile(mode, opts = {}) {
  const workspace = realOrResolved(opts.workspace || process.cwd());
  const harnessHome = opts.harnessHome ? realOrResolved(opts.harnessHome) : '';
  const scratchDir = opts.scratchDir ? realOrResolved(opts.scratchDir) : '';

  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write*',
    '  (literal "/dev/null")',
    '  (literal "/dev/zero")',
    '  (literal "/dev/tty")',
    '  (literal "/dev/dtracehelper")',
  ];

  if (mode === 'readonly') {
    if (scratchDir) lines.push('  (subpath "' + escapeSeatbeltString(scratchDir) + '")');
    // Permit harness memory markdown updates during review runs while keeping all project files immutable
    for (const md of ['PLAN.md', 'NOTES.md', 'REVIEW.md']) {
      const mdPath = path.join(workspace, '.harness', md);
      lines.push('  (literal "' + escapeSeatbeltString(mdPath) + '")');
    }
    lines.push(')');
  } else {
    // workspace-write / isolated mode: ONLY canonical workspace, harnessHome, and private per-command scratchDir
    lines.push('  (subpath "' + escapeSeatbeltString(workspace) + '")');
    if (harnessHome) lines.push('  (subpath "' + escapeSeatbeltString(harnessHome) + '")');
    if (scratchDir) lines.push('  (subpath "' + escapeSeatbeltString(scratchDir) + '")');
    lines.push(')');

    // Explicitly re-deny critical control/hook paths inside workspace so sandboxed bash cannot hijack the harness
    const protectedSubpaths = [
      path.join(workspace, '.git', 'hooks'),
      path.join(workspace, '.cursor'),
    ];
    const protectedLiterals = [
      path.join(workspace, '.git', 'config'),
      path.join(workspace, '.harness', 'hooks.json'),
      path.join(workspace, '.harness', 'session.json'),
      path.join(workspace, '.cursorignore'),
    ];
    lines.push('(deny file-write*');
    for (const sp of protectedSubpaths) {
      lines.push('  (subpath "' + escapeSeatbeltString(sp) + '")');
    }
    for (const lit of protectedLiterals) {
      lines.push('  (literal "' + escapeSeatbeltString(lit) + '")');
    }
    lines.push(')');
  }

  // Host credential read-denial across both readonly and workspace-write/isolated modes
  if (opts.protectHostSecrets !== false) {
    const denyReadTargets = resolveHostSecretTargets(opts.extraDenyReadPaths);
    if (denyReadTargets.length) {
      lines.push('(deny file-read*');
      for (const p of denyReadTargets) {
        let isFile = false;
        try { isFile = fs.existsSync(p) && fs.lstatSync(p).isFile(); } catch {}
        if (isFile) {
          lines.push('  (literal "' + escapeSeatbeltString(p) + '")');
        } else {
          lines.push('  (subpath "' + escapeSeatbeltString(p) + '")');
          lines.push('  (literal "' + escapeSeatbeltString(p) + '")');
        }
      }
      lines.push(')');
    }
  }

  // Kernel IP network isolation (--no-network / HARNESS_NO_NETWORK=1) while keeping AF_UNIX IPC functional
  if (opts.network === false) {
    lines.push('(deny network-outbound (remote ip))');
    lines.push('(deny network-inbound (local ip))');
    lines.push('(deny network-bind (local ip))');
  }

  return lines.join('\n');
}

const WIN32_SECRET_ENV_KEYS = [
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN', 'GH_TOKEN', 'NPM_TOKEN',
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
];

function wrapCommand(bin, args, opts = {}) {
  const mode = String(opts.mode || 'yolo').toLowerCase();
  const network = opts.network === false || process.env.HARNESS_NO_NETWORK === '1' ? false : true;
  const wantSandbox = mode === 'readonly' || mode === 'isolated' || process.env.HARNESS_OS_SANDBOX === '1' || network === false;
  if (!wantSandbox) {
    return { bin, args, env: opts.env, sandboxed: false, backend: 'off', cleanup: () => {} };
  }

  const cap = probeSandbox();
  if (!cap.available) {
    if (process.platform === 'win32' && (mode === 'isolated' || mode === 'readonly')) {
      const scrubbedEnv = { ...(opts.env || process.env) };
      for (const k of WIN32_SECRET_ENV_KEYS) delete scrubbedEnv[k];
      return { bin, args, env: scrubbedEnv, sandboxed: false, backend: cap.backend, cleanup: () => {} };
    }
    return { bin, args, env: opts.env, sandboxed: false, backend: cap.backend, cleanup: () => {} };
  }

  const sandboxMode = mode === 'readonly' ? 'readonly' : 'workspace-write';
  let scratchDir = '';
  try {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-sbx-'));
  } catch {}

  const cleanup = () => {
    if (scratchDir) {
      try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch {}
      scratchDir = '';
    }
  };

  const mergedEnv = scratchDir
    ? { ...(opts.env || process.env), TMPDIR: scratchDir, TMP: scratchDir, TEMP: scratchDir }
    : (opts.env || process.env);

  if (cap.backend === 'seatbelt') {
    const profile = buildSeatbeltProfile(sandboxMode, {
      workspace: opts.workspace,
      harnessHome: opts.harnessHome,
      scratchDir,
      protectHostSecrets: opts.protectHostSecrets,
      extraDenyReadPaths: opts.extraDenyReadPaths,
      network,
    });
    return {
      bin: cap.bin,
      args: ['-p', profile, bin, ...args],
      env: mergedEnv,
      sandboxed: true,
      backend: 'seatbelt',
      mode: sandboxMode,
      network,
      cleanup,
    };
  }

  if (cap.backend === 'bwrap') {
    const workspace = realOrResolved(opts.workspace || process.cwd());
    const harnessHome = opts.harnessHome ? realOrResolved(opts.harnessHome) : '';
    const bwrapArgs = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp'];
    if (network === false) bwrapArgs.push('--unshare-net');
    if (scratchDir) bwrapArgs.push('--bind', scratchDir, scratchDir);
    if (sandboxMode === 'readonly') {
      for (const md of ['PLAN.md', 'NOTES.md', 'REVIEW.md']) {
        const mdPath = path.join(workspace, '.harness', md);
        if (fs.existsSync(mdPath)) bwrapArgs.push('--bind', mdPath, mdPath);
      }
    } else if (sandboxMode === 'workspace-write') {
      bwrapArgs.push('--bind', workspace, workspace);
      if (harnessHome && fs.existsSync(harnessHome)) {
        bwrapArgs.push('--bind', harnessHome, harnessHome);
      }
      for (const roRel of [
        path.join('.git', 'hooks'),
        path.join('.git', 'config'),
        '.cursor',
        path.join('.harness', 'hooks.json'),
        path.join('.harness', 'session.json'),
        '.cursorignore',
      ]) {
        const p = path.join(workspace, roRel);
        if (fs.existsSync(p)) bwrapArgs.push('--ro-bind', p, p);
      }
    }
    if (opts.protectHostSecrets !== false) {
      for (const sp of resolveHostSecretTargets(opts.extraDenyReadPaths)) {
        try {
          if (!fs.existsSync(sp)) continue;
          const st = fs.lstatSync(sp);
          if (st.isDirectory()) bwrapArgs.push('--tmpfs', sp);
          else if (st.isFile()) bwrapArgs.push('--ro-bind', '/dev/null', sp);
        } catch {}
      }
    }
    bwrapArgs.push('--', bin, ...args);
    return {
      bin: cap.bin,
      args: bwrapArgs,
      env: mergedEnv,
      sandboxed: true,
      backend: 'bwrap',
      mode: sandboxMode,
      network,
      cleanup,
    };
  }

  cleanup();
  return { bin, args, env: opts.env, sandboxed: false, backend: 'none', cleanup: () => {} };
}

module.exports = {
  HOST_SECRET_READ_PATHS,
  probeSandbox,
  buildSeatbeltProfile,
  wrapCommand,
};
