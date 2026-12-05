# harness-core v6 — HYPER-ENGINE

Comprehensive architecture, CLI/tool additions, enterprise offline safety guarantees, and measured benchmarks for the v5 + v6 upgrades over `bacb391` (v4).

> **Enterprise & Air-Gapped Safety:** Zero new npm dependencies were added (`package.json` still contains only `playwright-core`, `ink`, `react`). All v5 & v6 modules rely strictly on built-in Node.js modules (`fs`, `path`, `crypto`, `child_process`, `net`, `os`, `vm`, `url`). Zero telemetry, zero analytics, zero auto-updates. Default `--provider edge` communicates exclusively over local loopback CDP (`http://127.0.0.1:9222`) to your signed-in M365 Copilot session, while `.cursorignore`, `SECRET_RE`, and `scrubSecrets()` block `.env`, keys, certificates, and credentials from ever being indexed, read, diffed, or attached.

---

## Core v6 Breakthroughs

1. **Lazy-Load Playwright (`agent.js`)**
   - `loadPlaywright()` defers loading `playwright-core` (`~171ms`) until `--provider edge` / `--mock` is actually used, speeding up non-Edge CLI commands, `--map`, `--search`, `--grep`, `--provider api|opencode`, and subagents.
2. **Hyper-Speed Search, Binary `HCT3` Trigram & Nanosecond Walk Cache (`repo-search.js`, `code-intel.js`)**
   - Zero-alloc ASCII fast tokenizer + in-place `tokenizeIntoTfMap` + `fastHash64` chunk digests.
   - Directory `mtimeNs`/`ctimeNs` cached `walk()` with atomic-edit directory signature refresh (`refreshWalkCacheForModifiedDir`).
   - Compact `HCT3` binary trigram Bloom serialization (zero-copy `Buffer.subarray` slices) + precomputed `Int32Array` bit-check pairs.
   - Warm O(1) `codeIntel.peekSymbol()` + cached Personalized PageRank scores.
3. **Warm Persistent Index Daemon (`index-daemon.js`)**
   - Short Unix domain socket (`/tmp/hc-d-<hash16>.sock`) keeps BM25F inverted index, `HCT3` trigram index, PageRank graph, and symbol map warm in RAM across CLI calls, updated live via `fs.watch`.
   - CLI: `node agent.js --daemon start|status|stop` (and automatic opportunistic RPC on `--search`, `--grep`, `--map`, `--outline`).
4. **Hybrid Semantic + Concept Graph + RRF Search (`semantic-index.js`)**
   - Bidirectional engineering concept graph + character 4-gram / subword sparse TF-IDF cosine scorer + Reciprocal Rank Fusion (`fuseRRF`), plus optional `HARNESS_EMBED_URL` dense adapter.
5. **Symbol-Level Editing & Multi-File Atomic Transactions (`patch-engine.js`, `repo-tools.js`)**
   - 6-tier surgical find/replace cascade + self-healing unified diff relocation + symbol replacement: `{ path, symbol, replace, kind?, line? }`.
   - `repo.apply_transaction`: Phase 1 validates & runs `quickSyntaxCheck` on ALL files in RAM before touching disk (0 writes on failure); Phase 2 commits atomically; Phase 3 optionally runs LSP diagnostics & `verifyCommand` with automatic full rollback on failure.
6. **Zero-Dep Persistent LSP Client Pool (`lsp-client.js`)**
   - Stdio JSON-RPC 2.0 client supporting `typescript-language-server`, `basedpyright`/`pyright`, `gopls`, `rust-analyzer`, `clangd`, or custom `HARNESS_LSP_SERVERS`.
   - `lsp.query` (`diagnostics`, `definition`, `references`, `hover`, `symbols`, `status`) + optional 0-turn post-patch diagnostics (`lspDiagnostics: true` or `HARNESS_LSP=1`).
7. **Native Tool Calling, Speculative SSE Prefetch & 3-Point KV Caching (`api-provider.js`, `context-engine.js`)**
   - Native tool calling schemas (`--native-tools` / `HARNESS_NATIVE_TOOLS=1`) across OpenAI, Anthropic (system + static prefix/tools + last user `cache_control: ephemeral` + optional `thinking`), and Gemini (`thinkingConfig`).
   - `onToolCallReady` executes safe read tools during SSE streaming while later chunks are still arriving.
   - `splitPrefixStablePrompt` locks immutable prefix across turns (`staticHash`) + `chooseTurnProfile` adaptive reasoning effort.
8. **Warm Persistent Bash Session (`shell-session.js`)**
   - `--persistent-shell` / `HARNESS_PERSISTENT_SHELL=1` keeps `/bin/bash --noprofile --norc` warm across turns, preserving `cwd`/`export` state with cryptographic exit markers and clean timeout respawn.
