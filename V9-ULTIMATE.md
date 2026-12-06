# Harness v9 Ultimate — Defense-in-Depth Sandbox, Native Multi-Turn Tool Protocol & Empirical Real-LLM Evals

Zero external npm dependencies (`playwright-core`, `ink`, `react` only). Every security, observability, code-intelligence, modularization, and provider reliability improvement uses pure Node.js built-ins and OS kernel primitives.

## 1. Real-LLM Benchmark Methodology & Empirical Progression (`opencode/hy4-flash-free`)

Created [`bench/eval-real-suite.js`](./bench/eval-real-suite.js): 6 isolated multi-language coding tasks with hidden grader verification (verified `EVAL SUITE VALIDATION OK (6/6 fail on base, 6/6 pass on gold)`):
- `js-lru-ttl-cache` (JavaScript CJS): LRU recency promotion, expired purge before eviction, `<=` expiration boundary
- `py-semver-matcher` (Python `unittest`): SemVer 2.0.0 prerelease/release precedence & `^0.x`/`^1.x` caret bounds
- `java-ring-buffer` (Java): full-buffer `pushOverwrite` `head` advancement & wrap-around non-mutating `snapshot()`
- `rust-interval-merger` (Rust): touching interval merge (`next.start == prev.end`), nested end preservation, inverted bounds
- `esm-topo-scheduler` (JavaScript ESM): unknown dep error, duplicate dep deduplication, lexicographical tie-breaking, cycle detection
- `py-csv-parser` (Python `unittest`): RFC 4180 escaped quotes (`""`), quoted delimiters/newlines, jagged row handling

### Measured Progression (`opencode/hy4-flash-free`, `--max-turns 10`)

| Phase | Score | Total Turns (Avg) | Wall Time | Prompt Bytes | Root Diagnosis & Outcome |
|---|---:|---:|---:|---:|---|
| `eval-v8-baseline` *(pre-v9)* | **3/6 (50.0%)** | `10` (`1.67`) | `177.0s` | *(logged in session)* | `py-semver-matcher`, `rust-interval-merger`, `esm-topo-scheduler` died at Turn 0 with `provider_empty` (`tool_use` ignored). |
| `eval-v9-cand1` *(pre-trace fixes)* | **2/6 (33.3%)** | `4` (`0.67`) | `121.8s` | `19,562 B` | 4/6 tasks emitted OpenCode 1.19 `tool_use` (`read`), ignored by `ev.type === 'tool'` parser -> Turn-0 `provider_empty`. |
| `eval-v9-iter2` *(tool_use compat + cmds)* | **5/6 (83.3%)** | `43` (`7.17`) | `613.6s` | `83,815 B` | 0 Turn-0 deaths (`py-semver`, `java`, `rust`, `esm-topo`, `py-csv` PASS); `js-lru-ttl-cache` trapped in 10-turn OpenCode `read` session loop. |
| `eval-v9-iter3` *(session reset + prompt)* | **6/6 (100.0%)** | `23` (`3.83`) | `319.1s` | `73,661 B` | **All 6 languages PASS** (`3-5` turns each; −48% wall time and −46.5% turns vs `iter2`). |

Saved reproducible JSON reports: [`bench/results/eval-v8-baseline.json`](./bench/results/eval-v8-baseline.json) · [`bench/results/eval-v9-cand1.json`](./bench/results/eval-v9-cand1.json) · [`bench/results/eval-v9-iter2.json`](./bench/results/eval-v9-iter2.json) · [`bench/results/eval-v9-iter3.json`](./bench/results/eval-v9-iter3.json).

## 2. Core v9 Engineering Upgrades

