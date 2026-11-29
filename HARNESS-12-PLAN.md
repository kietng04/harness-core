# Roadmap: 12 harness improvements

Baseline: commit `5c1c621` (Candidate 3 + `repo.fix_verify`).
Benchmark: `bench/results/candidate3.json`, holdout `holdout-candidate3.json`.
Model: `opencode-go/deepseek-v4.1-flash` for benchmark; Copilot UI must keep working.

Rules for every PR:

- one behaviour group, feature-flagged if risky;
- `npm test` + `bench/fixtures/run-fixture.js` green;
- benchmark the affected primary tasks and the holdout before keeping it;
- compare verifier pass first, then turns, wall time, prompt bytes;
- no prompt section without a size cap and a delta-ledger id;
- no feature may silently change the benchmark model.

## Wave 0 - foundation (must land first)

### 0.1 Tool envelope v2 + evidence v1
Files: `agent.js`, `repo-tools.js`, `policy.js`, `context-ledger.js`.

- One JSON envelope can carry `actions[]` (max 5) with `id`, `tool`, `args`, `stopOnError`.
- Every leaf action is policy-checked; writes are atomic per action.
- Evidence record: `{id, source, command, module, revision, status, failures, diagnostics, at}`.
- Evidence is invalid when the worktree revision changes after the run.
- Bash test evidence is trusted only when the test command's own exit code is observable:
  `npm test || true`, `; true`, or a compound script must be `status=unknown`, never pass.
- `workspace.test` and `--verify` are the primary evidence sources.

Acceptance: selftest covers masked/compound/pipeline exit codes; source edit invalidates
a previous pass; `npm test || true` cannot satisfy the DONE gate.

## Wave 1 - low-risk, high-return

### 1. Lifecycle hooks
Files: new `hooks.js`; wire into `executeScript`, `executeToolAction`, `runGoal`.

