# Edge Copilot terminal harness (v10 — Max)

Let Edge Copilot (or any OpenAI / Anthropic / Gemini / OpenCode / internal LLM gateway) write bash or invoke native typed repo tools, run them inside an OS kernel sandbox on your machine, and send the distilled output back into the chat — repeating until verified and complete.

**Zero new npm dependencies** (`playwright-core`, `ink`, `react` only — all v5–v10 engines, kernel sandboxing, native multi-turn tool protocols, APFS scaling, dry-run patching, and run observability use pure Node.js built-ins; safe for restricted corporate / internal-registry machines).

```
Edge Copilot / API / OpenCode  ──block / native tools──►  agent.js (sandboxed)  ──bash / tools──►  WORKDIR
            ▲                                                                                         │
            └──────────────────────── distilled stdout/stderr + structured tool_result ──────────────┘
```

This does not use an official API in default `--provider edge` mode. The harness drives Copilot web through local CDP (`127.0.0.1:9222`, Playwright), so it uses the already signed-in Edge profile and needs no private DOM API.

## What's New in v10 Max

Full v10 architecture & empirical trace breakdown: [V10-MAX.md](./V10-MAX.md) · Previous releases: [V5-UPGRADE.md](./V5-UPGRADE.md) · [V6-HYPER.md](./V6-HYPER.md) · [V7-HARDENING.md](./V7-HARDENING.md) · [V8-ZERO-FLAW.md](./V8-ZERO-FLAW.md) · [V9-ULTIMATE.md](./V9-ULTIMATE.md).

- **MCP Sandbox & Flag Parity** ([mcp-server.js](./mcp-server.js)): `copilot_run` supports `mode:"isolated"`, `noNetwork` (`--no-network`), `report` (`--report`), `persistentShell` (`--persistent-shell`), and validated `worktree` (`--worktree <path>`); `copilot_status` reports live `osSandbox.probeSandbox()` capabilities (`available`, `backend`, `readProtect`, `networkBlock`) and effective `HARNESS_MODE`.
- **Modular Agent Core & macOS `compatReads` Fix** ([prompt-builder.js](./prompt-builder.js), [copilot-dom.js](./copilot-dom.js), [agent.js](./agent.js)): Extracted pure protocol/prompt helpers and parameterized Edge/Copilot DOM helpers with zero circular requires while preserving 100% of `agent.js` exports; added `resolveCompatReadPath()` for `/var` vs `/private/var` symlink safety.
- **macOS APFS Case-Insensitivity, C/TS/Go Code Intel & Dry-Run Patching** ([context-ledger.js](./context-ledger.js), [repo-search.js](./repo-search.js), [code-intel.js](./code-intel.js), [patch-engine.js](./patch-engine.js)): Case-insensitive APFS ledger/walk/trigram lookup preserving exact disk casing; C/C++ functions + `typedef struct` + `.h` prototypes, TS generic classes/arrows/multiline methods, Go `interface` + method receivers (`Recv.Name`); `dryRun: true` in-RAM preview for `applyPatch()` / `applyDiff()`.
- **10-Task Multi-Language Eval Suite** ([bench/eval-real-suite.js](./bench/eval-real-suite.js)): Added `--filter`, `--report-md`, and 4 hard tasks (`ts-rate-limiter`, `js-multi-file-router`, `py-dag-evaluator`, `c-ring-queue`), validated `10/10` base-fail / gold-pass and scoring **`4/4 (100%)`** live on `opencode/hy4-flash-free` (`eval-v10-hard4`, avg `4.75` turns, `241.8s` total wall).

## What's New in v9 Ultimate

Full v9 details: [V9-ULTIMATE.md](./V9-ULTIMATE.md).

- **Defense-in-Depth OS Kernel Sandbox (`--isolated`, `--readonly`, `--no-network`)** ([os-sandbox.js](./os-sandbox.js), [workspace-exec.js](./workspace-exec.js), [shell-session.js](./shell-session.js), [hooks.js](./hooks.js)): Blocks host credential reads (`HOST_SECRET_READ_PATHS`: `.ssh`, `.aws`, `.gnupg`, `.kube`, `.netrc`, `.npmrc`, `.pypirc`, `Library/Keychains`, `.config/gcloud`, `.config/gh` + custom `extraDenyReadPaths`), kernel-blocks IP networking under `--no-network` / `HARNESS_NO_NETWORK=1` while preserving `AF_UNIX`, and enforces sandboxing across all execution paths (`executeScript`, `workspace-exec`, `PersistentShell`, and sync/async hooks).
- **Native Multi-Turn Tool Protocol** ([api-provider.js](./api-provider.js), [agent.js](./agent.js)): Structured `tool_calls`/`role:'tool'` (OpenAI), merged `tool_use`/`tool_result` strict alternation (Anthropic), `functionCall`/`functionResponse` (Gemini), pair-safe `trimHistory()`, `sendToolResults()`, and automatic multi-turn feedback via `state._pendingNativeToolResults`.
- **Run Observability (`--report`, `/stats`)** ([run-metrics.js](./run-metrics.js), [tui.mjs](./tui.mjs)): Breaks down `llmWaitMs`, `toolExecMs`, `testRunMs`, `verifyMs`, `reviewMs`, `sandboxedCalls`, `cacheHitRatio`, and per-tool call/error counts.
- **Monorepo Scale & Deep Code Intelligence** ([repo-search.js](./repo-search.js), [code-intel.js](./code-intel.js)): Configurable `HARNESS_MAX_WALK_FILES` (`20,000`), priority directory traversal (`src`/`lib`/`packages`/`apps` first), configurable `HARNESS_MAX_GRAPH_FILES` (`10,000`), JS/TS barrel re-exports + namespaces, Rust `impl` + `macro_rules!`, Python constants + `@decorator`, and Java/Kotlin inline annotations.
- **Modular Core & OpenCode / Standalone Command Reliability** ([cli-args.js](./cli-args.js), [verifier.js](./verifier.js), [edge-cdp.js](./edge-cdp.js), [opencode-provider.js](./opencode-provider.js), [project-commands.js](./project-commands.js), [context-engine.js](./context-engine.js)): Clean extraction of CLI parsing, manifest verification, and Edge CDP launching; `tool_use` compatibility translation & poisoned-session reset; standalone Python `unittest`, Rust (`rustc --test`), and Java (`javac`/`java`) test discovery.

