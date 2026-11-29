# 12-feature implementation status

All features are provider-agnostic and run inside the harness. Copilot UI keeps
one fenced block per turn; multi-action and `repo.fix_verify` pack the mechanics
into that block.

| # | Feature | Status | Where | Evidence |
|---|---|---|---|---|
| 1 | Lifecycle hooks | done | `hooks.js`, `agent.js` | `test/runtime-modules.js`; fixture Stop hook |
| 2 | Stop gate + revision evidence | done | `agent.js`, `workspace-exec.js` | fixture blocks DONE once; testRuns carry revision/status |
| 3 | Subagents | done (provider-backed) | `subagents.js`, `agent.spawn` | `test/subagent.js`; child worktree + session + report |
| 4 | Structured plan/todo | done | `plan.js`, `plan.update` | runtime-modules plan test |
| 5 | Multi-action envelope | done | `parseReply`, actions loop | fixture uses `{"version":1,"actions":[...]}` |
| 6 | Background jobs | done (snapshot-isolated) | `workspace-exec.js`, `workspace.job(s)` | runtime-modules job test; snapshot worktree |
| 7 | Checkpoints/rewind | done | `checkpoints.js`, `checkpoint.*` | runtime-modules create/restore test |
| 8 | Diagnostics adapters | done | `workspace-exec.js` | Java/TS/JS/Python/Go/Rust selectors + parser test |
| 9 | Path rules + learned memory | done | `rules.js` | runtime-modules glob/memory test |
| 10 | Session search/replay | done | `session-index.js`, `history.search` | runtime-modules search test |
| 11 | Worktree/sandbox | done | `--worktree`, policy modes | CLI flag; benchmark already uses isolated checkouts |
| 12 | Model routing/fallback | done (opt-in) | `HARNESS_FALLBACK_MODELS` | `test/fallback.js`; benchmark pins one model |

## Quick checks

```bash
node agent.js --selftest
node test/runtime-modules.js
node test/subagent.js
node test/fallback.js
node test/workspace-exec.js
node test/project-commands.js
node test/repo-tools.js
node bench/fixtures/run-fixture.js
node test/e2e-mock.js
node test/regression.js
```

## Notes / limits

- Hooks are local shell commands with timeouts; do not enable them for
  untrusted repositories.
- `agent.spawn` creates a git worktree snapshot with tracked dirty changes and
  untracked files, then runs a child `agent.js` with its own session/home/budget.
  The parent receives only the final report; the result marks `snapshotRemoved`
  and never exposes the deleted snapshot path. `HARNESS_SUBAGENT=1` blocks recursion.
- Stale `harness-subagent-*` worktrees are pruned on startup and removed on
  normal process exit; `git worktree prune` runs as a fallback.
- Background tests run in an isolated snapshot of the workspace. A completed job
  is marked stale when the parent worktree revision changed, so it cannot satisfy
  Stop for a different revision.
- Model fallback is opt-in via `HARNESS_FALLBACK_MODELS`; benchmark runs keep
  one fixed model so baseline/candidate stay comparable.