- `.harness/hooks.json`: `SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, `PreCompact`.
- Command hook JSON on stdin, JSON on stdout:
  `{"decision":"allow|block|modify","reason":"...", "output":"..."}`.
- Per-hook timeout, `blockOnExit`, `async`.
- Built-in recipes: diagnostics after `repo.apply_patch`/`repo.fix_verify`, test on `Stop`.
- Hooks are local-only and disabled for untrusted workspaces by default.

Acceptance: fixture hook blocks DONE with a reason; hook timeout does not hang the run;
Copilot mock E2E still passes; prompt size unchanged.

### 2. Stop gate + revision evidence
Files: `agent.js` DONE block, `hooks.js`.

- Stop hooks run before DONE is accepted.
- Block if: no trusted test after the last mutation, stale evidence, new diagnostics,
  or a Stop hook returns block.
- One retry with the exact failure, then accept `partial` so a broken environment cannot trap.
- `--verify` passed is a valid Stop evidence source.

Acceptance: same task sequence as Candidate 3 produces correct pass/fail; no false block
on `--verify`; loop signal is log-only until measured.

### 3. Structured plan / todo
Files: new `plan.js`, `agent.js` prompt sections.

- `plan.update` with `{steps:[{id,text,status,evidence}], next}`.
- Persist `.harness/PLAN.json`; render a bounded summary; use it in Stop gate and compact.
- Keep `.harness/PLAN.md` compatibility for existing sessions.

Acceptance: plan survives compact/resume; DONE cannot leave open steps without evidence;
prompt remains under the current budget.

### 4. Path-scoped rules + learned memory
Files: new `rules.js`; `agent.js` prompt builder.

- `.harness/rules/*.md` with frontmatter `globs`, `when`, `priority`.
- Auto-memory: on a verified failure, store `{module, assertion, fix, command}` in
  `.harness/memory/failures.jsonl`; inject only when a matching path/module appears.
- Caps and dedupe identical to `AGENTS.md` loading.

Acceptance: a rule applies only to its glob; memory does not leak between tasks; no
unbounded prompt growth.

## Wave 2 - turn reduction and signal quality

### 5. Multi-action envelope
Files: `agent.js`, `repo-tools.js`.

- Parse `{"version":1,"actions":[...]}` as one reply.
- Execute sequentially, stop on first hard error, return one combined observation with
  per-action `id/status` and compact outputs.
- Allow read chains (`locate -> read -> tests`) and write chains
  (`apply_patch -> diagnostics -> test`), but only one write action by default.
- `repo.fix_verify` remains the sugar for the common write chain.

Acceptance: one fixture turn replaces locate+read+test; no extra model call; policy audit
has one entry per leaf action.

### 6. LSP/compiler diagnostics adapters
Files: new `diagnostics.js`; `workspace-exec.js`.

- Java: Maven/Gradle compile; TS: `tsc --noEmit`; JS: eslint/`node --check`;
  Python: ruff/pyright; Go: `go vet`; Rust: `cargo check`.
- Parse `file:line:col`, compare before/after, report only `newDiagnostics`.
- Prefer project-local tools; never download dependencies implicitly.
- Hook recipe: run diagnostics automatically after a write.

Acceptance: a planted type error appears as `newDiagnostics` with file:line; pre-existing
errors are not regressions; timeout is `unavailable`, not pass.

### 7. Checkpoints / rewind
Files: new `checkpoints.js`; `agent.js`, `tui.mjs`.

- Create a checkpoint before each write action with `{id, revision, files, journal}`.
- `checkpoint.restore(id)` restores files only, not conversation.
- TUI `/rewind <id>` and `/checkpoints`; API result includes checkpoint id.
- Use git/journal where possible; never overwrite unrelated user changes.

Acceptance: restore returns the exact before-tree for touched files; conversation and
evidence remain; stale checkpoint refuses restore.

### 8. Session search / replay
Files: new `session-index.js`; `agent.js`, `tui.mjs`.

- Index `.harness/runs/*` and `~/.copilot-harness/runs/*` as JSONL:
  task, turn, command, exit, assertion, files, verification.
- Tool `history.search(query|path|failure)`; TUI `/history <query>`.
- Redact secrets; cap results; no cross-task evidence promotion.

Acceptance: find a previous failing assertion and the patch that fixed it; no secret
leakage; results carry task/run ids.

## Wave 3 - context isolation and long-running work

### 9. Subagents
Files: new `subagents.js`; `agent.js`; provider adapters.

- `agent.spawn` with roles: `explore` (read-only), `reviewer` (diff/test), `tester`.
- Separate session/tab (Copilot) or child session (OpenCode); fresh context, scoped prompt,
  budget and timeout; returns summary + file:line, not full transcript.
- No recursive subagents by default; main agent merges only the report.

Acceptance: explore returns correct file:line with a small context; reviewer finds a
planted bug; main prompt shrinks; total cost is measured and capped.

### 10. Background jobs
Files: new `jobs.js`; `workspace-exec.js`; `agent.js`.

- `workspace.test {background:true}` returns `jobId`, streams to an artifact.
- Auto-deliver completion once in the next prompt; same recipe while running returns the
  same `jobId`; completed result cached by `revision + command + env`.
- DONE waits for the pending job on the current revision; stale job cannot satisfy Stop.
- Snapshot/copy for write-safe testing; cancel and cleanup on exit.

Acceptance: long test overlaps read-only work; repeat call reuses job; stale result is
rejected; no orphan process after cancel.

### 11. Worktree / sandbox isolation
Files: `agent.js`, `policy.js`, benchmark runner.

- `--worktree` creates a clean per-task worktree; patch merged only after Stop/verify.
- Policy profiles: read-only, workspace-write, process, network-off/allow.
- Benchmark runner already sanitizes git history; reuse its clone/sanitize code.
- Parallel task runner with per-worktree locks and artifacts.

Acceptance: tasks cannot see each other's files or env; no writes outside worktree;
parallel benchmark has deterministic results.

### 12. Model routing / fallback
Files: `opencode-provider.js`, `agent.js`.

- Provider health check before a run; classify rate limit/auth/model/timeout separately.
- Fallback model per role only when explicitly allowed; record a `model.changed` event.
- Benchmark always pins one model; routing is off in benchmark mode.
- Cost/latency stats per provider/session.

Acceptance: a simulated 429 falls back and is recorded; benchmark refuses a silent model
switch; resume uses the same session/model.

## PR map

| PR | Contents | Gate |
|---|---|---|
| 1 | envelope v2 + evidence v1 | selftest + fixture |
| 2 | hooks + Stop gate | fixture block + Copilot mock |
| 3 | plan + rules/memory | resume/compact tests |
| 4 | multi-action | one-turn locate/read/apply |
| 5 | diagnostics adapters | planted error test |
| 6 | checkpoints + history | restore/search tests |
| 7 | subagents | explore/review fixture |
| 8 | background jobs | long-test fixture |
| 9 | worktree/sandbox | isolation tests |
| 10 | routing/fallback + docs | provider fault injection |

Each PR ends with: primary benchmark on affected tasks, holdout check, trace review,
and a keep/revert decision.
