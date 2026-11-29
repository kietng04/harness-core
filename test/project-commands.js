#!/usr/bin/env node
'use strict';

/*
 * Regression for the "Java task gets npm run test" bug. A root package.json
 * must not hide a Maven/Gradle module test, and a file mentioned in the goal
 * must raise that module above unrelated frontend commands.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { collectProjectCommands, parseMavenModules } = require('../project-commands');

let failures = 0;
function check(name, actual, expected) {
  if (actual !== expected) {
    failures++;
    console.error('FAIL ' + name + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-commands-'));
try {
  fs.mkdirSync(path.join(root, 'backend', 'src', 'main', 'java', 'com', 'example'), { recursive: true });
  fs.mkdirSync(path.join(root, 'frontend'), { recursive: true });
  fs.writeFileSync(path.join(root, 'pom.xml'), [
    '<project><modelVersion>4.0.0</modelVersion>',
    '<modules><module>backend</module></modules></project>',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'backend', 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion></project>\n');
  fs.writeFileSync(path.join(root, 'backend', 'src', 'main', 'java', 'com', 'example', 'App.java'), 'class App {}\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'frontend-workspace',
    scripts: { test: 'node frontend/test.js' },
  }));
  fs.writeFileSync(path.join(root, 'frontend', 'test.js'), "console.log('green');\n");

  const modules = parseMavenModules(path.join(root, 'pom.xml'));
  check('maven modules parsed', modules.map((m) => m.name).join(','), 'backend');

  const java = collectProjectCommands(root, {
    goal: 'Fix the bug in backend/src/main/java/com/example/App.java',
  });
  check('maven module command exists', java.commands.some((c) => c.kind === 'maven' && /-pl backend/.test(c.command)), true);
  check('maven module is first', java.commands[0].kind, 'maven');
  check('maven module command is specific', /-pl backend/.test(java.commands[0].command), true);
  check('npm command still listed', java.commands.some((c) => c.kind === 'npm'), true);
  check('prompt text mentions module', /mvn[\s\S]*-pl backend[\s\S]*test/.test(java.text), true);

  const front = collectProjectCommands(root, {
    goal: 'Fix the frontend JavaScript test and run npm test',
  });
  check('frontend goal prefers npm', front.commands[0].kind, 'npm');

  if (failures) {
    console.error('\nPROJECT COMMANDS FAILED: ' + failures + ' assertion(s)');
    process.exitCode = 1;
  } else {
    console.log('PROJECT COMMANDS OK - Maven module wins over root package.json, frontend hint reverses it');
  }
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