### Real-LLM Multi-Language Benchmark (`opencode/hy4-flash-free`, `--max-turns 10`)

Evaluated across 6 baseline + 4 v10 hard multi-language coding bugs (10 total tasks, `10/10` validated) in [`bench/eval-real-suite.js`](./bench/eval-real-suite.js):

| Run Phase | Pass Rate | Total Turns (Avg) | Wall Time | Prompt Bytes | Notes |
|---|---:|---:|---:|---:|---|
| `eval-v8-baseline` | **3/6 (50.0%)** | `10` (`1.67`) | `177.0s` | — | 3 tasks failed at Turn 0 (`provider_empty`) |
| `eval-v9-cand1` | **2/6 (33.3%)** | `4` (`0.67`) | `121.8s` | `19,562 B` | 4 tasks emitted OpenCode `tool_use` ignored pre-fix |
| `eval-v9-iter2` | **5/6 (83.3%)** | `43` (`7.17`) | `613.6s` | `83,815 B` | 0 Turn-0 crashes; `js-lru-ttl-cache` hit OpenCode `read` loop |
| `eval-v9-iter3` | **6/6 (100.0%)** | `23` (`3.83`) | `319.1s` | `73,661 B` | **100% pass across all 6 v9 tasks**, −48% wall time vs `iter2` |
| `eval-v10-hard4` | **4/4 (100.0%)** | `19` (`4.75`) | `241.8s` | `70,167 B` | **100% pass on 4 v10 hard tasks** (`ts`, `js`, `py`, `c -Werror`) |

## What's New in v5, v6, v7 & v8 (Zero-Flaw HYPER-ENGINE)

Full architectural details & file-by-file breakdown: [V5-UPGRADE.md](./V5-UPGRADE.md) · [V6-HYPER.md](./V6-HYPER.md) · [V7-HARDENING.md](./V7-HARDENING.md) · [V8-ZERO-FLAW.md](./V8-ZERO-FLAW.md) · [V9-ULTIMATE.md](./V9-ULTIMATE.md) · [V10-MAX.md](./V10-MAX.md).

### Key Improvements (Zero New Dependencies)
- **Zero-Dep OS Kernel Sandbox** ([os-sandbox.js](./os-sandbox.js), [agent.js](./agent.js)): Real kernel-level write isolation via Apple Seatbelt (`sandbox-exec` on macOS) and Bubblewrap (`bwrap` on Linux) for `--readonly`, `--isolated`, and `HARNESS_OS_SANDBOX=1` — blocking writes from any subprocess (`python3`, binaries, nested scripts) outside workspace/private scratchDir and kernel-protecting `.git/hooks`, `.git/config`, `.cursor`, `.harness/hooks.json`, `.harness/session.json`, and `.cursorignore`.
- **Sub-millisecond Search, Binary `HCT3` Trigram & Warm Daemon** ([repo-search.js](./repo-search.js), [index-daemon.js](./index-daemon.js)): Zero-allocation ASCII fast tokenizer, nanosecond directory `mtimeNs`/`ctimeNs` + `entryCount` walk cache, compact `HCT3` binary trigram Bloom index, sound Zoekt regex literal prefiltering, `rg` `--` injection safety + UTF-16 column parity, and a UID-isolated `0700`/`0600` Unix-socket daemon (`--daemon start|status|stop`) with `fs.watch` live invalidation and live MCP status probing.
- **Hybrid Semantic Concept Graph + Corpus PMI + RRF Search** ([semantic-index.js](./semantic-index.js)): Bridges zero-keyword-overlap conceptual queries using 28 bidirectional engineering/Vietnamese concept groups, automatic corpus-level PMI co-occurrence expansion, character 4-gram sparse TF-IDF cosine vectors, Reciprocal Rank Fusion (`fuseRRF`), and bounded `0600` `HARNESS_EMBED_URL` dense caching.
- **Multi-Language Code Intel & Personalized PageRank Repo Map** ([code-intel.js](./code-intel.js), [call-hierarchy.js](./call-hierarchy.js)): JS/TS/JSX/TSX/MTS/CTS, Java/Kotlin, Python (relative imports + Black/Ruff multi-line signatures), Go (`go.mod` packages), Rust (lifetimes), C/C++, Svelte/Vue symbol & import extraction, scoped+TTL O(1) warm `symbolMap`, hardened `repo.outline`, and PageRank-ranked `repo.map`.
- **Self-Healing Patching, Symbol Editing & Multi-File Atomic Transactions** ([patch-engine.js](./patch-engine.js), [repo-tools.js](./repo-tools.js)): 6-tier find/replace cascade (`exact` → `eol` → `trimmed` → `reindent` → `ws-collapse` → `anchor-block`), ambiguity-safe unified diff relocation with full protected/secret/symlink policy enforcement, symbol-level editing (`{ symbol, replace }`), ESM+CJS `.js` syntax pre-flight, and `repo.apply_transaction` with auto-rollback on `verifyCommand` failure.
- **Zero-Dep Persistent LSP Client Pool** ([lsp-client.js](./lsp-client.js)): Stdio JSON-RPC 2.0 integration (`typescript-language-server`, `pyright`, `gopls`, `rust-analyzer`, `clangd`, `jdtls`, `kotlin-language-server`, or custom `HARNESS_LSP_SERVERS`) with UTF-16 ↔ code-point column translation, symlink/secret/`.cursorignore` gating, and process-group teardown.
- **Native Streaming API, Speculative SSE Prefetch & 3-Point KV Caching** ([api-provider.js](./api-provider.js), [context-engine.js](./context-engine.js)): Zero-dep streaming OpenAI/Anthropic/Gemini/OpenRouter/internal-gateway provider (`--native-tools`) with multi-chunk SSE tool assembly, mid-stream SSE error & truncation detection, model-aware reasoning/thinking gating, `x-goog-api-key` header + redaction, anti-stampede circuit breaker, immutable `staticHash` prompt prefix splitting for 3-breakpoint KV caching, and adaptive reasoning routing.
- **Parallel DAG Execution & Best-of-N Patch Racing** ([dag-executor.js](./dag-executor.js), [subagents.js](./subagents.js)): Prototype-safe parallel read waves with `$ref`/`$prev`/`${{id.path}}` piping (`max 12`, concurrency `6`), APFS CoW `COPYFILE_FICLONE` snapshots (excluding mutable `target`/`.gradle` build dirs), and `agent.race` parallel candidate racing with instant loser cancellation on first green test.
- **Persistent Shell, Lazy Playwright & Loop/Log Intelligence** ([shell-session.js](./shell-session.js), [context-engine.js](./context-engine.js), [loop-guard.js](./loop-guard.js), [workspace-exec.js](./workspace-exec.js)): `--persistent-shell` keeps bash warm across turns (`cd`/`export` preserved); lazy `playwright-core` loading speeds up CLI/API/subagent startup; Maven/TAP/Jest/Pytest/Go/Cargo log distillation (−96.2% bytes); semantic stagnation/oscillation/thrash loop guard; revision-keyed test cache + targeted test filters; new TUI commands (`/grep`, `/map`, `/outline`, `/checkpoints`, `/rewind`, `/history`, `/stats`).

