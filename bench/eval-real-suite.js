#!/usr/bin/env node
'use strict';

/*
 * Real-LLM Multi-Language Coding Eval Benchmark (`bench/eval-real-suite.js`)
 *
 * Evaluates harness-core end-to-end on 6 realistic, multi-file bug-fix tasks
 * across JavaScript, Python, Java, Rust, and ESM/Node using a live model
 * (default: `--provider opencode --model opencode/hy4-flash-free`).
 *
 * Scientific guarantees:
 *   - Every task starts from a fresh sanitized git repo with visible basic tests.
 *   - Hidden grading tests are NEVER placed in the agent workspace; grading runs
 *     in a separate clean copy with the agent's git diff + hidden tests applied.
 *   - `--validate` proves every task FAILS on base (0/6) and PASSES with gold (6/6).
 *   - Records exact pass/fail, turns, wall time, prompt bytes, tokens, metrics,
 *     and saves full stdout/stderr logs in `bench/runs/eval-<phase>/<task>.log`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const AGENT = path.join(ROOT, 'agent.js');
const RESULTS_DIR = path.join(__dirname, 'results');
const RUNS_DIR = path.join(__dirname, 'runs');

const TASKS = [
  {
    id: 'js-lru-ttl-cache',
    language: 'JavaScript',
    files: {
      'package.json': JSON.stringify({
        name: 'lru-ttl-cache',
        version: '1.0.0',
        scripts: { test: 'node test/cache.test.js' },
      }, null, 2) + '\n',
      'src/clock.js': [
        "'use strict';",
        'class Clock {',
        '  constructor(start = 0) { this._now = start; }',
        '  now() { return this._now; }',
        '  advance(ms) { this._now += ms; }',
        '}',
        'module.exports = { Clock };',
        '',
      ].join('\n'),
      'src/cache.js': [
        "'use strict';",
        'class LruTtlCache {',
        '  constructor({ maxSize = 3, defaultTtlMs = 1000, clock }) {',
        '    this.maxSize = maxSize;',
        '    this.defaultTtlMs = defaultTtlMs;',
        '    this.clock = clock;',
        '    this.map = new Map();',
        '  }',
        '  set(key, value, ttlMs = this.defaultTtlMs) {',
        '    const expiresAt = this.clock.now() + ttlMs;',
        '    if (this.map.has(key)) {',
        '      // BUG 1: updating existing key does not refresh LRU recency order',
        '      this.map.set(key, { value, expiresAt });',
        '      return;',
        '    }',
        '    // BUG 2: does not purge expired entries before evicting live LRU entry',
        '    if (this.map.size >= this.maxSize) {',
        '      const oldestKey = this.map.keys().next().value;',
        '      this.map.delete(oldestKey);',
        '    }',
        '    this.map.set(key, { value, expiresAt });',
        '  }',
        '  get(key) {',
        '    const entry = this.map.get(key);',
        '    if (!entry) return undefined;',
        '    // BUG 3: boundary `>` treats entry at exact expiration timestamp as still valid',
        '    if (this.clock.now() > entry.expiresAt) {',
        '      this.map.delete(key);',
        '      return undefined;',
        '    }',
        '    this.map.delete(key);',
        '    this.map.set(key, entry);',
        '    return entry.value;',
        '  }',
        '  size() {',
        '    // BUG 4: counts expired entries still sitting in the map',
        '    return this.map.size;',
        '  }',
        '}',
        'module.exports = { LruTtlCache };',
        '',
      ].join('\n'),
      'test/cache.test.js': [
        "'use strict';",
        'const assert = require("assert");',
        'const { Clock } = require("../src/clock");',
        'const { LruTtlCache } = require("../src/cache");',
        '',
        'const clock = new Clock(100);',
        'const c = new LruTtlCache({ maxSize: 2, defaultTtlMs: 50, clock });',
        'c.set("a", 1);',
        'c.set("b", 2);',
        'assert.strictEqual(c.get("a"), 1);',
        'c.set("c", 3);',
        'assert.strictEqual(c.get("b"), undefined);',
        'assert.strictEqual(c.get("a"), 1);',
        'assert.strictEqual(c.get("c"), 3);',
        'console.log("VISIBLE JS CACHE TEST OK");',
        '',
      ].join('\n'),
    },
    problem: [
      'Fix three related bugs in `src/cache.js` (`LruTtlCache`):',
      '1. Calling `set(key, value, ttlMs)` on an already existing key must promote that key to most-recently-used (not leave it in its old LRU slot).',
      '2. Before evicting the least-recently-used live entry when at `maxSize`, `set()` must purge expired entries so expired items never force eviction of live items.',
      '3. Expiration must be inclusive at the boundary: an entry with `expiresAt <= clock.now()` is expired (both `get()` and `size()` must exclude expired entries, and `size()` must return the count of currently live entries).',
      'Run `npm test` to verify and make sure all edge cases work cleanly.',
    ].join('\n'),
    goldFiles: {
      'src/cache.js': [
        "'use strict';",
        'class LruTtlCache {',
        '  constructor({ maxSize = 3, defaultTtlMs = 1000, clock }) {',
        '    this.maxSize = maxSize;',
        '    this.defaultTtlMs = defaultTtlMs;',
        '    this.clock = clock;',
        '    this.map = new Map();',
        '  }',
        '  _purgeExpired() {',
        '    const now = this.clock.now();',
        '    for (const [k, v] of this.map) {',
        '      if (now >= v.expiresAt) this.map.delete(k);',
        '    }',
        '  }',
        '  set(key, value, ttlMs = this.defaultTtlMs) {',
        '    this._purgeExpired();',
        '    const expiresAt = this.clock.now() + ttlMs;',
        '    if (this.map.has(key)) {',
        '      this.map.delete(key);',
        '      this.map.set(key, { value, expiresAt });',
        '      return;',
        '    }',
        '    if (this.map.size >= this.maxSize) {',
        '      const oldestKey = this.map.keys().next().value;',
        '      this.map.delete(oldestKey);',
        '    }',
        '    this.map.set(key, { value, expiresAt });',
        '  }',
        '  get(key) {',
        '    const entry = this.map.get(key);',
        '    if (!entry) return undefined;',
        '    if (this.clock.now() >= entry.expiresAt) {',
        '      this.map.delete(key);',
        '      return undefined;',
        '    }',
        '    this.map.delete(key);',
        '    this.map.set(key, entry);',
        '    return entry.value;',
        '  }',
        '  size() {',
        '    this._purgeExpired();',
        '    return this.map.size;',
        '  }',
        '}',
        'module.exports = { LruTtlCache };',
        '',
      ].join('\n'),
    },
    hiddenTestFile: 'test/hidden_cache.test.js',
    hiddenTestContent: [
      "'use strict';",
      'const assert = require("assert");',
      'const { Clock } = require("../src/clock");',
      'const { LruTtlCache } = require("../src/cache");',
      '{',
      '  const clock = new Clock(0);',
      '  const c = new LruTtlCache({ maxSize: 2, defaultTtlMs: 100, clock });',
      '  c.set("a", 1);',
      '  c.set("b", 2);',
      '  c.set("a", 10);',
      '  c.set("c", 3);',
      '  assert.strictEqual(c.get("a"), 10);',
      '  assert.strictEqual(c.get("b"), undefined);',
      '  assert.strictEqual(c.get("c"), 3);',
      '}',
      '{',
      '  const clock = new Clock(0);',
      '  const c = new LruTtlCache({ maxSize: 2, defaultTtlMs: 100, clock });',
      '  c.set("live", 1, 100);',
      '  c.set("short", 2, 10);',
      '  clock.advance(10);',
      '  assert.strictEqual(c.size(), 1);',
      '  assert.strictEqual(c.get("short"), undefined);',
      '  c.set("newItem", 3, 100);',
      '  assert.strictEqual(c.get("live"), 1);',
      '  assert.strictEqual(c.get("newItem"), 3);',
      '  assert.strictEqual(c.size(), 2);',
      '}',
      '{',
      '  const clock = new Clock(50);',
      '  const c = new LruTtlCache({ maxSize: 2, defaultTtlMs: 100, clock });',
      '  c.set("x", 1, 200);',
      '  c.set("y", 2, 50);',
      '  clock.advance(50);',
      '  c.set("z", 3, 200);',
      '  assert.strictEqual(c.get("x"), 1);',
      '  assert.strictEqual(c.get("y"), undefined);',
      '  assert.strictEqual(c.get("z"), 3);',
      '}',
      'console.log("HIDDEN JS CACHE TEST OK");',
      '',
    ].join('\n'),
    gradeCmd: ['node', ['test/hidden_cache.test.js']],
  },

  {
    id: 'py-semver-matcher',
    language: 'Python',
    files: {
      'pkg/__init__.py': '',
      'pkg/version.py': [
        'from dataclasses import dataclass',
        'from typing import Optional',
        '',
        '@dataclass(frozen=True)',
        'class Version:',
        '    major: int',
        '    minor: int',
        '    patch: int',
        '    prerelease: Optional[str] = None',
        '',
        'def parse_version(raw: str) -> Version:',
        '    s = raw.strip()',
        '    if s.startswith("v"):',
        '        s = s[1:]',
        '    pre = None',
        '    if "-" in s:',
        '        s, pre = s.split("-", 1)',
        '    parts = s.split(".")',
        '    if len(parts) != 3:',
        '        raise ValueError(f"invalid version: {raw}")',
        '    return Version(int(parts[0]), int(parts[1]), int(parts[2]), pre)',
        '',
        'def compare_versions(a: Version, b: Version) -> int:',
        '    core_a = (a.major, a.minor, a.patch)',
        '    core_b = (b.major, b.minor, b.patch)',
        '    if core_a != core_b:',
        '        return -1 if core_a < core_b else 1',
        '    if a.prerelease == b.prerelease:',
        '        return 0',
        '    # BUG 1: prerelease should have LOWER precedence than release (None)',
        '    if a.prerelease is None:',
        '        return -1',
        '    if b.prerelease is None:',
        '        return 1',
        '    # BUG 2: numeric identifiers in prerelease compared lexicographically ("10" < "2")',
        '    return -1 if a.prerelease < b.prerelease else 1',
        '',
      ].join('\n'),
      'pkg/matcher.py': [
        'from .version import parse_version, compare_versions',
        '',
        'def satisfies_caret(version_str: str, range_str: str) -> bool:',
        '    """Check if version satisfies caret range like ^1.2.3 or ^0.2.3 or ^0.0.3."""',
        '    v = parse_version(version_str)',
        '    base = parse_version(range_str[1:] if range_str.startswith("^") else range_str)',
        '    if compare_versions(v, base) < 0:',
        '        return False',
        '    # BUG 3: does not handle ^0.x.y or ^0.0.x upper bounds per SemVer spec',
        '    upper = parse_version(f"{base.major + 1}.0.0")',
        '    return compare_versions(v, upper) < 0',
        '',
      ].join('\n'),
      'tests/test_semver.py': [
        'import unittest',
        'from pkg.version import parse_version, compare_versions',
        'from pkg.matcher import satisfies_caret',
        '',
        'class TestSemver(unittest.TestCase):',
        '    def test_basic_order(self):',
        '        self.assertEqual(compare_versions(parse_version("1.2.3"), parse_version("1.2.4")), -1)',
        '        self.assertTrue(satisfies_caret("1.9.0", "^1.2.3"))',
        '        self.assertFalse(satisfies_caret("2.0.0", "^1.2.3"))',
        '',
        'if __name__ == "__main__":',
        '    unittest.main()',
        '',
      ].join('\n'),
    },
    problem: [
      'Fix SemVer 2.0.0 precedence and caret-range matching bugs across `pkg/version.py` and `pkg/matcher.py`:',
      '1. A normal release (`1.0.0`) MUST have higher precedence than a prerelease (`1.0.0-alpha.1`).',
      '2. Dot-separated prerelease identifiers must follow SemVer 2.0.0 rules: numeric-only identifiers compare numerically (`alpha.2 < alpha.10`), numeric identifiers have lower precedence than non-numeric identifiers, and a larger set of prerelease fields has higher precedence if all preceding identifiers are equal (`1.0.0-alpha < 1.0.0-alpha.1`).',
      '3. `satisfies_caret` in `pkg/matcher.py` must enforce SemVer caret upper bounds for 0.x versions: `^0.2.3` allows `>=0.2.3 <0.3.0-0`; `^0.0.3` allows `>=0.0.3 <0.0.4-0`; `^1.2.3` allows `>=1.2.3 <2.0.0-0` (so `2.0.0-alpha.1` does NOT satisfy `^1.2.3`, `0.3.0-alpha.1` does NOT satisfy `^0.2.3`).',
      'Run `python3 -m unittest discover -s tests` to verify.',
    ].join('\n'),
    goldFiles: {
      'pkg/version.py': [
        'from dataclasses import dataclass',
        'from typing import Optional',
        '',
        '@dataclass(frozen=True)',
        'class Version:',
        '    major: int',
        '    minor: int',
        '    patch: int',
        '    prerelease: Optional[str] = None',
        '',
        'def parse_version(raw: str) -> Version:',
        '    s = raw.strip()',
        '    if s.startswith("v"):',
        '        s = s[1:]',
        '    pre = None',
        '    if "-" in s:',
        '        s, pre = s.split("-", 1)',
        '    parts = s.split(".")',
        '    if len(parts) != 3:',
        '        raise ValueError(f"invalid version: {raw}")',
        '    return Version(int(parts[0]), int(parts[1]), int(parts[2]), pre)',
        '',
        'def _compare_pre(pa: str, pb: str) -> int:',
        '    a_parts = pa.split(".")',
        '    b_parts = pb.split(".")',
        '    for x, y in zip(a_parts, b_parts):',
        '        if x == y:',
        '            continue',
        '        x_num = x.isdigit()',
        '        y_num = y.isdigit()',
        '        if x_num and y_num:',
        '            return -1 if int(x) < int(y) else 1',
        '        if x_num != y_num:',
        '            return -1 if x_num else 1',
        '        return -1 if x < y else 1',
        '    if len(a_parts) == len(b_parts):',
        '        return 0',
        '    return -1 if len(a_parts) < len(b_parts) else 1',
        '',
        'def compare_versions(a: Version, b: Version) -> int:',
        '    core_a = (a.major, a.minor, a.patch)',
        '    core_b = (b.major, b.minor, b.patch)',
        '    if core_a != core_b:',
        '        return -1 if core_a < core_b else 1',
        '    if a.prerelease == b.prerelease:',
        '        return 0',
        '    if a.prerelease is None:',
        '        return 1',
        '    if b.prerelease is None:',
        '        return -1',
        '    return _compare_pre(a.prerelease, b.prerelease)',
        '',
      ].join('\n'),
      'pkg/matcher.py': [
        'from .version import Version, parse_version, compare_versions',
        '',
        'def satisfies_caret(version_str: str, range_str: str) -> bool:',
        '    """Check if version satisfies caret range like ^1.2.3 or ^0.2.3 or ^0.0.3."""',
        '    v = parse_version(version_str)',
        '    base = parse_version(range_str[1:] if range_str.startswith("^") else range_str)',
        '    if compare_versions(v, base) < 0:',
        '        return False',
        '    if base.major > 0:',
        '        upper = Version(base.major + 1, 0, 0, "0")',
        '    elif base.minor > 0:',
        '        upper = Version(0, base.minor + 1, 0, "0")',
        '    else:',
        '        upper = Version(0, 0, base.patch + 1, "0")',
        '    return compare_versions(v, upper) < 0',
        '',
      ].join('\n'),
    },
    hiddenTestFile: 'tests/test_hidden_semver.py',
    hiddenTestContent: [
      'import unittest',
      'from pkg.version import parse_version, compare_versions',
      'from pkg.matcher import satisfies_caret',
      '',
      'class TestHiddenSemver(unittest.TestCase):',
      '    def test_prerelease_precedence(self):',
      '        self.assertEqual(compare_versions(parse_version("1.0.0-alpha.1"), parse_version("1.0.0")), -1)',
      '        self.assertEqual(compare_versions(parse_version("1.0.0"), parse_version("1.0.0-rc.1")), 1)',
      '        self.assertEqual(compare_versions(parse_version("1.0.0-alpha.2"), parse_version("1.0.0-alpha.10")), -1)',
      '        self.assertEqual(compare_versions(parse_version("1.0.0-alpha"), parse_version("1.0.0-alpha.1")), -1)',
      '        self.assertEqual(compare_versions(parse_version("1.0.0-1"), parse_version("1.0.0-alpha")), -1)',
      '',
      '    def test_caret_zero_major_and_prerelease_upper(self):',
      '        self.assertTrue(satisfies_caret("0.2.9", "^0.2.3"))',
      '        self.assertFalse(satisfies_caret("0.3.0", "^0.2.3"))',
      '        self.assertFalse(satisfies_caret("0.3.0-alpha.1", "^0.2.3"))',
      '        self.assertTrue(satisfies_caret("0.0.3", "^0.0.3"))',
      '        self.assertFalse(satisfies_caret("0.0.4", "^0.0.3"))',
      '        self.assertFalse(satisfies_caret("0.0.4-rc.1", "^0.0.3"))',
      '        self.assertFalse(satisfies_caret("2.0.0-alpha.1", "^1.2.3"))',
      '',
      'if __name__ == "__main__":',
      '    unittest.main()',
      '',
    ].join('\n'),
    gradeCmd: ['python3', ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_hidden_*.py']],
  },

  {
    id: 'java-ring-buffer',
    language: 'Java',
    files: {
      'src/com/app/RingBuffer.java': [
        'package com.app;',
        '',
        'import java.util.ArrayList;',
        'import java.util.List;',
        '',
        'public class RingBuffer<T> {',
        '    private final Object[] data;',
        '    private int head = 0;',
        '    private int tail = 0;',
        '    private int count = 0;',
        '',
        '    public RingBuffer(int capacity) {',
        '        if (capacity <= 0) throw new IllegalArgumentException("capacity must be > 0");',
        '        this.data = new Object[capacity];',
        '    }',
        '',
        '    public int capacity() { return data.length; }',
        '    public int size() { return count; }',
        '',
        '    public void pushOverwrite(T item) {',
        '        data[tail] = item;',
        '        tail = (tail + 1) % data.length;',
        '        if (count == data.length) {',
        '            // BUG 1: forgot to advance head when overwriting oldest element!',
        '            return;',
        '        }',
        '        count++;',
        '    }',
        '',
        '    @SuppressWarnings("unchecked")',
        '    public T poll() {',
        '        if (count == 0) return null;',
        '        T val = (T) data[head];',
        '        data[head] = null;',
        '        head = (head + 1) % data.length;',
        '        count--;',
        '        return val;',
        '    }',
        '',
        '    @SuppressWarnings("unchecked")',
        '    public List<T> snapshot() {',
        '        List<T> out = new ArrayList<>(count);',
        '        // BUG 2: iterates 0..count instead of starting at head with wrap-around!',
        '        for (int i = 0; i < count; i++) {',
        '            out.add((T) data[i]);',
        '        }',
        '        return out;',
        '    }',
        '}',
        '',
      ].join('\n'),
      'test/com/app/RingBufferTest.java': [
        'package com.app;',
        '',
        'public class RingBufferTest {',
        '    public static void main(String[] args) {',
        '        RingBuffer<Integer> rb = new RingBuffer<>(3);',
        '        rb.pushOverwrite(1);',
        '        rb.pushOverwrite(2);',
        '        if (rb.size() != 2) throw new AssertionError("size");',
        '        if (!rb.poll().equals(1)) throw new AssertionError("poll 1");',
        '        if (!rb.poll().equals(2)) throw new AssertionError("poll 2");',
        '        if (rb.poll() != null) throw new AssertionError("empty");',
        '        System.out.println("VISIBLE JAVA RING TEST OK");',
        '    }',
        '}',
        '',
      ].join('\n'),
    },
    problem: [
      'Fix two bugs in `src/com/app/RingBuffer.java`:',
      '1. When the buffer is already full (`size() == capacity()`), `pushOverwrite(item)` must overwrite the oldest element AND advance `head` so subsequent `poll()` and `snapshot()` return elements in true FIFO order from oldest to newest.',
      '2. `snapshot()` must return a `List<T>` of the current `size()` elements in FIFO order starting from `head` (handling wrap-around modulo capacity) without mutating the buffer.',
      'Verify by compiling with `javac -d out src/com/app/RingBuffer.java test/com/app/RingBufferTest.java && java -cp out com.app.RingBufferTest`.',
    ].join('\n'),
    goldFiles: {
      'src/com/app/RingBuffer.java': [
        'package com.app;',
        '',
        'import java.util.ArrayList;',
        'import java.util.List;',
        '',
        'public class RingBuffer<T> {',
        '    private final Object[] data;',
        '    private int head = 0;',
        '    private int tail = 0;',
        '    private int count = 0;',
        '',
        '    public RingBuffer(int capacity) {',
        '        if (capacity <= 0) throw new IllegalArgumentException("capacity must be > 0");',
        '        this.data = new Object[capacity];',
        '    }',
        '',
        '    public int capacity() { return data.length; }',
        '    public int size() { return count; }',
        '',
        '    public void pushOverwrite(T item) {',
        '        data[tail] = item;',
        '        tail = (tail + 1) % data.length;',
        '        if (count == data.length) {',
        '            head = (head + 1) % data.length;',
        '            return;',
        '        }',
        '        count++;',
        '    }',
        '',
        '    @SuppressWarnings("unchecked")',
        '    public T poll() {',
        '        if (count == 0) return null;',
        '        T val = (T) data[head];',
        '        data[head] = null;',
        '        head = (head + 1) % data.length;',
        '        count--;',
        '        return val;',
        '    }',
        '',
        '    @SuppressWarnings("unchecked")',
        '    public List<T> snapshot() {',
        '        List<T> out = new ArrayList<>(count);',
        '        for (int i = 0; i < count; i++) {',
        '            out.add((T) data[(head + i) % data.length]);',
        '        }',
        '        return out;',
        '    }',
        '}',
        '',
      ].join('\n'),
    },
    hiddenTestFile: 'test/com/app/HiddenRingBufferTest.java',
    hiddenTestContent: [
      'package com.app;',
      '',
      'import java.util.Arrays;',
      'import java.util.List;',
      '',
      'public class HiddenRingBufferTest {',
      '    public static void main(String[] args) {',
      '        RingBuffer<String> rb = new RingBuffer<>(3);',
      '        rb.pushOverwrite("a");',
      '        rb.pushOverwrite("b");',
      '        rb.pushOverwrite("c");',
      '        rb.pushOverwrite("d");',
      '        rb.pushOverwrite("e");',
      '        if (rb.size() != 3) throw new AssertionError("size != 3");',
      '        List<String> snap = rb.snapshot();',
      '        if (!snap.equals(Arrays.asList("c", "d", "e"))) throw new AssertionError("snap=" + snap);',
      '        if (!"c".equals(rb.poll())) throw new AssertionError("poll c");',
      '        rb.pushOverwrite("f");',
      '        if (!rb.snapshot().equals(Arrays.asList("d", "e", "f"))) throw new AssertionError("snap2=" + rb.snapshot());',
      '        if (!"d".equals(rb.poll())) throw new AssertionError("poll d");',
      '        if (!"e".equals(rb.poll())) throw new AssertionError("poll e");',
      '        if (!"f".equals(rb.poll())) throw new AssertionError("poll f");',
      '        if (rb.poll() != null) throw new AssertionError("poll null");',
      '        System.out.println("HIDDEN JAVA RING TEST OK");',
      '    }',
      '}',
      '',
    ].join('\n'),
    gradeCmd: ['bash', ['-lc', 'mkdir -p out_grade && javac -d out_grade src/com/app/RingBuffer.java test/com/app/HiddenRingBufferTest.java && java -cp out_grade com.app.HiddenRingBufferTest']],
  },

  {
    id: 'rust-interval-merger',
    language: 'Rust',
    files: {
      'src/lib.rs': [
        'pub fn merge_intervals(intervals: &[(i64, i64)]) -> Vec<(i64, i64)> {',
        '    if intervals.is_empty() {',
        '        return Vec::new();',
        '    }',
        '    let mut sorted: Vec<(i64, i64)> = intervals.to_vec();',
        '    // BUG 1: does not normalize inverted pairs or sort by start then end',
        '    sorted.sort_by_key(|x| x.0);',
        '    let mut merged: Vec<(i64, i64)> = Vec::new();',
        '    for (s, e) in sorted {',
        '        if let Some(last) = merged.last_mut() {',
        '            // BUG 2 & 3: `<` skips touching (1,3)+(3,5); overwrites last.1 instead of max()',
        '            if s < last.1 {',
        '                last.1 = e;',
        '                continue;',
        '            }',
        '        }',
        '        merged.push((s, e));',
        '    }',
        '    merged',
        '}',
        '',
        '#[cfg(test)]',
        'mod tests {',
        '    use super::*;',
        '    #[test]',
        '    fn basic_merge() {',
        '        assert_eq!(merge_intervals(&[(1, 4), (2, 6)]), vec![(1, 6)]);',
        '    }',
        '}',
        '',
      ].join('\n'),
    },
    problem: [
      'Fix `merge_intervals` in `src/lib.rs`:',
      '1. Touching intervals (where `next.start == prev.end`, e.g. `(1, 3)` and `(3, 5)`) MUST merge into `(1, 5)`.',
      '2. Contained/nested intervals (e.g. `(1, 10)` and `(2, 5)`) MUST preserve the larger end (`(1, 10)`), never shrink it to `(1, 5)`.',
      '3. If an input pair is inverted (`start > end`, e.g. `(5, 2)`), normalize it to `(2, 5)` before sorting and merging.',
      '4. Handle empty input and single intervals cleanly.',
      'Verify with `rustc --test src/lib.rs -o ./rust_eval_test && ./rust_eval_test`.',
    ].join('\n'),
    goldFiles: {
      'src/lib.rs': [
        'pub fn merge_intervals(intervals: &[(i64, i64)]) -> Vec<(i64, i64)> {',
        '    if intervals.is_empty() {',
        '        return Vec::new();',
        '    }',
        '    let mut sorted: Vec<(i64, i64)> = intervals',
        '        .iter()',
        '        .map(|&(a, b)| if a <= b { (a, b) } else { (b, a) })',
        '        .collect();',
        '    sorted.sort();',
        '    let mut merged: Vec<(i64, i64)> = Vec::new();',
        '    for (s, e) in sorted {',
        '        if let Some(last) = merged.last_mut() {',
        '            if s <= last.1 {',
        '                if e > last.1 {',
        '                    last.1 = e;',
        '                }',
        '                continue;',
        '            }',
        '        }',
        '        merged.push((s, e));',
        '    }',
        '    merged',
        '}',
        '',
        '#[cfg(test)]',
        'mod tests {',
        '    use super::*;',
        '    #[test]',
        '    fn basic_merge() {',
        '        assert_eq!(merge_intervals(&[(1, 4), (2, 6)]), vec![(1, 6)]);',
        '    }',
        '}',
        '',
      ].join('\n'),
    },
    hiddenTestFile: 'tests_hidden.rs',
    hiddenTestContent: [
      'mod lib {',
      '    include!("src/lib.rs");',
      '}',
      'fn main() {',
      '    assert_eq!(lib::merge_intervals(&[]), vec![]);',
      '    assert_eq!(lib::merge_intervals(&[(1, 3), (3, 5)]), vec![(1, 5)]);',
      '    assert_eq!(lib::merge_intervals(&[(1, 10), (2, 5), (3, 4)]), vec![(1, 10)]);',
      '    assert_eq!(lib::merge_intervals(&[(8, 5), (2, 6), (10, 12)]), vec![(2, 8), (10, 12)]);',
      '    assert_eq!(lib::merge_intervals(&[(-5, -1), (-3, 0), (0, 2)]), vec![(-5, 2)]);',
      '    println!("HIDDEN RUST TEST OK");',
      '}',
      '',
    ].join('\n'),
    gradeCmd: ['bash', ['-lc', 'rustc tests_hidden.rs -o ./grade_bin && ./grade_bin']],
  },

  {
    id: 'esm-topo-scheduler',
    language: 'JavaScript (ESM)',
    files: {
      'package.json': JSON.stringify({
        name: 'topo-scheduler',
        version: '1.0.0',
        type: 'module',
        scripts: { test: 'node test/topo.test.js' },
      }, null, 2) + '\n',
      'src/graph.js': [
        'export function normalizeTasks(tasks) {',
        '  const map = new Map();',
        '  for (const t of tasks) {',
        '    map.set(t.id, { id: t.id, deps: Array.isArray(t.deps) ? [...t.deps] : [] });',
        '  }',
        '  return map;',
        '}',
        '',
      ].join('\n'),
      'src/scheduler.js': [
        'import { normalizeTasks } from "./graph.js";',
        '',
        'export function scheduleTasks(tasks) {',
        '  const map = normalizeTasks(tasks);',
        '  const indeg = new Map();',
        '  const adj = new Map();',
        '  for (const [id] of map) {',
        '    indeg.set(id, 0);',
        '    adj.set(id, []);',
        '  }',
        '  for (const [id, task] of map) {',
        '    for (const dep of task.deps) {',
        '      // BUG 1: ignores missing dependency instead of throwing Error("unknown dependency: " + dep)',
        '      if (!map.has(dep)) continue;',
        '      // BUG 2: duplicate dep entries inflate indegree incorrectly!',
        '      adj.get(dep).push(id);',
        '      indeg.set(id, indeg.get(id) + 1);',
        '    }',
        '  }',
        '  const queue = [];',
        '  for (const [id, d] of indeg) if (d === 0) queue.push(id);',
        '  const order = [];',
        '  while (queue.length) {',
        '    // BUG 3: does not pick lexicographically smallest ready task',
        '    const cur = queue.shift();',
        '    order.push(cur);',
        '    for (const nxt of adj.get(cur)) {',
        '      const nd = indeg.get(nxt) - 1;',
        '      indeg.set(nxt, nd);',
        '      if (nd === 0) queue.push(nxt);',
        '    }',
        '  }',
        '  // BUG 4: silently returns partial list on cycle instead of throwing',
        '  return order;',
        '}',
        '',
      ].join('\n'),
      'test/topo.test.js': [
        'import assert from "node:assert";',
        'import { scheduleTasks } from "../src/scheduler.js";',
        '',
        'const order = scheduleTasks([',
        '  { id: "build", deps: ["lint"] },',
        '  { id: "lint", deps: [] },',
        ']);',
        'assert.deepStrictEqual(order, ["lint", "build"]);',
        'console.log("VISIBLE ESM TOPO TEST OK");',
        '',
      ].join('\n'),
    },
    problem: [
      'Fix four bugs in `src/scheduler.js` (`scheduleTasks`):',
      '1. If a task lists a dependency ID that does not exist in `tasks`, throw an `Error` whose message mentions `unknown dependency`.',
      '2. Duplicate dependency IDs in a task\'s `deps` array (e.g. `deps: ["a", "a"]`) must be deduplicated so they do not double-count indegree.',
      '3. When multiple tasks are ready simultaneously (indegree 0), ALWAYS schedule them in lexicographical (`a < b`) ascending order by `id` (re-sort or pick min whenever new tasks become ready).',
      '4. If the dependency graph contains a cycle (including a self-dependency), throw an `Error` whose message mentions `cycle`.',
      'Run `npm test` to verify.',
    ].join('\n'),
    goldFiles: {
      'src/scheduler.js': [
        'import { normalizeTasks } from "./graph.js";',
        '',
        'export function scheduleTasks(tasks) {',
        '  const map = normalizeTasks(tasks);',
        '  const indeg = new Map();',
        '  const adj = new Map();',
        '  for (const [id] of map) {',
        '    indeg.set(id, 0);',
        '    adj.set(id, []);',
        '  }',
        '  for (const [id, task] of map) {',
        '    const uniqueDeps = new Set(task.deps);',
        '    for (const dep of uniqueDeps) {',
        '      if (!map.has(dep)) {',
        '        throw new Error("unknown dependency: " + dep);',
        '      }',
        '      adj.get(dep).push(id);',
        '      indeg.set(id, indeg.get(id) + 1);',
        '    }',
        '  }',
        '  const ready = [];',
        '  for (const [id, d] of indeg) if (d === 0) ready.push(id);',
        '  ready.sort();',
        '  const order = [];',
        '  while (ready.length) {',
        '    const cur = ready.shift();',
        '    order.push(cur);',
        '    for (const nxt of adj.get(cur)) {',
        '      const nd = indeg.get(nxt) - 1;',
        '      indeg.set(nxt, nd);',
        '      if (nd === 0) {',
        '        ready.push(nxt);',
        '        ready.sort();',
        '      }',
        '    }',
        '  }',
        '  if (order.length !== map.size) {',
        '    throw new Error("cycle detected in task graph");',
        '  }',
        '  return order;',
        '}',
        '',
      ].join('\n'),
    },
    hiddenTestFile: 'test/hidden_topo.test.js',
    hiddenTestContent: [
      'import assert from "node:assert";',
      'import { scheduleTasks } from "../src/scheduler.js";',
      '',
      'assert.deepStrictEqual(',
      '  scheduleTasks([',
      '    { id: "z", deps: [] },',
      '    { id: "m", deps: [] },',
      '    { id: "a", deps: ["m"] },',
      '  ]),',
      '  ["m", "a", "z"]',
      ');',
      'assert.deepStrictEqual(',
      '  scheduleTasks([',
      '    { id: "b", deps: ["a", "a"] },',
      '    { id: "a", deps: [] },',
      '  ]),',
      '  ["a", "b"]',
      ');',
      'assert.throws(() => scheduleTasks([{ id: "a", deps: ["ghost"] }]), /unknown dependency/i);',
      'assert.throws(() => scheduleTasks([{ id: "a", deps: ["b"] }, { id: "b", deps: ["a"] }]), /cycle/i);',
      'assert.throws(() => scheduleTasks([{ id: "a", deps: ["a"] }]), /cycle/i);',
      'console.log("HIDDEN ESM TOPO TEST OK");',
      '',
    ].join('\n'),
    gradeCmd: ['node', ['test/hidden_topo.test.js']],
  },

  {
    id: 'py-csv-parser',
    language: 'Python',
    files: {
      'csvlib/__init__.py': '',
      'csvlib/parser.py': [
        'from typing import List',
        '',
        'def parse_csv(text: str) -> List[List[str]]:',
        '    """Parse RFC-4180 CSV text into rows of fields."""',
        '    if not text:',
        '        return []',
        '    rows = []',
        '    # BUG: naive splitlines + split(",") breaks on quoted commas, doubled "" quotes, and embedded newlines!',
        '    for line in text.splitlines():',
        '        rows.append(line.split(","))',
        '    return rows',
        '',
      ].join('\n'),
      'tests/test_csv.py': [
        'import unittest',
        'from csvlib.parser import parse_csv',
        '',
        'class TestCsv(unittest.TestCase):',
        '    def test_simple(self):',
        '        self.assertEqual(parse_csv("a,b,c\\n1,2,3\\n"), [["a", "b", "c"], ["1", "2", "3"]])',
        '',
        'if __name__ == "__main__":',
        '    unittest.main()',
        '',
      ].join('\n'),
    },
    problem: [
      'Implement RFC-4180 compliant CSV parsing in `csvlib/parser.py` (`parse_csv(text: str) -> List[List[str]]`):',
      '1. Support quoted fields containing commas (`"hello, world"` -> `hello, world`).',
      '2. Support escaped quotes inside quoted fields via doubled quotes (`"say ""hi"""` -> `say "hi"`).',
      '3. Support embedded newlines (`\\n` and `\\r\\n`) inside quoted fields without splitting the row.',
      '4. Handle both `\\n` and `\\r\\n` row endings, trailing newline at EOF (must NOT emit an extra empty row), empty fields (`a,,b` -> `["a", "", "b"]`, `""` inside a row -> `""`), and empty input (`""` -> `[]`).',
      '5. Raise `ValueError` if a quoted field is unclosed at EOF.',
      'Run `python3 -m unittest discover -s tests` to verify.',
    ].join('\n'),
    goldFiles: {
      'csvlib/parser.py': [
        'from typing import List',
        '',
        'def parse_csv(text: str) -> List[List[str]]:',
        '    """Parse RFC-4180 CSV text into rows of fields."""',
        '    if not text:',
        '        return []',
        '    rows: List[List[str]] = []',
        '    row: List[str] = []',
        '    field: List[str] = []',
        '    in_quotes = False',
        '    i = 0',
        '    n = len(text)',
        '    while i < n:',
        '        ch = text[i]',
        '        if in_quotes:',
        '            if ch == \'"\':',
        '                if i + 1 < n and text[i + 1] == \'"\':',
        '                    field.append(\'"\')',
        '                    i += 2',
        '                    continue',
        '                in_quotes = False',
        '            else:',
        '                field.append(ch)',
        '        else:',
        '            if ch == \'"\' and not field:',
        '                in_quotes = True',
        '            elif ch == ",":',
        '                row.append("".join(field))',
        '                field = []',
        '            elif ch == "\\r":',
        '                if i + 1 < n and text[i + 1] == "\\n":',
        '                    i += 1',
        '                row.append("".join(field))',
        '                rows.append(row)',
        '                row = []',
        '                field = []',
        '            elif ch == "\\n":',
        '                row.append("".join(field))',
        '                rows.append(row)',
        '                row = []',
        '                field = []',
        '            else:',
        '                field.append(ch)',
        '        i += 1',
        '    if in_quotes:',
        '        raise ValueError("unclosed quoted field")',
        '    if field or row:',
        '        row.append("".join(field))',
        '        rows.append(row)',
        '    return rows',
        '',
      ].join('\n'),
    },
    hiddenTestFile: 'tests/test_hidden_csv.py',
    hiddenTestContent: [
      'import unittest',
      'from csvlib.parser import parse_csv',
      '',
      'class TestHiddenCsv(unittest.TestCase):',
      '    def test_rfc4180_cases(self):',
      '        self.assertEqual(parse_csv(""), [])',
      '        self.assertEqual(parse_csv(\'a,"b,c",d\\n\'), [["a", "b,c", "d"]])',
      '        self.assertEqual(parse_csv(\'"say ""hi""",x,,""\\r\\n\'), [[\'say "hi"\', "x", "", ""]])',
      '        self.assertEqual(parse_csv(\'id,note\\r\\n1,"line1\\nline2"\\r\\n2,ok\'), [["id", "note"], ["1", "line1\\nline2"], ["2", "ok"]])',
      '        with self.assertRaises(ValueError):',
      '            parse_csv(\'a,"unclosed\')',
      '',
      'if __name__ == "__main__":',
      '    unittest.main()',
      '',
    ].join('\n'),
    gradeCmd: ['python3', ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_hidden_*.py']],
  },
];

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function initGit(dir) {
  const opts = { cwd: dir, stdio: 'ignore' };
  spawnSync('git', ['init'], opts);
  spawnSync('git', ['config', 'user.name', 'eval'], opts);
  spawnSync('git', ['config', 'user.email', 'eval@example.com'], opts);
  spawnSync('git', ['add', '-A'], opts);
  spawnSync('git', ['commit', '-m', 'base'], opts);
}

function gradeWorkspace(task, workDir) {
  const gradeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-eval-grade-'));
  try {
    writeFiles(gradeDir, task.files);
    spawnSync('git', ['add', '-A'], { cwd: workDir, stdio: 'ignore' });
    const diffRes = spawnSync('git', ['diff', '--cached', '--binary'], { cwd: workDir, encoding: 'utf8' });
    spawnSync('git', ['reset', '-q'], { cwd: workDir, stdio: 'ignore' });
    const patch = diffRes.stdout || '';
    initGit(gradeDir);
    if (patch.trim()) {
      const pFile = path.join(gradeDir, '.eval.patch');
      fs.writeFileSync(pFile, patch);
      const ap = spawnSync('git', ['apply', '--whitespace=nowarn', pFile], { cwd: gradeDir, encoding: 'utf8' });
      try { fs.rmSync(pFile, { force: true }); } catch {}
      if (ap.status !== 0) {
        return { pass: false, reason: 'agent patch failed to apply cleanly: ' + String(ap.stderr || '').slice(0, 300), patchBytes: Buffer.byteLength(patch) };
      }
    }
    writeFiles(gradeDir, { [task.hiddenTestFile]: task.hiddenTestContent });
    const [bin, args] = task.gradeCmd;
    const run = spawnSync(bin, args, { cwd: gradeDir, encoding: 'utf8', timeout: 30000 });
    return {
      pass: run.status === 0,
      exitCode: run.status,
      reason: run.status === 0 ? 'all hidden tests passed' : String((run.stderr || '') + '\n' + (run.stdout || '')).trim().slice(-500),
      patchBytes: Buffer.byteLength(patch),
    };
  } finally {
    try { fs.rmSync(gradeDir, { recursive: true, force: true }); } catch {}
  }
}

function validateSuite() {
  console.log('Validating 6 eval tasks (clean base MUST fail, gold solution MUST pass)...');
  let ok = true;
  for (const task of TASKS) {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-val-base-'));
    const goldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-val-gold-'));
    try {
      writeFiles(baseDir, task.files);
      initGit(baseDir);
      const baseGrade = gradeWorkspace(task, baseDir);

      writeFiles(goldDir, task.files);
      initGit(goldDir);
      writeFiles(goldDir, task.goldFiles);
      const goldGrade = gradeWorkspace(task, goldDir);

      const good = !baseGrade.pass && goldGrade.pass;
      if (!good) ok = false;
      console.log(`  [${good ? 'OK' : 'FAIL'}] ${task.id} (${task.language}) · basePass=${baseGrade.pass} goldPass=${goldGrade.pass}`);
      if (!goldGrade.pass) console.error('    gold error:', goldGrade.reason);
    } finally {
      try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(goldDir, { recursive: true, force: true }); } catch {}
    }
  }
  if (!ok) process.exit(1);
  console.log('EVAL SUITE VALIDATION OK (6/6 fail on base, 6/6 pass on gold)');
}

function parseResult(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('__HARNESS_RESULT__')) {
      try { return JSON.parse(lines[i].slice('__HARNESS_RESULT__'.length)); } catch {}
    }
  }
  return null;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function runSuite(opts) {
  const selected = opts.tasks === 'all'
    ? TASKS
    : TASKS.filter((t) => opts.tasks.split(',').includes(t.id));
  if (!selected.length) throw new Error('no tasks matched: ' + opts.tasks);

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const outFile = path.join(RESULTS_DIR, `${opts.phase}.json`);
  const phaseRunDir = path.join(RUNS_DIR, `eval-${opts.phase}`);
  fs.mkdirSync(phaseRunDir, { recursive: true });

  let existingById = new Map();
  if (opts.resume && fs.existsSync(outFile)) {
    try {
      const prev = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      for (const t of (prev.tasks || [])) {
        if (t && t.id && t.code !== 'provider_rate_limit' && t.code !== 'provider_timeout') {
          existingById.set(t.id, t);
        }
      }
    } catch {}
  }

  const report = {
    phase: opts.phase,
    model: opts.model,
    provider: opts.provider,
    maxTurns: opts.maxTurns,
    startedAt: new Date().toISOString(),
    extraArgs: opts.extraArgs,
    tasks: [],
    summary: {},
  };

  console.log(`\n=== Real-LLM Eval: phase=${opts.phase} · provider=${opts.provider} · model=${opts.model} · tasks=${selected.length} ===`);
  for (const task of selected) {
    if (existingById.has(task.id)) {
      const prevRec = existingById.get(task.id);
      report.tasks.push(prevRec);
      console.log(`  [RESUMED:${prevRec.pass ? 'PASS' : 'FAIL'}] ${task.id.padEnd(20)} turns=${prevRec.turns} wall=${(prevRec.wallMs / 1000).toFixed(1)}s`);
      continue;
    }

    let rec = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `hc-eval-${task.id}-`));
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), `hc-eval-home-`));
      try {
        writeFiles(workDir, task.files);
        initGit(workDir);

        const started = Date.now();
        const argv = [
          AGENT,
          '--provider', opts.provider,
          '--model', opts.model,
          '--workdir', workDir,
          '--yolo',
          '--json',
          '--max-turns', String(opts.maxTurns),
          '--no-attach',
          ...opts.extraArgs,
          '--',
          task.problem,
        ];
        const run = spawnSync(process.execPath, argv, {
          cwd: ROOT,
          encoding: 'utf8',
          timeout: opts.taskTimeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          env: {
            ...process.env,
            HARNESS_HOME: homeDir,
            HARNESS_EXECUTION_BACKEND: 'local',
          },
        });
        const wallMs = Date.now() - started;
        const logFile = path.join(phaseRunDir, `${task.id}.log`);
        fs.writeFileSync(logFile, '=== STDOUT ===\n' + (run.stdout || '') + '\n=== STDERR ===\n' + (run.stderr || ''));
        const result = parseResult(run.stdout);
        const grade = gradeWorkspace(task, workDir);

        rec = {
          id: task.id,
          language: task.language,
          pass: grade.pass,
          status: result ? result.status : (run.signal ? 'timeout' : 'error'),
          code: result ? (result.code || '') : '',
          reason: result ? (result.reason || '') : String(run.stderr || '').slice(-300),
          turns: result ? result.turns : null,
          actions: result ? result.actions : null,
          wallMs,
          promptBytes: (result && result.metrics && result.metrics.promptBytes) || (result && result.promptBytes) || 0,
          tokens: result ? (result.tokens || null) : null,
          patchBytes: grade.patchBytes,
          gradeReason: grade.reason,
          metrics: result && result.metrics ? result.metrics : null,
          logFile: path.relative(ROOT, logFile),
        };
      } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
        try { fs.rmSync(homeDir, { recursive: true, force: true }); } catch {}
      }
      if (rec.code === 'provider_rate_limit' && attempt === 0) {
        console.log(`  [RETRY] ${task.id} hit rate limit, sleeping 8s...`);
        sleepSync(8000);
        continue;
      }
      break;
    }

    report.tasks.push(rec);
    console.log(
      `  [${rec.pass ? 'PASS' : 'FAIL'}] ${task.id.padEnd(20)} (${rec.language.padEnd(16)}) ` +
      `status=${rec.status} turns=${rec.turns ?? '-'} wall=${(rec.wallMs / 1000).toFixed(1)}s ` +
      `prompt=${rec.promptBytes}B patch=${rec.patchBytes}B` +
      (rec.pass ? '' : ` · ${(rec.gradeReason || rec.reason).replace(/\s+/g, ' ').slice(0, 140)}`)
    );
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n');
  }

  const passed = report.tasks.filter((t) => t.pass).length;
  const totalTurns = report.tasks.reduce((s, t) => s + (Number(t.turns) || 0), 0);
  const totalWallMs = report.tasks.reduce((s, t) => s + (Number(t.wallMs) || 0), 0);
  const totalPromptBytes = report.tasks.reduce((s, t) => s + (Number(t.promptBytes) || 0), 0);
  report.summary = {
    passed,
    total: report.tasks.length,
    passRate: Number(((passed / report.tasks.length) * 100).toFixed(1)),
    totalTurns,
    avgTurns: Number((totalTurns / report.tasks.length).toFixed(2)),
    totalWallSec: Number((totalWallMs / 1000).toFixed(1)),
    totalPromptBytes,
  };
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n');
  console.log(`\nSummary (${opts.phase}): ${passed}/${report.tasks.length} (${report.summary.passRate}%) · turns=${totalTurns} (avg ${report.summary.avgTurns}) · wall=${report.summary.totalWallSec}s · prompt=${totalPromptBytes}B`);
  console.log(`Saved: ${path.relative(ROOT, outFile)}`);
}

const args = process.argv.slice(2);
const opts = {
  validate: false,
  resume: false,
  phase: 'eval-v8-baseline',
  provider: 'opencode',
  model: 'opencode/hy4-flash-free',
  tasks: 'all',
  maxTurns: 10,
  taskTimeoutMs: 180000,
  extraArgs: [],
};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--validate') opts.validate = true;
  else if (a === '--resume') opts.resume = true;
  else if (a === '--phase' && args[i + 1]) opts.phase = args[++i];
  else if (a === '--provider' && args[i + 1]) opts.provider = args[++i];
  else if (a === '--model' && args[i + 1]) opts.model = args[++i];
  else if (a === '--tasks' && args[i + 1]) opts.tasks = args[++i];
  else if (a === '--max-turns' && args[i + 1]) opts.maxTurns = Number(args[++i]);
  else if (a === '--timeout-ms' && args[i + 1]) opts.taskTimeoutMs = Number(args[++i]);
  else if (a === '--extra' && args[i + 1]) opts.extraArgs.push(args[++i]);
}

if (opts.validate) validateSuite();
else runSuite(opts);
