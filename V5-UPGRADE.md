# harness-core v5 — High-Performance Agent Harness Architecture

`harness-core` v5 upgrades the local agent runtime across search/code intelligence, edit reliability, native LLM transport, parallel DAG execution, context engineering, self-healing loop control, and test/diagnostics speed — with **zero new external dependencies** and 100% backward compatibility across all 21 test suites.

## 1. Core Architectural Pillars

| Pillar | New / Upgraded Modules | What Changed |
|---|---|---|
| **Hyper-Speed Local Code Intelligence** | `repo-search.js`, `code-intel.js`, `call-hierarchy.js`, `ignore.js` | Pre-tokenized in-memory inverted BM25F index + `symIndex` + file-level path index; zero-alloc ASCII fold & single-pass Bloom trigram; Zoekt-style **regex literal-extraction trigram prefiltering**; grouped trigram union scan; surgical single-file trigram/intel updates on patch; multi-language symbols, imports, `repo.outline`, PageRank-ranked `repo.map`, and multi-language `call-hierarchy` (JS/TS, Java/Kotlin, Python, Go, Rust, C/C++, Svelte/Vue); memoized ignore matcher. |
| **6-Tier Surgical Patch Engine** | `patch-engine.js`, `repo-tools.js` | Exact → EOL-normalized → trailing-ws trimmed → indentation-flexible (with auto-reindent) → whitespace-collapsed → anchor-bounded fuzzy block cascade (strict uniqueness enforced); **self-healing unified diff** (`git apply --recount` + pure-JS fuzzy hunk locator); actionable `closestMatches` near-miss hints on failure; **hashline** read/edit verification (`hashlines: true`, `startHash`/`endHash`); `dryRun` preview; instant post-patch JSON/JS syntax verification. |
| **Native Streaming API Provider & Fast Transports** | `api-provider.js`, `opencode-provider.js`, `agent.js` | Zero-dependency HTTP/SSE provider (`--provider api\|openai\|anthropic\|gemini`) with native **Anthropic prompt caching** (`cache_control: ephemeral`), real-time `provider.delta` streaming, TTFT & tokens/sec telemetry, exponential backoff + jitter + `Retry-After`, per-model `CircuitBreaker`, and role-based model routing (`HARNESS_MODEL_EXPLORE`, `HARNESS_MODEL_REVIEW`, `HARNESS_MODEL_COMPACT`). OpenCode CLI also streams NDJSON live; Edge CDP uses single-roundtrip DOM queries and adaptive settle polling. |
| **Parallel DAG Action Scheduler & Fast Subagents** | `dag-executor.js`, `subagents.js`, `policy.js`, `repo-tools.js` | Multi-action envelope (`actions[]`, up to 12 actions) automatically runs consecutive read actions in **parallel waves** (up to 6 concurrent) with ordered write/process barriers and **`$ref:id.path` / `$prev.path` / `${{id.path}}` variable piping** in a single LLM turn. Fixes missing `repo.explore` in `policy.js`, memoizes policy permissions, adds `planner` subagent role, skips redundant git diff/apply on clean worktrees, and symlinks dependency caches (`node_modules`, `.venv`, `target`, `.gradle`). |
| **Zero-Turn Auto-Orientation & Context Distillation** | `context-engine.js`, `context-ledger.js` | Sub-5ms offline goal prefetch (`AUTO-ORIENTATION`) injects exact `path:line (symbol)` and related test paths into Turn 1 (emits 0 bytes for trivial goals). Output distiller strips Maven/Gradle/npm/passing-test noise and extracts `file:line` error anchors before truncation. `context-ledger.js` deduplicates unchanged `repo.read` ranges in the same epoch and tracks token pressure for deterministic working-memory compaction. |
| **Semantic Loop Guard & Wired Auto-Memory** | `loop-guard.js`, `rules.js`, `agent.js` | Normalizes timestamps/durations/PIDs/tmp paths to detect semantic stagnation, A-B-A-B oscillations, file edit thrashing (citing latest checkpoint ID), and zero-hit search spirals. Automatically records verified failure → fix pairs into `.harness/memory/failures.jsonl` with tokenized relevance retrieval. |
| **Targeted Tests, Revision Cache & Hardened Runtime** | `workspace-exec.js`, `project-commands.js`, `checkpoints.js`, `session-index.js`, `agent.js` | Targeted single-test execution (`filter`/`file`) for Maven/Gradle/Pytest/Go/Cargo/npm; revision-keyed test & diagnostics result cache; running background job deduplication; Rust/Go/Python/Jest/Vitest/Pytest/Mocha/Gradle parsers; pnpm/yarn/bun/pyproject detection; parallel verification checks; OOM-proof bounded bash capture (16 MB disk cap + 512 KB head/tail memory cap); `checkpoint.diff` + 40-checkpoint retention pruning; mtime-sorted session history search. |
| **Upgraded TUI & CLI** | `tui.mjs`, `agent.js` | New CLI flags: `--provider api\|anthropic\|openai\|gemini`, `--api-base`, `--outline <file>`, `--map [query]`. New TUI commands: `/grep`, `/map`, `/outline`, `/checkpoints`, `/rewind`, `/history`, `/stats`. |

## 2. Quick Usage Examples

```bash
# Native streaming API provider (OpenAI / Anthropic / Gemini / OpenRouter / DeepSeek / Ollama)
export ANTHROPIC_API_KEY='...'
node agent.js --provider anthropic --model claude-sonnet-4-5 "fix the parser bug"

export OPENAI_API_KEY='...'
node agent.js --provider openai --model gpt-5 "implement feature X"

# Custom OpenAI-compatible endpoint (DeepSeek, OpenRouter, vLLM, Ollama)
node agent.js --provider api --api-base http://127.0.0.1:11434/v1 --model qwen3-coder "refactor module"

# Instant code intelligence CLI
node agent.js --outline agent.js
node agent.js --map "patch"
node agent.js --grep "applyFindReplace"

# Run full test suite & performance benchmark
npm test
npm run bench:perf
```