### Measured A/B Benchmark (`v4 bacb391` → `v8 ZERO-FLAW`, 500-file multi-lang repo)

| Metric | v4 (`bacb391`) | v8 (`ZERO-FLAW`) | Improvement |
|---|---:|---:|---|
| **Cross-Process Grep** (CLI spawn vs Daemon RPC) | `344.42 ms` | `0.78 ms` | **441.56x faster** |
| **`repo.symbol` Lookup (p50)** | `9.38 ms` *(Java missed)* | `0.04 ms` *(Java found)* | **234.5x faster** |
| **BM25 Warm Search (p50)** | `139.94 ms` | `1.48 ms` | **94.55x faster** |
| **`repo.locate` (JS, p50)** | `158.46 ms` | `2.69 ms` | **58.91x faster** |
| **`repo.map` (PageRank, p50)** | `4.08 ms` | `0.08 ms` | **51.0x faster** |
| **`repo.references` (p50)** | `9.24 ms` | `0.64 ms` | **14.44x faster** |
| **`regex` Grep (Node backend, p50)** | `9.73 ms` | `0.72 ms` | **13.51x faster** |
| **Repeat `workspace.test` (unchanged rev)** | `246.1 ms` | `36.5 ms` | **6.74x faster** |
| **Multi-Action DAG (6 × 40ms reads, perf-bench)** | `240 ms` *(seq)* | `42 ms` *(DAG + `$ref`)* | **5.71x faster** |
| **Literal Grep after 1-file Patch (p50)** | `4.68 ms` | `1.16 ms` | **4.03x faster** |
| **20 Bash Commands (`spawn` vs PersistentShell)** | `26.9 ms` | `8.2 ms` | **3.28x faster** |
| **CLI Cold Boot (`--search`)** | `344.42 ms` | `126.21 ms` (`--map`: `72 ms`) | **2.73x faster** |
| **BM25 Cold Build** | `149.00 ms` | `114.51 ms` | **1.30x faster** |
| **SSE Stream + Read Tool Overlap** | `232.6 ms` | `177.7 ms` | **1.31x faster** |
| **LLM Patch Edit Recovery (6-tier cascade)** | `2/6 (33%)` | `6/6 (100%)` | **100% recovery** |
| **Build/Test Log Distillation** | `42,513 B` (`0` anchor) | `1,617 B` (`1` `file:line`) | **−96.2% bytes (26.3x)** |
| **Zero-Overlap Conceptual Recall** | `false` | `true` (`payment_guard.js`) | **Semantic PMI + RRF active** |
| **Verification Suite (`npm test`)** | 20/20 | **26/26 PASS** (`25 + v10-max`) + Fixture `1/1` | **100% green** |

### Hyper-Engine Quick Examples

```bash
# 1. Default Corporate Edge Copilot mode (100% local tools + loopback CDP 127.0.0.1:9222)
node agent.js "fix failing billing test"

# 2. Warm persistent index daemon for sub-ms queries across CLI/TUI runs
node agent.js --daemon start
node agent.js --grep "chargeOrder"
node agent.js --map "payment retry"
node agent.js --outline src/billing.js

# 3. Internal corporate LLM gateway or OpenAI/Anthropic/Gemini with full v6 hyper flags
node agent.js --provider api --api-base https://llm.internal/v1 --model gpt-5 \
  --native-tools --persistent-shell "fix bug and run module tests"

# 4. Run full verification & benchmarks
npm test
npm run bench:v6
```

## Quick start

```bash
cd ~/copilot-harness
npm install                # only playwright-core; Chromium is not downloaded
node agent.js --login      # open Edge with a dedicated profile; sign in once
node agent.js "goal"       # yolo by default: commands run, deny list stays on
```

To approve each action:

```bash
node agent.js --ask "goal"       # approve each bash/attach over stdin
node agent.js --safe "goal"      # alias of --ask
node agent.js --preview "goal"   # propose only, never run
node agent.js --readonly "review ..." # review-only: no source edits
```

## Codex-like TUI

This is a separate TUI (not the Codex binary): the interface looks like Codex,
but **the engine underneath is `agent.js`** — Edge Copilot writes bash, and the
harness runs it in the project and sends the output back.

```bash
cd /path/to/your-project
node /Users/kietnguyen/copilot-harness/tui.mjs
```

Or:

```bash
cd /Users/kietnguyen/copilot-harness
npm run tui -- --cwd /path/to/your-project
```

If Edge is not running with CDP yet:

- type `/login` in the TUI (opens Edge and waits for sign-in), or
- run first: `node ~/copilot-harness/agent.js --login`

