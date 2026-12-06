# v7 Full-Codebase Hardening & Zero-Bug Release (`harness-core`)

`v7` is an exhaustive line-by-line security, correctness, concurrency, CDP/git performance, and UI/MCP parity audit & hardening pass across **19 core modules**, while strictly maintaining **zero new npm dependencies** (compatible with air-gapped & internal-registry corporate environments).

---

## Summary of Hardening by Layer

### 1. Security, Secrets & Access Control (`policy.js`, `ignore.js`, `checkpoints.js`, `repo-tools.js`, `session-index.js`, `rules.js`, `agent.js`)
- **Single Source of Truth Secret Redaction (`policy.js`)**: Separated `SECRET_RE` (filename filter) from `SECRET_CONTENT_RE` / `hasSecretContent` / `redactSecrets` covering `sk-`, `ghp_`, `gho_`, `github_pat_`, `AKIA`, `AIza`, `xox[baprs]-`, JWTs (`eyJ...`), `Bearer` tokens, PEM private keys, and `API_KEY=/SECRET=/TOKEN=/PASSWORD=` assignments. Shared across `checkpoints.js`, `session-index.js`, `rules.js`, and `agent.js`.
- **Path & Symlink Containment**:
  - `ignore.js`: rejects `..` / null-byte traversal in `isPlanWritablePath` / `isProtectedPath` / `isGovernancePath`; platform-aware `isInside`.
  - `checkpoints.js`: strict checkpoint ID regex (`^[A-Za-z0-9_-]{1,96}$`), ancestor/target symlink realpath verification, `.cursorignore` + sensitive file + secret content skip on snapshot creation.
  - `repo-tools.js`: `applyUnifiedDiff` now enforces `ignore.isProtectedPath`, `.cursorignore`, `SECRET_RE`, and `opts.decide` before disk writes.
  - `agent.js`: `resolveAttachment` enforces `.cursorignore` exclusion; `executeToolAction` evaluates policy across **every** target path (`toolTargets`) instead of only `targets[0]`; `READONLY_WRITE_RE` blocks inline `python -c` / `node -e` file mutations, `dd`, `install`, `ln`, `rmdir`, `patch`, and additional mutating `git` subcommands.

### 2. Core Runtime Correctness (`hooks.js`, `plan.js`, `rules.js`, `session-index.js`, `checkpoints.js`)
- **`ignore.js`**: Fixed brace explosion DoS (capped at 64 variants), literal regex escaping for `baseDir` directory names, gitignore parent-directory exclusion + `dirOnly` negation semantics, ancestor `.gitignore` rebase for sub-package working directories, unclosed `[...]` character classes, and immediate nested `.gitignore`/`.cursorignore` mtime invalidation.
- **`checkpoints.js`**: Uses `git status --porcelain -uall -z` + `--show-toplevel` relativization, distinguishes `ENOENT` from `EACCES`/`EBUSY`, preserves binary files via `base64` + executable file `mode`, fixes empty-file line counts in `diff()`, uses atomic temp+rename writes, and maintains fast `index.json` metadata.
- **`hooks.js`**: Fixed P0 bug where `blockOnExit: false` converted via `Number(false)` to `0` and blocked `exit 0` commands; fixed `defaults.timeoutMs` seconds/ms unit bug & `NaN` guards; added head+tail capture, `child.stdin` `error` handler (preventing `EPIPE` crashes), timer cleanup on `error`, cross-platform `win32` shell, `HARNESS_DISABLE_HOOKS=1` opt-out, and `decision: "modify"` / `updatedInput` support.
- **`plan.js`**: Atomic writes for `PLAN.json` + `PLAN.md`, monotonic max step ID allocation, `evidence` & warning reporting on `complete`/`status`, auto-advance `next`, newline sanitization, null-safe `counts`/`summary`, and `[~]`/`[!]` markers.
- **`rules.js`**: UTF-8 BOM + CRLF + multiline YAML list + quote-aware `[...]` parsing, zero-dir `**/` and `[^/]` `?` glob semantics, recursive rule discovery, global-only loading on clean working trees, atomic secret-scrubbed failure memory, and split rule/failure budgets.
- **`session-index.js`**: ReDoS guard on user regexes, cycle-safe depth-bounded walk including `verify/*.txt`/`review/*.txt`/`turn-*.jsonl`, single-stat pass, simultaneous `path` + `failure` filters, and workspace isolation.

