# 12-feature implementation status

All features are provider-agnostic and run inside the harness. Copilot UI keeps
one fenced block per turn; multi-action and `repo.fix_verify` pack the mechanics
into that block.

| # | Feature | Status | Where | Evidence |
|---|---|---|---|---|
| 1 | Lifecycle hooks | done | `hooks.js`, `agent.js` | `test/runtime-modules.js`; fixture Stop hook |
| 2 | Stop gate + revision evidence | done | `agent.js`, `workspace-exec.js` | fixture blocks DONE once; testRuns carry revision/status |
| 3 | Subagents | done (local read-only) | `repo.explore`, `agent.spawn` | runtime-modules explore test |
| 4 | Structured plan/todo | done | `plan.js`, `plan.update` | runtime-modules plan test |
| 5 | Multi-action envelope | done | `parseReply`, actions loop | fixture uses `{"version":1,"actions":[...]}` |
| 6 | Background jobs | done | `workspace-exec.js`, `workspace.job(s)` | runtime-modules background job test |
| 7 | Checkpoints/rewind | done | `checkpoints.js`, `checkpoint.*` | runtime-modules create/restore test |
| 8 | Diagnostics adapters | done | `workspace-exec.js` | Java/TS/JS/Python/Go/Rust selectors + parser test |
| 9 | Path rules + learned memory | done | `rules.js` | runtime-modules glob/memory test |
| 10 | Session search/replay | done | `session-index.js`, `history.search` | runtime-modules search test |
| 11 | Worktree/sandbox | done | `--worktree`, policy modes | CLI flag; benchmark already uses isolated checkouts |
| 12 | Model routing/fallback | done (opt-in) | `HARNESS_FALLBACK_MODELS` | provider fallback path; benchmark pins one model |

## Quick checks

```bash
node agent.js --selftest
node test/runtime-modules.js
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
- `agent.spawn` is a local read-only Explore/Reviewer adapter today. A true
  second model session is possible later through the same tool contract.
- Background tests run against the live workspace; a completed job is marked
  stale when the worktree revision changed, so it cannot satisfy Stop.
- Model fallback is opt-in via `HARNESS_FALLBACK_MODELS`; benchmark runs keep
  one fixed model so baseline/candidate stay comparable.