For a demo without login/Edge: open the TUI, type `/mock`, then enter any goal.
The mock runs `pwd`, creates a file, attaches it, and replies DONE using headless
Edge.

**Keys**

| Key | Action |
|---|---|
| `Enter` | send goal / run slash command |
| `PgUp` / `PgDn` | scroll transcript |
| `Esc` | stop the running agent / clear input |
| `Ctrl+O` | show/hide full script and output per step |
| `Ctrl+X` | quit immediately (even while the agent runs) |
| `Ctrl+C` | first press: stop agent or clear input; second: quit |
| `Ctrl+U` | clear input |
| `Ctrl+L` | clear transcript |

The TUI renders compact step cards by default:

```text
>_ Copilot Harness   engine: agent.js · Edge Copilot → bash

› check whether the tests still fail

• Ran npm test  +1  (4.2s)
  └ SELFTEST OK

✓ Done · 2 turn(s)  ·  18s
  All tests pass.

ready  ·  ⏎ send  ·  /help  ·  ctrl+o details
╭──────────────────────────────────────────────────────────────╮
│ › Ask Copilot to do something…                               │
╰──────────────────────────────────────────────────────────────╯
~/project  ·  yolo  ·  ● edge      ^O details  ·  ^X quit
```

- Successful commands show only `• Ran ...`; failures expand the last 6 lines.
- `Ctrl+O` shows the full script, output, and timing.
- Type `/` to see slash-command suggestions.
- If `.harness/PLAN.md` has a checklist, `Plan ▰▰▱▱ 2/4 · next: ...` appears above
  the composer.
- Harness technical logs (`PAGE`, `POLICY`, `connecting`, `timing`, ...) are hidden
  from the transcript by default.
- Copilot is asked to start each bash block with `# note: <what and why>`.
  The TUI shows that line as `· ...` above the step, so there is commentary
  between bash runs.
- **Auto-compact:** by default every 10 turns the harness asks the current
  Copilot chat for a handoff (`COMPACT` block with state, evidence, constraints,
  and the next step). The harness keeps up to 2,400 characters by default, opens
  a new chat, and injects the handoff into the first prompt under
  `HANDOFF FROM PREVIOUS CHAT`. If Copilot does not return `COMPACT`, the harness
  falls back to PLAN/NOTES and the latest session result. The TUI shows:
  ```text
  ↻ Compacting context: asking Copilot for a handoff summary…
  ↻ New Copilot chat ready · handoff summary 1234 chars carried over.
  ```
  Change it with `/auto-compact <n>` or `--auto-compact <n>`. `/compact` does the
  same immediately (ask handoff → open new chat → save summary in session).

**Slash commands**

```text
/safe | /yolo     switch approval mode (safe = ask, yolo = no prompts)
/readonly         toggle review mode (no project edits)
/mock             toggle the mock Copilot
/max <n>          action budget per invocation
/auto-compact <n> open a new Copilot chat every N turns
/compact          open a new Copilot chat now
/cwd <path>       change the project directory
/continue         resume .harness/session.json
/verify <file>    set the verification manifest for the next run
/status           Edge, mode, cwd, session, verify
/login            open Edge and wait for Copilot sign-in
/probe            inspect Copilot selectors
/clear            clear transcript
/quit             quit
```

The TUI defaults to **yolo** (same as the CLI). The footer shows cwd, mode
(`yolo`/`ask`, `review`, `mock`), and Edge status. The deny list is always on;
`/safe` only enables per-action approval.

Default profile: `~/.copilot-harness/edge-profile` (separate from normal Edge).
The first `--login` opens an Edge window; sign in to Copilot there. Later runs
reuse that profile. Do not close the Edge window while the harness is running.

The default URL is M365 Copilot (`https://copilot.cloud.microsoft/chat`). For
consumer Copilot, add `--chat-url https://copilot.com/`. Use a normal Copilot
tab, **not the Edge Copilot sidebar** (the sidebar is a separate WebView and is
hard to attach to over CDP).

> Recent Edge/Chrome versions do not allow remote debugging on the default
> profile. That is why the harness uses a separate profile and why you must sign
> in once.

## How it works

The first prompt of a goal, a new chat, or `/continue` restores the goal, rules,
PLAN/NOTES, and the latest result if present. Later turns in the same chat send
the new result and changed context sections. Handoff and summary history appear
only in restore prompts. Copilot replies with **exactly one fenced block**:

| First line | Action |
|---|---|
| `bash` (or `sh`, `zsh`, `console`) | Run the script in WORKDIR and send output back |
| `DONE` + summary | Finish |
| `BLOCKED` + reason | Stop with exit code 2 |
| `ATTACH` + JSON `{"file":"..."}` | Upload a WORKDIR file into the chat and continue |
| `COMPACT` + handoff | Harness-requested compaction; save summary and open a new chat |

ATTACH example:

````
```bash
ATTACH
{"file":"artifacts/screenshot.png"}
```
````

The protocol expects JSON on the next line; the harness also accepts a block
whose language label is `bash`, because Copilot often renders it that way. The
prompt also says: always open the fence with ` ```bash ` — even for
`DONE`/`BLOCKED`/`ATTACH` — and put the protocol word on the first line
**inside** the block, not in the language tag.

For a bash block, the first line should be a short comment:

```bash
# note: run the test suite before changing auth
npm test
```

The harness/TUI renders `# note:` as `· ...` above the step; it is only a comment
and does not affect the command. DONE/BLOCKED/ATTACH use the summary/reason as
commentary.

Each turn:

- command timeout (`SCRIPT_TIMEOUT_MS`, default 5 minutes) and turn timeout
  (`MAX_TURN_MS`)
- output is head/tail truncated with errors kept at the end; full log at
  `~/.copilot-harness/runs/<turn>/output.txt`
- state at `WORKDIR/.harness/session.json`; memory in `PLAN.md` / `NOTES.md`
- repeated scripts, repeated results, prose/no-block replies → bounded nudges
- `--per-run`: new chat every turn (prompt stays self-contained; ATTACH off)
- `--readonly`: review mode + read coverage + evidence gate
- `DONE` is blocked while PLAN has unchecked items, review lacks evidence, or the
  verifier fails