### 3. Execution, Project Discovery & Static Intel (`workspace-exec.js`, `project-commands.js`, `call-hierarchy.js`, `opencode-provider.js`, `context-engine.js`, `loop-guard.js`, `shell-session.js`)
- **`workspace-exec.js`**: Single-module Gradle diagnostics fix (`compileJava` instead of `test compileJava`); warning-only exit-0 diagnostics report `warnings` instead of `errors`; multi-file JS syntax checks (`while IFS= read -r`); `ruff`/`pyright`/`mypy` Python diagnostics; `worktreeRevision` via `git rev-parse HEAD` + `-uall` + untracked file mtime/size; promise-based `waitJob` (zero polling lag); `cancelJob`; head+tail command output + `distillCommandOutput` wiring; `EXEC_CACHE` cleared across all patch/diff/rollback paths.
- **`project-commands.js`**: Word-boundary `mentioned()`, globbed npm workspaces (`packages/*`) + `pnpm-workspace.yaml`, XML comment stripping & `./mvnw` detection, multiline `settings.gradle` `include(...)`, Python/Go/Rust/Kotlin hints + `conftest.py`/`tox.ini`/`setup.cfg`, and POSIX single-quote `shellQuote`.
- **`call-hierarchy.js`**: Fixed duplicate `require()` push, added destructured CJS + `import * as` + `import type` + TS `.js -> .ts` resolution, single-pass string/comment scanner (fixes `https://` URLs hiding calls), Python `def` indentation body ranges, deduplicated callees, and cached file SHA-256 digests.
- **`opencode-provider.js` & `api-provider.js`**: `read: 'deny'` permission on free models, stdin prompt streaming when >60KB, streaming `lineBuf` flush on close, `ttftMs` & timeout timer cleanup, plus `getMessages()`/`setMessages()` on API provider clients for fallback conversation continuity.
- **`loop-guard.js`**: Metadata/UUID/temp-path normalization, exemption for distinct silent exit-0 commands, 3-round oscillation abort checked prior to warn, `edit_thrash` on `testFailed`, and `PersistentShell` `set -o pipefail` + head+tail preservation + `pid` getter.

### 4. Core Orchestrator, MCP Server & Ink TUI (`agent.js`, `mcp-server.js`, `tui.mjs`)
- **`agent.js`**: Streaming chunk-buffered `readApprovalLine` (never drops partial chunks), 250ms close-grace timeout safety in `runVerificationCheck` & `executeScript`, `[~]`/`[!]` open plan detection, unified `worktreeRevision` cache, background test job wait executed *before* `TEST EVIDENCE` gate, strict `partial` exit when Stop hook persists in blocking, complete KV-cache `staticPrefixMessages` wiring & speculative tool map cleanup, loop-guard abort parity across `actions`/`tool`/`bash`, and single-round-trip `composerVisibleInPage`.
- **`mcp-server.js`**: Removed global promise serialization deadlock so `ping`, `copilot_status`, and `notifications/cancelled` respond immediately while `copilot_run` executes; process-group isolation & timer cleanup; strict `mode` & `provider` validation (omitted defaults to `yolo`); live `notifications/progress` streaming via `_meta.progressToken`; full parity options (`provider`, `model`, `apiBase`, `nativeTools`, `verify`, `lang`, `continue`, `autoCompact`, `timeoutMs`) while preserving the 2-tool surface (`copilot_run`, `copilot_status`).
- **`tui.mjs`**: Full `--provider`, `--model`, `--api-base`, `--native-tools`, `--fallback-models` CLI & `/provider`, `/model`, `/daemon` slash-command parity; live rendering for typed tool events (`action.proposed` / `action.finished`), `provider.delta`, and `model.changed`; `PLAN.json` reader; detached child process-group management with race-safe `childRef.current !== child` guards.

---

## Verification & Fresh v7 Benchmark
- **`npm test`**: `23/23` suites PASS (`--selftest`, `v5-supercharge`, `v6-hyper`, `v7-hardening`, `project-commands`, `workspace-exec`, `runtime-modules`, `subagent`, `fallback`, `send-confirmation`, `resume-manual-submit`, `tab-isolation`, `instant-grep`, `fast-scan`, `policy-context-graph`, `call-hierarchy`, `repo-tools`, `batch-search`, `ab-review`, `e2e-mock`, `mcp-smoke`, `regression`, `pty-tui`).
- **`node bench/fixtures/run-fixture.js`**: `FIXTURE SCORE 1/1`.
- **`node bench/perf-bench.js` (302 files, 4 languages)**:
  - Inverted BM25F Search: `coldMs=57.92`, `warm p50=1.27ms` (`min=1.08ms`, `p95=5.87ms`)
  - Trigram Grep (Node): `literal p50=0.47ms`, `regexPrefilter p50=0.45ms`
  - Multi-Lang Code Intel: `symbol p50=0.04ms`, `pageRankMap p50=0.07ms`, `autoOrient p50=0.76ms`
  - 6-Tier Patch Cascade: `6/6` (`100%` edit recovery)
  - Parallel DAG (6 reads): `240ms -> 42ms` (`5.71x` speedup)
  - Output Distillation: `42,513 B -> 1,617 B` (`-96.2%`, `1` anchor extracted)
  - Revision Test Cache: `170ms -> 40.58ms` (`4x` speedup)
- **`node bench/abc-v4-v5-v6.js` (500-file repo, v6 `e65d6e4` vs v7)**:
  - Zero regressions (`symbolP50=0.03ms`, `regexGrepP50=0.80ms`, `daemonRpcGrepP50=0.79ms`, `grepAfterPatchP50: 1.38ms -> 1.15ms` `1.20x`, `shell20Cmds: 9.4ms -> 5.7ms` `1.65x`, `sseSpeculativeTool: 184.9ms -> 152.4ms` `1.21x`).
- **Dependencies**: `0` external dependencies added in `package.json`.
