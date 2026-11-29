# harness-core benchmark report

## Setup

- Dataset: `AmazonScience/SWE-PolyBench_Verified` revision
  `b3fca77b637379f0c01ad86d18753a7ac1998b53` (382 tasks).
- Model: `opencode-go/deepseek-v4.1-flash` (paid OpenCode Go), same model for
  baseline and candidate. `OPENCODE_API_KEY` is read from the environment and
  is not stored in the repo or results.
- Baseline harness: before the command-selection / evidence changes below.
- Candidate harness: baseline + the changes below. Tasks, model, turn budget
  (15), per-turn timeout (300s) and verifier are identical.
- Each run starts from a clean checkout of the dataset `base_commit`, then the
  git history is sanitized (origin removed, non-current refs deleted, reflog
  expired, `git gc --prune=now`). The hidden test patch and solution patch live
  only in `bench/private/` and are applied in a separate grading checkout.
- Every selected task was validated by applying its solution patch + hidden test
  patch: **4/4 primary pass** (`bench/results/solution-validation.json`).
- P2P calibration runs the hidden tests on clean base and records environment
  failures; those are excluded from regressions.

## Primary tasks

| id | language | repo | base commit |
|---|---|---|---|
| google__gson-2337 | Java | google/gson | 0adcdc80d5ef3a40086a8abd6e2f55164a7c2597 |
| google__gson-2475 | Java | google/gson | 7b5629bcfca156051253db7d6f6510db5862a967 |
| mrdoob__three.js-14836 | JavaScript | mrdoob/three.js | c570b9bd95cf94829715b2cd3a8b128e37768a9c |
| sveltejs__svelte-464 | JavaScript | sveltejs/svelte | 79c456333c255a8ae23acf02ed714b624cd1cca9 |

## Baseline vs candidate

Official baseline and the selected candidate (candidate 3) on the same four
tasks:

| task | baseline | candidate 3 | delta |
|---|---|---|---|
| google__gson-2337 | PASS · 13 turns · 132s · 28.1 KB | PASS · 6 turns · 109s · 37.6 KB | −7 turns |
| google__gson-2475 | PASS · 10 turns · 155s · 33.4 KB | PASS · 5 turns · 72s · 27.4 KB | −5 turns, −83s |
| mrdoob__three.js-14836 | PASS · 11 turns · 214s · 22.7 KB | PASS · 5 turns · 84s · 14.9 KB | −6 turns, −130s |
| sveltejs__svelte-464 | FAIL · 13 turns · 290s · 54.8 KB | FAIL · 13 turns · 224s · 45.9 KB | still fail |
| **total** | **3/4 · 47 turns · 791s · 139.1 KB** | **3/4 · 29 turns · 489s · 125.8 KB** | **−18 turns, −38% time, −10% prompt** |

Intermediate candidates (kept as evidence, not the default):

| run | pass | turns | wall | prompt | note |
|---|---:|---:|---:|---:|---|
| candidate 1 | 3/4 | 40 | 442s | 112.6 KB | module tests + DONE gate |
| candidate 2 | 3/4 | 48 | 553s | 150.5 KB | added all tools + long tool description; prompt made the model wander |
| candidate 3 | 3/4 | 29 | 489s | 125.8 KB | all PRs, prompt trimmed again |

Candidate 3 is the default because it keeps every new capability and has the
lowest turn count. Candidate 1 is still the fastest wall-clock run; the
difference is model nondeterminism plus the larger evidence sections, not a
verifier change.

Raw data: `bench/results/baseline.json`, `bench/results/candidate.json`,
`bench/results/candidate2.json`, `bench/results/candidate3.json`.
Logs and patches: `bench/runs/baseline-*/`, `bench/runs/candidate3-*/`.

## Holdout (candidate only)

The holdout was kept out of tuning. All four holdout solution patches validate
4/4, then the candidate harness ran them:

| task | language | candidate 3 result | turns | time | prompt |
|---|---|---|---:|---:|---:|
| google__gson-2134 | Java | PASS | 9 | 77s | 43.4 KB |
| google__gson-2071 | Java | PASS | 10 | 69s | 43.8 KB |
| sveltejs__svelte-477 | JavaScript | FAIL | 12 | 150s | 21.7 KB |
| sveltejs__svelte-630 | JavaScript | FAIL | 13 | 143s | 33.3 KB |