### `--verify`: verify evidence before DONE

The manifest is supplied by the user before the run. The engine validates it
early, runs the declared executable/argv with `spawn(..., {shell:false})`, and
only accepts `done` when every check passes.

```json
{
  "version": 1,
  "inputPaths": ["src/filter.js"],
  "checks": [
    {
      "id": "filter-empty",
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/check-filter-empty.mjs"],
      "timeoutMs": 5000
    }
  ]
}
```

- `command` must be an absolute executable path; `args` is an array.
- `inputPaths` are workspace files; `.harness` and escaping paths are rejected.
- Fingerprints of `inputPaths` + checker files are computed before and after each
  verify. A file changing mid-run → `verification.status="stale"`; old evidence
  is not reused.
- Check states: `passed | failed | timed_out | unavailable`; output is stored at
  `~/.copilot-harness/runs/<runId>/verify/<check>-<attempt>.txt`.
- `preview` mode runs the verifier with **zero subprocess** →
  `verification.status="unavailable"`, result `partial`. `ask` mode asks for
  manifest approval once.
- Resume re-validates the manifest from the saved path + fingerprint. A changed
  or missing file → `verification_spec_changed` / `verification_unavailable`;
  the harness never silently uses a new config.
- A goal without a manifest still runs; result records
  `verification.status="unconfigured"` and the PLAN/review gates still apply.

### Results and resume

- A one-step task uses a short prompt (~1 KB); the full prompt is enabled when a
  PLAN exists or results repeat.
- Results include `metrics`: `sends`, `promptBytes`, `execMs`, `toolMs`,
  `verifyMs`, `reviewMs` to measure each part.

Each invocation has one terminal result:

| status | exit | canResume | Meaning |
|---|---:|---|---|
| `done` | 0 | false | Verifier passed (or unconfigured) + gates passed |
| `partial` | 3 | true | Budget exhausted, verifier failed/stale/unavailable, gate still open |
| `blocked` | 2 | true | Copilot needs a human decision; or `resume_inspection_required` (false) |
| `timed_out` | 5 | true | `MAX_TOTAL_MS` exhausted |
| `cancelled` | 4 | true | Ctrl+C |
| `error` | 1 | false | Engine/checkpoint error (`checkpoint_write_failed`, `session_corrupt`, ...) |

`--max-turns` is the budget **per invocation**. `state.turn` still accumulates
for artifact names, timing, and auto-compact. When the action budget is used, the
engine allows exactly one final turn that accepts only `DONE` or `BLOCKED`;
bash/ATTACH on that turn → `partial`.

Actions are recorded `started` before spawn/upload and `finished` after a result.
If a checkpoint has only `started` (killed mid-action), `--continue` stops with
`resume_inspection_required` and the ID/turn for inspection; it never blindly
replays.

### Progress events (PR 2)

With `--events`, the engine emits three NDJSON event groups (used by the TUI):

| Event | Payload | TUI |
|---|---|---|
| `progress.intent` | `intent`, `milestone`, `milestoneId`, `changeReason`, `turn` | Planned line / reason for a direction change; the bash note stays on the step card |
| `progress.phase` | `phase` (`preparing`, `waiting`, `approval`, `running`, `verifying`, `compacting`, `reviewing`, `stopping`), `turn`, `actionId`, `milestone` | Current phase label + elapsed time |
| `progress.verification` | `status`, `revision`, `passed`, `total`, `missing[]`, `checks[]` | `Verifying · 1/2 checks passed · remaining <id>` |

Copilot may send metadata in the first two comment lines of a script:

```bash
# note: compare test output with the resume branch
# progress: {"milestone":"Reproduce resume failure","changeReason":"checkpoint exists but was rejected"}
```

Malformed JSON/format is ignored. The engine stores milestone/reason in the
checkpoint; resume rebuilds the status line from the checkpoint and accepts new
events. The TUI separates intended direction (model) → phase (engine) → verified
evidence (verifier), and drops duplicate `seq`/old-run events or events after
the terminal event.

### Independent reviewer (PR 3, opt-in)

```bash
node agent.js --review "goal"            # add reviewer
node agent.js --review-required "goal"   # missing/bad review => partial
```

or `HARNESS_REVIEW=1|required`. The reviewer runs **after the verifier passes**,
in a separate chat (mock uses the same page so the fixture can control replies),
and returns only JSON:

```json
{"verdict":"ok","revision":"<revision>","evidenceRef":"...","findings":[]}
```

- Only `verdict` `ok`/`findings`, `findings[]`, `evidenceRef`, and `revision` are
  accepted.
- `revision` must match the revision just verified; mismatch → `invalid`, not a
  pass.
- Reviewer replies cannot run commands, write files, or upload.
- Findings are sent back to the main agent; after a fix the verifier runs on the
  new revision, then the reviewer runs for that revision.
- At most 1 review/revision and `REVIEW_MAX` reviews/invocation (default 3).
- States: `skipped` (not opted in), `reviewed`, `unavailable`, `timed_out`,
  `invalid`. Required + missing result → `partial` with a `review_*` reason;
  optional keeps the verifier result and reports the review state.

### Local code search (offline)

The harness has local code intelligence, **not semantic embedding**:

```bash
node agent.js --index
node agent.js --search "restore session"
```

- Tokenizer splits `camelCase`, `snake_case`, `kebab-case`, and Unicode.
- BM25 + exact path/symbol boost + Vietnamese–English synonyms.
- Index cache `.harness/index/repo-search-v1.json`, incremental by mtime/size.
- Instant literal grep (≥3 chars) uses the Bloom trigram index
  `.harness/index/trigram-v2.json`: candidate files first, then `rg`/Node confirms
  current content; fallback scan on index error/miss/cold.
- The Node scanner reads files as `Buffer`, uses byte-level `indexOf`, and folds
  ASCII once; ripgrep is optional.
- Skips `.git`, `.harness`, `node_modules`, binaries, huge files, and escaping
  symlinks.