### A. Defense-in-Depth OS Kernel Sandbox ([`os-sandbox.js`](./os-sandbox.js), [`workspace-exec.js`](./workspace-exec.js), [`shell-session.js`](./shell-session.js), [`hooks.js`](./hooks.js), [`repo-tools.js`](./repo-tools.js), [`agent.js`](./agent.js))
- **Host Secret Read-Denial**: `HOST_SECRET_READ_PATHS` (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.netrc`, `.npmrc`, `.pypirc`, `Library/Keychains`, `.config/gcloud`, `.config/gh`) plus custom `extraDenyReadPaths` kernel-enforced in both `readonly` and `isolated` modes across macOS Seatbelt and Linux `bwrap`.
- **Kernel `--no-network` (`HARNESS_NO_NETWORK=1`)**: blocks outbound/inbound/bind IP networking inside Seatbelt and `--unshare-net` inside `bwrap` while keeping `AF_UNIX` local IPC sockets working cleanly (`probeSandbox()` reports `{ available, backend, bin, readProtect, networkBlock }`).
- **Full Subprocess Coverage**: `osSandbox.wrapCommand` now guards all execution paths — `executeScript`, `workspace-exec.js` (`runTest`, `runDiagnostics`, `startTestJob`, `repo.fix_verify`), `PersistentShell` (allowed in `readonly`/`isolated`), and synchronous/async `hooks.js` lifecycle hooks.

### B. Native Multi-Turn Tool Protocol ([`api-provider.js`](./api-provider.js), [`agent.js`](./agent.js))
- Structured `{ role: 'assistant', content, toolCalls }` and `{ role: 'tool', toolResults }` message serialization across all three dialects:
  - **OpenAI**: `tool_calls` + `role: 'tool'` with `tool_call_id`
  - **Anthropic**: `tool_use` + `tool_result` merged cleanly into strict user/assistant alternation (preserving `is_error` and 3-breakpoint KV caching)
  - **Gemini**: `functionCall` + `functionResponse` parts
- Pair-safe `trimHistory()` never orphans `role: 'tool'` or splits `assistant(toolCalls)` from its matching `tool` response.
- Exported `buildOpenAiRequest`, `buildAnthropicRequest`, `buildGeminiRequest`, and `sendToolResults()`, wired into `agent.js` via non-enumerable `state._pendingNativeToolResults`.

### C. Run Observability ([`run-metrics.js`](./run-metrics.js), [`agent.js`](./agent.js), [`tui.mjs`](./tui.mjs))
- Phase & tool telemetry tracking (`llmWaitMs`, `toolExecMs`, `testRunMs`, `verifyMs`, `reviewMs`, `execMs`, `toolMs`, `parallelSavedMs`, `sandboxedCalls`, `toolBreakdown`, token counts, `cacheHitRatio`).
- CLI `--report` (`HARNESS_REPORT=1`) and TUI `/stats` render `runMetrics.formatMetricsReport()`.

### D. Monorepo Scale, Code-Intel Depth & Modular `agent.js` ([`repo-search.js`](./repo-search.js), [`code-intel.js`](./code-intel.js), [`cli-args.js`](./cli-args.js), [`verifier.js`](./verifier.js), [`edge-cdp.js`](./edge-cdp.js))
- Configurable `HARNESS_MAX_WALK_FILES` (default `20,000`), `dirSigs` cap `6,000`, priority traversal of source roots (`src`, `lib`, `packages`, `apps`, `cmd`, `internal`, `pkg`, `core`) ahead of `docs`/`examples`/`fixtures`.
- Configurable `HARNESS_MAX_CACHED_FILES` (`12,000`) & `HARNESS_MAX_GRAPH_FILES` (`10,000`) plus extraction for JS/TS barrel re-exports (`export { a, b as c } from`, `export * as ns from`, `namespace`), Rust `impl` & `macro_rules!`, Python constants & `@decorator` preservation, and Java/Kotlin inline annotations (`@Override public ...`).
- Cleanly extracted zero-circular modules from `agent.js`: [`cli-args.js`](./cli-args.js), [`verifier.js`](./verifier.js), and [`edge-cdp.js`](./edge-cdp.js), preserving 100% of `agent.js` exports.

### E. Trace-Driven OpenCode & Command Fixes ([`opencode-provider.js`](./opencode-provider.js), [`project-commands.js`](./project-commands.js), [`context-engine.js`](./context-engine.js))
- `opencode-provider.js`: parses `ev.type === 'tool_use'` (`id`, `tool`, `status`, `input`, `output`), avoids ambiguous ``` ```tool JSON ``` syntax that triggered OpenCode XML function calls, and coordinates with `agent.js` compat `repo.read` translation + clean OpenCode session reset so `hy4-flash-free` never loops on native `read`.
- `project-commands.js`: standalone auto-detection for Python `unittest`, Rust (`rustc --test src/lib.rs`), and Java (`javac`/`java *Test.java`) when no manifest exists.
- `context-engine.js`: ensures compact repos (`<= 24` files) surface both `src` and `test` paths in `AUTO-ORIENTATION`.