Holdout result: **2/4 pass** (439s). The earlier candidate-1 holdout was also
2/4 but slower (521s). Java generalizes; the Svelte held-out tasks fail for the
same reason as the primary Svelte task: the hidden test is a new
validator/runtime sample whose expected behavior is not fully described by the
issue, and the agent cannot see the hidden test patch. Do not tune on holdout.
Raw data: `bench/results/holdout-candidate3.json`.

## Changes kept

1. **OpenCode text-only provider** (`opencode-provider.js`)
   - `opencode run --format json`, one session per task, `--session` across turns.
   - Paid models get zero tools. Free models keep only `read` because OpenCode
     1.19 otherwise rejects the request with a misleading free-quota error.
   - Harness owns prompt/context, bash execution, observations and artifacts.
2. **Module-aware test commands** (`project-commands.js`)
   - Maven `<modules>` → `mvn -q -pl <module> -am test`; Gradle includes and npm
     workspaces are handled too.
   - The selected module is chosen from the issue text and changed paths, so a
     root `package.json` can no longer hide a Java module.
3. **Real `workspace.test` and `workspace.diagnostics`** (`workspace-exec.js`)
   - `workspace.test` runs the selected Maven/Gradle/npm test and returns
     `status`, `exitCode`, `failures`, `outputTail`, module and cwd.
   - `workspace.diagnostics` compiles/typechecks and returns `file:line`
     diagnostics; after a patch it returns `newDiagnostics` compared with the
     pre-patch baseline.
   - Both require `HARNESS_EXECUTION_BACKEND`; the benchmark uses `local`.
4. **DONE test-evidence gate** (`agent.js`)
   - DONE is blocked once if there is no successful test command after the last
     source change. The model gets the test evidence already recorded.
5. **Old-test guidance**
   - Prompt warns that existing tests may assert the old buggy behavior; do not
     revert a correct fix or edit tests. This removed repeated full-suite loops
     on gson.
6. **Unified diff patch format** (`repo-tools.js`)
   - `repo.apply_patch` accepts `{"format":"unified","diff":"..."}`; it runs
     `git apply --check`, applies atomically, journals before/after state and
     supports rollback for created and deleted files.
   - Selected with `--patch-format find|unified` / `HARNESS_PATCH_FORMAT`.
7. **`repo.locate` stack input** (`repo-tools.js`)
   - Accepts a pasted stack trace and resolves the first `file:line`, then uses
     the existing call hierarchy/impact/tests.
8. **Fixture** (`bench/fixtures/`)
   - Root `package.json` (frontend always green) + Maven `backend`.
   - Baseline fixture score 0/1 because only `npm test` was suggested; candidate
     score 1/1 because the Maven module test is suggested, traced via
     `workspace.test`, and verified.
9. **Regression tests**
   - `test/project-commands.js` and `test/workspace-exec.js` added to `npm test`.
   - Full `npm test` passes.

## Limitations

- In the recorded primary runs the model edited through bash (`python3`/`perl`)
  rather than `repo.apply_patch`; the unified-diff path is covered by
  `test/workspace-exec.js` and the fixture, but this round does not measure a
  model-level find/replace vs unified A/B. The switch is ready for the next
  round (`HARNESS_PATCH_FORMAT=unified`).
- `workspace.test` is exercised end-to-end by the fixture (which uses the typed
  tool). The primary runs mostly used bash `mvn`/`npm`; therefore the measured
  gain comes from module command selection, the DONE gate and prompt hygiene,
  not from the model switching to typed tools.
- Svelte tasks remain a dataset issue/test mismatch; no harness change is
  targeted at them.

## Biggest remaining failure

Svelte tasks fail in both primary and holdout runs. `sveltejs__svelte-464`’s
issue text is about `<:Self>` and component names starting with a lowercase
letter, while the hidden F2P test is `validate warns if options.name is not
capitalised` — a validator warning that the issue does not describe. The model
fixes the generator path and never touches the validator. The holdout Svelte
tasks fail the same way: new runtime/validator samples encode expected behavior
that is not inferable from the issue alone. This looks like a dataset
issue/test mismatch, not a harness regression. It is kept in the table as the
hard failure; do not tune the harness to these single tasks.

## Earlier runs not used as the official baseline

- `bench/results/baseline-free-deepseek-partial.json`: free DeepSeek quota died
  after 1.5 tasks.
- `bench/results/baseline-leaky-history.json`: before history sanitization; the
  model found future fix commits with `git log/show` and applied the gold patch.
  Kept as evidence for why the runner now sanitizes every checkout.