- `repo.read` returns a digest and current range before an edit.

Copilot uses typed tools through fenced JSON:

```json
{"version":1,"tool":"repo.search","args":{"query":"resume session","strategy":"auto","limit":5}}
{"version":1,"tool":"repo.read","args":{"path":"src/a.js","from":1,"to":80}}
{"version":1,"tool":"repo.locate","args":{"symbol":"restoreCheckpoint","scope":["src"]}}
{"version":1,"tool":"tool.batch","args":{"actions":[
  {"id":"def","tool":"repo.search","args":{"query":"restoreCheckpoint","match":"literal","scope":["src"]}},
  {"id":"tests","tool":"repo.search","args":{"query":"stale_revision","match":"literal","scope":["test"]}}
]}}
```

Tools: `repo.search`, `repo.read`, `repo.list`, `repo.map`, `repo.symbol`,
`repo.references`, `repo.graph`, `repo.impact`, `repo.tests`, `repo.diff`,
`repo.locate`, `repo.explore`, `repo.apply_patch`, `repo.rollback`,
`repo.fix_verify`, `tool.batch`, `workspace.diagnostics`, `workspace.test`,
`workspace.job(s)`, `plan.update`, `checkpoint.*`, `history.search`,
`agent.spawn`.

`repo.search` accepts `match:"literal"|"regex"` (uses `rg` when available,
Node fallback) plus `scope`, `limit`. `tool.batch` runs up to 3 read actions with
concurrency 2, preserving input order; each action has an `id`; literal searches
in the same scope share one scan. `repo.locate` returns definitions plus one hop
of callers/callees: import aliases, comments skipped, dynamic/unresolved calls
marked `unresolved` with coverage and revision; it also accepts `stack` (paste a
stack trace) to jump to the first `file:line` and fetch callers/callees. The
backend is regex/import graph, with no compiler dependency; a local LSP/tsc can
replace `call-hierarchy.js` later.

Patch validation uses digests, a journal in `.harness/journal/`, and atomic
rename; readonly/preview are blocked; rollback only runs when the current file
matches the after-digest. `repo.apply_patch` accepts either
`{"format":"unified","diff":"..."}` (git apply --check first, then atomic apply)
or `changes[]` find/replace. Choose the guided format with
`--patch-format find|unified` or `HARNESS_PATCH_FORMAT`.

`workspace.test` runs the test for the right module (Maven/Gradle/npm) and
returns `status`, `exitCode`, `failures`, `outputTail`; `workspace.diagnostics`
compiles/typechecks the same module and returns `diagnostics` file:line plus
`newDiagnostics` when called after a patch. Both require
`HARNESS_EXECUTION_BACKEND` (`local` enables this runner).

`repo.fix_verify` combines apply patch + diagnostics + module test into **one
action**, which fits Copilot UI because the model only needs one fenced block:

```json
{"version":1,"tool":"repo.fix_verify","args":{"format":"unified","diff":"...","test":true,"testModule":"backend"}}
```

The result includes the patch journal, diagnostics, and test failures in one
turn. The TUI also has `/search <query>` and `/index`.

### Policy, context, and graph

- `policy.js`: read/write/process/send capabilities, preview/readonly/ask/yolo,
  path scope, secret denial, audit `.harness/audit.jsonl`.
- Workspace lock uses exclusive `open(..., 'wx')`, not check-then-write.
- `context-ledger.js`: per-chat digest comparison, recorded after Copilot
  confirms the send. `context.savedBytes` measures bytes skipped versus a full
  prompt on later turns. Patch/rollback makes read coverage and ledger entries
  for changed files stale.
- `repo.graph`, `repo.impact`, `repo.tests`: import graph, affected files, and
  nearby tests (advisory). `workspace.diagnostics`/`workspace.test` fail closed
  without `HARNESS_EXECUTION_BACKEND`; set `HARNESS_EXECUTION_BACKEND=local` to run
  Maven/Gradle/npm in the workspace.
- Result metrics include `sends`, `promptBytes`, `execMs`, `toolMs`, `verifyMs`,
  `reviewMs`, and `context`.

### Clipboard images

In the TUI press **Ctrl+V** to take a PNG from the macOS clipboard, or type:

```text
/paste
/image /path/to/image.png
```

Images are saved under `.harness/attachments/`; the next goal adds
`IMAGE TO ATTACH: ...` and the agent uploads it with the `ATTACH` protocol before
working. The terminal does not accept binary paste; `Ctrl+V`/`/paste` is the
image path.

### Skills in `.cursor/skills`

The restore prompt has an `AVAILABLE SKILLS` block listing `SKILL.md` files under
`WORKDIR/.cursor/skills/**`. Later turns resend the list when its content
changes. Names come from frontmatter `name` or the directory name. Duplicate
names include a relative path. Symlinks outside `.cursor/skills` are ignored. An
empty directory renders `(none)`.

If the goal names a skill exactly, the `SKILL.md` content is loaded into the
prompt. The agent can also request a skill with the first script line
`# skill: <name>`; the engine loads the file and continues, and never lets the
model read arbitrary paths. Listing names does not add a Copilot turn.

## CLI

### Reply language

By default the harness asks Copilot to write `# note`, DONE/BLOCKED summaries,
progress, and review findings in **Vietnamese**; commands, code, paths, and JSON
keys stay unchanged. Change it with:

```bash
node agent.js --lang en "goal"
HARNESS_LANG=en node agent.js "goal"
```

The TUI also accepts `--lang`.

