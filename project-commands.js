'use strict';

/*
 * Discover the test commands a repository actually uses.
 *
 * The old detector looked only for the nearest package.json and therefore
 * suggested `npm run test` for Java modules that also ship a package.json.
 * This module is language- and module-aware:
 *   - Maven modules from <modules>, with `-pl <module> -am test`
 *   - Gradle includes, with `:module:test`
 *   - npm scripts and npm workspaces, with `--prefix <dir> test`
 *   - Make, Cargo, Go and pytest fallbacks
 *
 * Commands are ordered by evidence: files mentioned in the goal, files changed
 * in the workspace, and the repository's dominant language.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SOURCE_RE = /\.(java|kt|kts|js|mjs|cjs|ts|tsx|jsx|py|go|rs|rb|php|cs|scala|sh|html|css|scss|vue|svelte)$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', 'target', 'build', 'dist', 'out', '.harness', '.gradle']);

function readText(file, max = 300000) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > max) return '';
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function findProjectRoot(workdir) {
  let dir = path.resolve(workdir);
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(workdir);
}

function findUp(name, workdir, root) {
  let dir = path.resolve(workdir);
  for (let i = 0; i < 20; i++) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return { dir, path: p };
    if (dir === root) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function rel(root, abs) {
  const r = path.relative(root, abs);
  if (!r) return '';
  if (r === '..' || r.startsWith('..' + path.sep)) return abs;
  return r.split(path.sep).join('/');
}

function shellQuote(s) {
  return /^[A-Za-z0-9_./:@-]+$/.test(s) ? s : JSON.stringify(s);
}

function withDir(root, dir, command) {
  const r = rel(root, dir);
  return r ? '(cd ' + shellQuote(r) + ' && ' + command + ')' : command;
}

const CHANGED_CACHE = new Map();
const CHANGED_CACHE_TTL_MS = 600;

function invalidateChangedCache(root) {
  if (!root) CHANGED_CACHE.clear();
  else CHANGED_CACHE.delete(path.resolve(root));
}

function changedPaths(root) {
  const key = path.resolve(root);
  const now = Date.now();
  const cached = CHANGED_CACHE.get(key);
  if (cached && now - cached.at < CHANGED_CACHE_TTL_MS) return cached.paths;
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const paths = out.split(/\r?\n/).map((line) => {
      if (!line.trim()) return '';
      const p = line.slice(3).trim();
      const arrow = p.indexOf(' -> ');
      return (arrow >= 0 ? p.slice(arrow + 4) : p).replace(/^"|"$/g, '');
    }).filter(Boolean);
    if (CHANGED_CACHE.size > 32) CHANGED_CACHE.clear();
    CHANGED_CACHE.set(key, { at: now, paths });
    return paths;
  } catch {
    return [];
  }
}

function mentioned(needle, goal, paths) {
  const n = String(needle || '').replace(/\\/g, '/');
  if (!n) return false;
  const words = n.split('/').filter(Boolean);
  const last = words[words.length - 1] || n;
  if (goal.includes(n) || goal.includes(last)) return true;
  return paths.some((p) => p === n || p.startsWith(n + '/') || p.includes('/' + n + '/'));
}

function parseMavenModules(pomFile) {
  const text = readText(pomFile);
  const modules = [];
  for (const m of text.matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)) {
    const name = m[1].trim();
    modules.push({ name, dir: path.resolve(path.dirname(pomFile), name) });
  }
  return modules;
}

function parseGradleIncludes(file) {
  const text = readText(file);
  const modules = [];
  for (const m of text.matchAll(/\binclude\s*\(?([^\n)]+)\)?/g)) {
    for (const q of m[1].matchAll(/['"](:?[^'"]+)['"]/g)) {
      const name = q[1].replace(/^:/, '').replace(/:/g, '/');
      if (name) modules.push({ name, dir: path.resolve(path.dirname(file), name) });
    }
  }
  return modules;
}

function detectJsRunner(dir, root) {
  for (const d of [dir, root]) {
    if (fs.existsSync(path.join(d, 'pnpm-lock.yaml'))) return 'pnpm';
    if (fs.existsSync(path.join(d, 'yarn.lock'))) return 'yarn';
    if (fs.existsSync(path.join(d, 'bun.lockb')) || fs.existsSync(path.join(d, 'bun.lock'))) return 'bun';
    if (fs.existsSync(path.join(d, 'package-lock.json'))) return 'npm';
  }
  return 'npm';
}

function packageCommands(root, pkgFile, goal, paths, languageHint) {
  const pkg = (() => {
    try { return JSON.parse(readText(pkgFile)); } catch { return null; }
  })();
  if (!pkg) return [];
  const out = [];
  const scripts = pkg.scripts || {};
  const dir = path.dirname(pkgFile);
  const runner = detectJsRunner(dir, root);
  const name = pkg.name || rel(root, dir) || 'package';
  const isFrontend = /front|client|web|ui|package/i.test(name + ' ' + rel(root, dir));
  for (const script of ['test', 'lint', 'typecheck', 'build', 'check']) {
    const body = String(scripts[script] || '');
    if (!body || /no test specified/i.test(body)) continue;
    let priority = 10 + (script === 'test' ? 20 : 0);
    if (mentioned(rel(root, dir), goal, paths) || mentioned(name, goal, paths)) priority += 80;
    if (languageHint === 'js' || languageHint === 'ts') priority += 20;
    if (isFrontend && (languageHint === 'java' || languageHint === 'other')) priority -= 5;
    const cmd = script === 'test' ? (runner + ' test') : (runner + ' run ' + script);
    const full = withDir(root, dir, cmd);
    out.push({
      command: full,
      kind: 'npm',
      module: rel(root, dir) || '.',
      label: 'Node (' + runner + ') · ' + rel(root, dir),
      priority,
    });
  }
  // npm workspaces: package-level test commands are more precise than the
  // aggregate root script when a specific package is mentioned.
  const workspaces = pkg.workspaces;
  const patterns = Array.isArray(workspaces) ? workspaces
    : (workspaces && Array.isArray(workspaces.packages) ? workspaces.packages : []);
  for (const pattern of patterns) {
    if (!pattern || /[*?[\]{}]/.test(pattern)) continue;
    const dir2 = path.resolve(dir, pattern);
    const pkg2 = path.join(dir2, 'package.json');
    if (fs.existsSync(pkg2)) out.push(...packageCommands(root, pkg2, goal, paths, languageHint));
  }
  return out;
}

function buildCommands(root, workdir, options) {
  const goal = String(options.goal || '').toLowerCase();
  const paths = (options.changedPaths || changedPaths(root)).map((p) => p.replace(/\\/g, '/'));
  const languageHint = /\.java\b|\bjava\b|\bmaven\b|\bgradle\b/.test(goal) ? 'java'
    : /\.(?:ts|tsx)\b|\btypescript\b/.test(goal) ? 'ts'
      : /\.(?:js|jsx|mjs|cjs)\b|\bjavascript\b|\bnode\b|\bnpm\b/.test(goal) ? 'js'
        : 'other';
  const out = [];

  const pom = findUp('pom.xml', workdir, root);
  if (pom) {
    const modules = parseMavenModules(pom.path);
    if (modules.length) {
      for (const mod of modules) {
        let priority = 40 + (languageHint === 'java' ? 40 : 0);
        if (mentioned(rel(root, mod.dir), goal, paths) || mentioned(mod.name, goal, paths)) priority += 100;
        out.push({
          command: withDir(root, pom.dir, 'mvn -q -pl ' + shellQuote(mod.name) + ' -am test'),
          kind: 'maven',
          module: rel(root, mod.dir),
          label: 'Maven module · ' + rel(root, mod.dir),
          priority,
        });
      }
      out.push({
        command: withDir(root, pom.dir, 'mvn -q test'),
        kind: 'maven',
        module: rel(root, pom.dir) || '.',
        label: 'Maven aggregate',
        priority: 20,
      });
    } else {
      out.push({
        command: withDir(root, pom.dir, 'mvn -q test'),
        kind: 'maven',
        module: rel(root, pom.dir) || '.',
        label: 'Maven',
        priority: 60 + (languageHint === 'java' ? 40 : 0),
      });
    }
  }

  const gradleSettings = findUp('settings.gradle.kts', workdir, root) || findUp('settings.gradle', workdir, root);
  const gradleBuild = findUp('build.gradle.kts', workdir, root) || findUp('build.gradle', workdir, root);
  if (gradleSettings || gradleBuild) {
    const base = gradleSettings || gradleBuild;
    const wrapper = fs.existsSync(path.join(base.dir, 'gradlew')) ? './gradlew' : 'gradle';
    const modules = gradleSettings ? parseGradleIncludes(gradleSettings.path) : [];
    if (modules.length) {
      for (const mod of modules) {
        let priority = 35 + (languageHint === 'java' ? 40 : 0);
        if (mentioned(rel(root, mod.dir), goal, paths) || mentioned(mod.name, goal, paths)) priority += 100;
        out.push({
          command: withDir(root, base.dir, wrapper + ' :' + mod.name.replace(/\//g, ':') + ':test'),
          kind: 'gradle',
          module: rel(root, mod.dir),
          label: 'Gradle module · ' + rel(root, mod.dir),
          priority,
        });
      }
    } else {
      out.push({
        command: withDir(root, base.dir, wrapper + ' test'),
        kind: 'gradle',
        module: rel(root, base.dir) || '.',
        label: 'Gradle',
        priority: 55 + (languageHint === 'java' ? 40 : 0),
      });
    }
  }

  const pkg = findUp('package.json', workdir, root);
  if (pkg) out.push(...packageCommands(root, pkg.path, goal, paths, languageHint));

  const makefile = findUp('Makefile', workdir, root);
  if (makefile) {
    const text = readText(makefile.path);
    const targets = new Set(Array.from(text.matchAll(/^([A-Za-z0-9_.-]+):/gm), (m) => m[1]));
    for (const name of ['test', 'lint', 'build']) {
      if (targets.has(name)) {
        out.push({
          command: withDir(root, makefile.dir, 'make ' + name),
          kind: 'make',
          module: rel(root, makefile.dir) || '.',
          label: 'Make',
          priority: 30,
        });
      }
    }
  }
  const cargo = findUp('Cargo.toml', workdir, root);
  if (cargo) out.push({ command: withDir(root, cargo.dir, 'cargo test -q'), kind: 'cargo', module: rel(root, cargo.dir) || '.', label: 'Cargo', priority: 50 });
  const go = findUp('go.mod', workdir, root);
  if (go) out.push({ command: withDir(root, go.dir, 'go test ./...'), kind: 'go', module: rel(root, go.dir) || '.', label: 'Go', priority: 50 });
  const pytest = findUp('pytest.ini', workdir, root) || findUp('pyproject.toml', workdir, root);
  if (pytest) {
    const pyText = pytest.path.endsWith('pyproject.toml') ? readText(pytest.path) : 'pytest';
    if (!pytest.path.endsWith('pyproject.toml') || /pytest/i.test(pyText)) {
      out.push({ command: withDir(root, pytest.dir, 'pytest -q'), kind: 'pytest', module: rel(root, pytest.dir) || '.', label: 'pytest', priority: 50 });
    }
  }

  // Deduplicate while keeping the highest-priority occurrence.
  const seen = new Set();
  const decorated = out
    .sort((a, b) => b.priority - a.priority || a.command.localeCompare(b.command))
    .filter((c) => {
      if (seen.has(c.command)) return false;
      seen.add(c.command);
      return true;
    })
    .slice(0, 8)
    .map((c) => {
      const wrapped = /^\(cd (.+?) && ([\s\S]+)\)$/.exec(c.command);
      if (wrapped) {
        let dir = wrapped[1];
        try { dir = JSON.parse(dir); } catch {
          dir = dir.replace(/^['"]|['"]$/g, '');
        }
        return { ...c, raw: wrapped[2], cwd: path.resolve(root, dir) };
      }
      return { ...c, raw: c.command, cwd: root };
    });
  return decorated;
}

function collectProjectCommands(workdir, options = {}) {
  const root = findProjectRoot(workdir);
  const commands = buildCommands(root, path.resolve(workdir), options);
  const text = commands.map((c, i) => (i + 1) + '. ' + c.command + '  [' + c.label + ']').join('\n');
  return { root, commands, text };
}

module.exports = {
  collectProjectCommands,
  findProjectRoot,
  parseMavenModules,
  parseGradleIncludes,
  changedPaths,
  invalidateChangedCache,
  testRunModule: (command) => {
    const text = String(command || '');
    const maven = text.match(/(?:-pl|--projects)[\s=]+([^\s]+)/);
    if (maven) return maven[1].replace(/^['"]|['"]$/g, '');
    const npmPrefix = text.match(/(?:--prefix|--workspace|-w)[\s=]+([^\s]+)/);
    if (npmPrefix) return npmPrefix[1].replace(/^['"]|['"]$/g, '');
    const cd = text.match(/^\s*(?:cd|pushd)\s+([^\s&;]+)/);
    if (cd) return cd[1].replace(/^['"]|['"]$/g, '');
    return '';
  },
};