9. **APFS CoW Snapshots & Best-of-N Parallel Patch Racing (`subagents.js`)**
   - Uses `COPYFILE_FICLONE` copy-on-write on macOS untracked copies + clean-tree fast snapshot.
   - `agent.race`: launches N candidate strategies concurrently in isolated snapshots, verifies with `verifyCommand`, immediately aborts slower/failing candidates on first pass, and auto-applies winning `git diff`.
10. **Context Engine, Loop Guard, TUI & Policy Fixes (`context-engine.js`, `loop-guard.js`, `tui.mjs`, `policy.js`, `workspace-exec.js`)**
    - Zero-turn `AUTO-ORIENTATION`, Maven/TAP/Jest/Pytest/Go/Cargo log distillation (−95.8% bytes), semantic stagnation/oscillation/thrash loop guard, revision-keyed test cache + targeted test filters, `checkpoint.diff` + pruning, TUI `/grep`, `/map`, `/outline`, `/checkpoints`, `/rewind`, `/history`, `/stats`, and fixed `policy.decide('repo.explore')` denial bug.

---

## File Changelog (`v4 bacb391` → `v6`)

- **New runtime modules**: `code-intel.js`, `patch-engine.js`, `api-provider.js`, `dag-executor.js`, `context-engine.js`, `loop-guard.js`, `index-daemon.js`, `semantic-index.js`, `lsp-client.js`, `shell-session.js`
- **Upgraded core modules**: `agent.js`, `repo-search.js`, `repo-tools.js`, `call-hierarchy.js`, `workspace-exec.js`, `project-commands.js`, `subagents.js`, `context-ledger.js`, `rules.js`, `policy.js`, `ignore.js`, `checkpoints.js`, `session-index.js`, `opencode-provider.js`, `tui.mjs`, `package.json`
- **New tests, benchmarks & docs**: `test/v5-supercharge.js`, `test/v6-hyper.js`, `bench/perf-bench.js`, `bench/ab-v4-vs-v5.js`, `bench/abc-v4-v5-v6.js`, `V5-UPGRADE.md`, `V6-HYPER.md`, `README.md`

---

## Measured A/B Benchmark (`node bench/abc-v4-v5-v6.js`, `task-416` clean run)

500-file multi-language repository (JS, Java, Python + tests), Apple Silicon, Node `v25.2.1`:

| Metric | v4 (`bacb391`) | v6 (`HYPER-ENGINE`) | Speedup / Gain |
|---|---:|---:|---|
| **Cross-Process Grep** (CLI spawn vs Daemon RPC) | `357.58 ms` | `0.73 ms` | **489.8x faster** |
| **`repo.symbol` Lookup (p50)** | `8.97 ms` *(Java missed)* | `0.03 ms` *(Java found)* | **299.0x faster** |
| **BM25 Warm Search (p50)** | `137.95 ms` | `1.44 ms` | **95.8x faster** |
| **`repo.locate` (JS, p50)** | `157.74 ms` | `2.32 ms` | **68.0x faster** |
| **`repo.map` (PageRank, p50)** | `4.20 ms` | `0.07 ms` | **60.0x faster** |
| **`regex` Grep (Node backend, p50)** | `9.37 ms` | `0.68 ms` | **13.8x faster** |
| **`repo.references` (p50)** | `8.42 ms` | `0.63 ms` | **13.4x faster** |
| **Repeat `workspace.test` (unchanged rev)** | `263.5 ms` | `23.6 ms` | **11.2x faster** |
| **Literal Grep after 1-file Patch (p50)** | `4.65 ms` | `1.22 ms` | **3.81x faster** |
| **20 Bash Commands (`spawn` vs PersistentShell)** | `28.7 ms` | `7.9 ms` | **3.63x faster** |
| **CLI Cold Boot (`--search`)** | `357.58 ms` | `127.49 ms` (`--map`: `80 ms`) | **2.80x faster** |
| **BM25 Cold Build** | `155.10 ms` | `100.87 ms` | **1.54x faster** |
| **SSE Stream + Read Tool Overlap** | `232.8 ms` | `177.6 ms` | **1.31x faster** |
| **Zero-Overlap Conceptual Recall** | `false` (`none`) | `true` (`src/js/payment_guard.js`) | **Semantic RRF active** |
| **`policy.decide('repo.explore')`** | `false` | `true` | **Fixed** |

---

## Verification

- `npm test`: **22/22 suites passed** (exit `0`), including `test/v5-supercharge.js`, `test/v6-hyper.js`, `test/instant-grep.js`, `test/fast-scan.js`, `test/repo-tools.js`, `test/batch-search.js`, `test/e2e-mock.js`, `test/mcp-smoke.js`, `test/regression.js`, and `test/pty-tui.js`.
- `node bench/fixtures/run-fixture.js`: **FIXTURE SCORE `1/1`** (exit `0`).
- `node bench/abc-v4-v5-v6.js`: exited `0`.