```bash
node agent.js --help

node agent.js "goal"                    # run (yolo default, deny list on)
node agent.js --ask "goal"              # approve each action
node agent.js --preview "goal"          # propose only, never run
node agent.js --continue [session.json] # resume (default .harness/session.json)
node agent.js --verify checks.json "goal" # verifier before accepting DONE
node agent.js --review "goal"           # optional reviewer after verify
node agent.js --review-required "goal"  # reviewer required for done
node agent.js --no-review "goal"        # disable a reviewer saved in session
node agent.js --per-run "goal"          # fresh chat every turn
node agent.js --auto-compact 10 "goal"  # new chat every 10 turns (memory kept)
node agent.js --new-chat               # open a new Copilot chat and exit
node agent.js --readonly "review ..."   # review-only
node agent.js --no-attach "goal"        # disable ATTACH
node agent.js --max-turns 20 "goal"     # action budget per invocation
node agent.js --probe                   # inspect selectors on the live page
node agent.js --prompt "goal"           # print the first prompt, no browser
node agent.js --context                # repo instructions + plan + git
node agent.js --search "restore session" # local BM25 search
node agent.js --grep "restoreCheckpoint"  # instant literal grep (trigram)
node agent.js --index                  # build/update the search index
node agent.js --selftest               # unit tests
node agent.js --mock                   # E2E with mock Copilot + headless Edge
node agent.js --json "goal"            # print __HARNESS_RESULT__{...} for MCP
```

Useful environment variables: `CDP_URL`, `CHAT_URL`, `EDGE_BIN`, `EDGE_PROFILE`,
`HARNESS_HOME`, `HARNESS_MODE`, `MAX_TURNS`, `MAX_TURN_MS`, `MAX_TOTAL_MS`,
`AUTO_COMPACT_TURNS`, `HARNESS_ISOLATED_BACKEND`.

## OpenCode provider (text-only)

In addition to Edge Copilot, the harness can use the OpenCode CLI as a text-only
transport:

```bash
export OPENCODE_API_KEY='...'   # OpenCode Go; not needed for free models
node agent.js --provider opencode \
  --model opencode-go/deepseek-v4.1-flash \
  --workdir /path/to/repo --yolo "fix the failing test"
```

- Each goal uses its own OpenCode session; `--continue` reconnects the saved
  session ID.
- The harness sends the prompt, runs bash/tools, and collects output; OpenCode
  only returns text.
- The `harness-text` agent is created through `OPENCODE_CONFIG_CONTENT`: paid
  models disable every tool; free models keep `read` to avoid the OpenCode 1.19
  quota error.
- Provider JSON traces live under `<HARNESS_HOME>/runs/<run>/provider/`.
- SWE-PolyBench benchmark and reproduction: see [`bench/README.md`](bench/README.md).

## Runtime features

- **Hooks:** `.harness/hooks.json` supports `SessionStart`, `PreToolUse`,
  `PostToolUse`, `Stop`, `PreCompact`. Command hooks receive JSON on stdin and
  can return `{"decision":"block","reason":"..."}`; timeouts and `blockOnExit`
  are enforced. Hooks run inside the harness, so Copilot UI and OpenCode behave
  the same.
- **Plan:** `plan.update` writes `.harness/PLAN.json` plus the Markdown mirror;
  steps have `status` and `evidence`, and the DONE gate uses the structured plan.
- **Path rules + memory:** `.harness/rules/*.md` with `globs` frontmatter, and
  `.harness/memory/failures.jsonl` for verified failure → fix pairs.
- **Multi-action:** one reply may contain
  `{"version":1,"actions":[{"tool":"...","args":{...}}]}`; actions run
  sequentially, stop on error, and return one combined observation.
- **Checkpoints:** `checkpoint.create/list/restore`; write actions create a
  checkpoint before changing files.
- **History:** `history.search` scans run artifacts for a prior command or
  assertion.
- **Background tests:** `workspace.test {"background":true}` returns a `jobId`;
  `workspace.job` polls/waits, results are delivered next turn, and stale jobs do
  not satisfy the Stop gate. Jobs run in an isolated worktree snapshot.
- **Subagents:** `agent.spawn` runs a child agent in its own worktree/session
  with a separate budget and returns only the report.
- **Worktree:** `--worktree <dir>` creates a clean git worktree and runs there.
- **Model fallback:** `HARNESS_FALLBACK_MODELS=a/b,c/d` is opt-in; benchmark runs
  pin one model.

## Codex / MCP

`mcp-server.js` is a dependency-free MCP stdio server. It exposes:

- `copilot_status` — Edge/CDP/profile/session paths, `HARNESS_MODE` default, and live OS sandbox capabilities (`available`, `backend`, `readProtect`, `networkBlock`); call before a run when unsure
- `copilot_run` — run a goal; default **yolo** (run, deny list on),
  `mode:"preview"` proposes only, `mode:"readonly"` for review,
  `mode:"isolated"` uses OS Seatbelt/bwrap workspace-write sandbox, `cwd` selects the
  project, `maxTurns` is the budget per invocation, `review:true` /
  `reviewRequired:true` enable the reviewer, and optional `noNetwork`, `report`,
  `persistentShell`, `worktree` flags control sandbox/session/telemetry behavior. MCP only returns
  result/verification/review; it never accepts executables or recipes from the
  request.

Codex config (`~/.codex/config.toml`):

```toml
[mcp_servers.copilot-edge]
command = "/opt/homebrew/bin/node"
args = ["/Users/kietnguyen/copilot-harness/mcp-server.js"]
startup_timeout_sec = 30
tool_timeout_sec = 3600
```

After adding it:

```bash
codex mcp list
codex mcp get copilot-edge
```

The skill `~/.codex/skills/edge-copilot/SKILL.md` teaches Codex when to use this
MCP and what to do when CDP is off. Example in Codex:

> Use `copilot_status` to check Edge. If healthy, call `copilot_run` with
> `cwd=/path/to/project`, `mode:"readonly"`, goal "review ...".

MCP defaults to `mode:"yolo"` (run, deny list on). `mode:"preview"` proposes only;
`mode:"ask"` is rejected because headless MCP has no approval channel. `partial`/
`blocked` results preserve `reason`, `canResume`, verification, and artifacts.

Run MCP directly to test:

```bash
npm run mcp
node test/mcp-smoke.js
```

## Test

```bash
npm test
```

Four layers:

1. `--selftest`: parser (DONE/BLOCKED/ATTACH), policy, plan, output truncation,
   attachment path safety, argv, v4 migration, checkpoint write errors,
   verification manifest validation/fingerprint.
