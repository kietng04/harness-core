# HANDOFF — harness-core 12-feature implementation

## Where we are

- Repo: `/Users/kietnguyen/Documents/Codex/2026-11-28/https-github-com-kietng04-harness-core/work/harness-core`
- Branch: `main`
- Last pushed commit: `5a5b4b2 fix: prune subagent snapshots and hide deleted paths`
- Previous feature commit: `547bfaa feat: real subagent, snapshot background jobs, fallback test`
- Working tree is clean except this handoff note.

All feature work is committed and pushed.

## What is implemented

| Feature | Main files |
|---|---|
| Lifecycle hooks (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, `PreCompact`) | `hooks.js`, `agent.js` |
| Stop gate + revision evidence | `agent.js`, `workspace-exec.js` |
| Provider-backed subagent with own worktree/session/budget/report | `subagents.js`, `agent.spawn` |
| Structured plan/todo | `plan.js`, `plan.update` |
| Multi-action envelope | `agent.js` (`parseReply`, actions loop) |
| Background test jobs, snapshot-isolated | `workspace-exec.js`, `workspace.job(s)` |
| Checkpoints/restore | `checkpoints.js`, `checkpoint.*` |
| Diagnostics adapters | `workspace-exec.js` |
| Path rules + failure memory | `rules.js` |
| Session search | `session-index.js`, `history.search` |
| Worktree isolation | `--worktree` |
| Model fallback | `HARNESS_FALLBACK_MODELS`, `agent.js` |

Status table: `HARNESS-12-STATUS.md`. Roadmap: `HARNESS-12-PLAN.md`.

## Latest test evidence (before handoff)

These passed on the current tree:

```bash
node agent.js --selftest                 # SELFTEST OK
node test/runtime-modules.js             # RUNTIME MODULES OK
node test/subagent.js                    # SUBAGENT OK
node test/fallback.js                    # FALLBACK OK
node test/workspace-exec.js              # WORKSPACE EXEC OK
node test/project-commands.js            # PROJECT COMMANDS OK
node bench/fixtures/run-fixture.js       # FIXTURE SCORE 1/1
```

`npm test` was rerun after the final fixes: **exit 0, all suites OK**. If it ever
hangs, kill stale headless Edge mocks:

```bash
pkill -f "copilot-harness-mock-"
npm test
```

The full run includes `e2e-mock`, `mcp-smoke`, `regression`, and `pty-tui`.

## Next concrete steps

1. `git status`; the tree should be clean.
2. Run:
   ```bash
   node test/subagent.js
   node test/fallback.js
   node test/runtime-modules.js
   node test/workspace-exec.js
   node bench/fixtures/run-fixture.js
   npm test
   ```
3. If green, no commit is needed for the runtime; only benchmark artifacts change.
4. Optional: run one benchmark task to confirm the new prompt/runtime still
   solves code (paid model):
   ```bash
   export OPENCODE_API_KEY='...'   # never write the key into the repo
   node bench/run-benchmark.js --phase feature-final --tasks google__gson-2337
   ```
   Candidate 3 benchmark data remains at `bench/results/candidate3.json`;
   holdout at `holdout-candidate3.json`. Do not overwrite them.
5. Only if needed: run full primary benchmark and compare pass first, then
   turns/time/prompt.

## Known limitations / risks

- `agent.spawn` child is tested with the fake OpenCode provider. The Edge/Copilot
  child-tab path is implemented but not live-tested; it creates a new tab because
  the child worktree has a different canonical workspace. The result sets
  `snapshotRemoved:true` and does not expose the deleted snapshot path.
- Subagent child runs with `--yolo` inside an isolated worktree snapshot; the
  prompt says do not edit. Parent only receives the final report.
- Background test jobs use a git worktree snapshot. If `git worktree` fails, the
  job falls back to the live workspace and still marks `stale` by revision.
- Stale `harness-subagent-*` worktrees are pruned at startup and on normal exit.
- Full `npm test` can flake when stale headless Edge processes accumulate or
  ports are exhausted. Kill `copilot-harness-mock-*` before rerunning.
- `HARNESS_FALLBACK_MODELS` is opt-in; benchmark must keep one fixed model.
- Hooks are arbitrary local shell commands. Do not enable them for untrusted
  repositories.
- `HARNESS-12-STATUS.md` currently describes the uncommitted state, including
  subagent and snapshot background jobs.

## Key commands / env

```bash
# unit + integration
node agent.js --selftest
node test/runtime-modules.js
node test/subagent.js
node test/fallback.js
node test/workspace-exec.js
node bench/fixtures/run-fixture.js

# benchmark (paid model, key only via env)
export OPENCODE_API_KEY='...'
node bench/run-benchmark.js --phase candidate --tasks primary --resume
node bench/summarize.js baseline candidate3 holdout-candidate3
```

Benchmark environment: JDK 11 at `/opt/homebrew/opt/openjdk@11`, Node 16 under
`bench/tools`, Maven 3.9. Dataset CSV is downloaded by `bench/download-data.sh`;
hidden test/solution patches live in ignored `bench/private/`.