2. `test/e2e-mock.js`: real headless Edge + mock Copilot; runs bash, uploads a
   file, receives DONE, checks files/session.
3. `test/mcp-smoke.js`: MCP handshake → tools/list → status → `copilot_run`
   (mock) → `done` result, then a `maxTurns:1` run → `partial` preserving reason,
   canResume, artifacts.
4. `test/regression.js`: false DONE → verification fail → partial (no done
   write), fix + resume → done, resume with the same `--max-turns`, migration
   `done+partial`, interrupted action, checkpoint write failure before action,
   finalize write failure, stale evidence, check timeout, preview zero-spawn,
   manifest change on resume, progress event order, TUI status line, reviewer
   findings → fix → re-verify → ok, reviewer schema/revision mismatch, review
   budget, TUI partial render.

Results on this machine (macOS, Edge 158, Node 25):

```
SELFTEST OK
E2E OK (11.9s) - mock Copilot -> bash -> ATTACH -> DONE
MCP OK (10.8s + 5.8s) - initialize, tools/list, status, mock run, partial result
REGRESSION OK - verifier, resume, budget, action checkpoint, MCP/TUI parity
```

Live test after sign-in (M365 Copilot):

```
$ node agent.js --max-turns 4 \
  "Connectivity check. Run pwd and echo live-harness-ok. Then reply DONE."
--- turn 1 ---
  . /private/tmp/copilot-live-test2
  . live-harness-ok
  . exit=0
=== GOAL COMPLETE ===
```

M365 Copilot renders code blocks as `div[aria-label="Code editor"]` (not
`<pre>`), the send button is `button[aria-label="Send"]`, and the stop button is
`button[aria-label="Stop generating"]`. The harness has selectors for all three.
Review mode is enabled only when the goal contains `review`/`audit`/`--readonly`;
the word "summary" in a build goal no longer forces review.

The TUI is tested end-to-end with PTY + `--mock`:

```
› mock demo

· checking the workspace before we touch anything
• Ran pwd  +1  (10ms)
  └ mock-ok

· writing a file and reading it back to verify output
• Ran echo 'hello from mock' > mock-output.txt  +1  (14ms)
  └ hello from mock
• Attached mock-output.txt (16 bytes)

✓ Done · 3 turn(s) · 13s
  Mock loop complete.
  attachment=mock-output.txt
  sends=4
```

## Safety

- The CLI/TUI/MCP default to **yolo**: commands run without approval, but the
  deny list is always on. Use `--ask`/`--safe` (CLI/TUI) or `mode:"preview"` (MCP)
  if you do not want that.
- The deny list is a coarse guard, not a sandbox. Run in a clean repo, commit
  first, and never leave secrets in WORKDIR.
- ATTACH only accepts real files inside WORKDIR, rejects secret-looking files
  (`.env`, `.ssh`, `*.pem`, `id_rsa`, ...), and caps at 10 MB.
- Terminal output is **untrusted data**; the harness labels it as output, not
  instructions. Prompt injection through logs/files is still possible.
- Full logs under `~/.copilot-harness/runs/` can contain sensitive output; clean
  them periodically. `--readonly` is a prompt constraint, not a hard sandbox.
- Copilot web can change its DOM at any time. `--probe` prints which selectors
  still match; edit `SEL` at the top of `agent.js` if the UI changes.
- This is UI automation and may be subject to Microsoft ToS/rate limits.

## Troubleshooting

**`Cannot connect to Edge CDP`**
```bash
node agent.js --login
```
If it still fails, check whether another Edge instance is using the same profile:
`~/.copilot-harness/edge-profile`. Close it and retry.

**Stuck on the login page**
Sign in in the Edge window opened by the harness. `--login` waits up to 5 minutes
(`LOGIN_WAIT_MS`). If the Copilot account uses corporate SSO, you may need to sign
in again in this dedicated profile.

**Composer / Send button not found**
```bash
node agent.js --probe
```
Send the output; selectors live in `SEL` inside `agent.js`.

**Copilot does not return a code block**
The harness nudges up to 3 times, then stops. Run `--prompt` to inspect the first
prompt; Copilot may have web search / Think Deeper enabled — turn those off in the
chat.

**Script runs too long**
`SCRIPT_TIMEOUT_MS=60000 node agent.js ...` or split the goal.

## Structure

```
copilot-harness/
  agent.js          # orchestration engine (Playwright-core / API / OpenCode)
  cli-args.js       # CLI usage text & flag parser
  prompt-builder.js # pure text, reply parsing, and protocol prompt helpers
  copilot-dom.js    # parameterized Copilot/Edge DOM selectors and tab helpers
  verifier.js       # manifest verifier + review parsing helpers
  edge-cdp.js       # Microsoft Edge CDP launcher + mock browser helpers
  os-sandbox.js     # macOS Seatbelt / Linux bwrap kernel isolation + network/secret blocks
  run-metrics.js    # phase/tool observability metrics & report formatter
  tui.mjs           # Codex-like TUI, calls agent.js underneath
  mcp-server.js     # MCP stdio server for Codex
  hooks.js          # sandboxed lifecycle hooks
  plan.js           # structured plan state
  rules.js          # path rules + failure memory
  checkpoints.js    # file checkpoints
  session-index.js  # run history search
  subagents.js      # provider-backed child agent
  workspace-exec.js # sandboxed tests, diagnostics, background jobs
  project-commands.js # module-aware & standalone test discovery
  opencode-provider.js # text-only OpenCode transport + tool_use normalization
  api-provider.js   # zero-dep OpenAI/Anthropic/Gemini native multi-turn streaming API
  bench/            # SWE-PolyBench + 10-task real-LLM eval suite (`eval-real-suite.js`) & fixtures
  mock/copilot.html # fake Copilot for E2E
  test/             # 26 unit + security + e2e + MCP + PTY tests (`v10-max.js`)
  README.md
```

The original `agent.js` (v2) remains in the old working directory; this is v4,
adding the OpenCode provider, module-aware tests, hooks, plan/rules, multi-action,
checkpoints, history, background jobs, subagents and worktree isolation.
