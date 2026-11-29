# SWE-PolyBench Verified benchmark for harness-core

This directory freezes a small, reproducible slice of
`AmazonScience/SWE-PolyBench_Verified` and runs it through `agent.js` with
OpenCode as a text-only model transport.

## Model policy

The benchmark uses **one model for both baseline and candidate**. The model is
recorded in every result file. The official runs use the paid OpenCode Go model
`opencode-go/deepseek-v4.1-flash` (requires `OPENCODE_API_KEY`; the model id is
whatever `opencode models opencode-go` lists for the account). Earlier free
models (`opencode/hy4-flash-free`, `opencode/deepseek-v4.1-flash-free`) were
used only for smoke tests; they hit provider quota after 1-2 tasks and one of
them called OpenCode's own read tool.

If a run hits `provider_rate_limit`/timeout with no output, the per-task
checkpoint is kept and the remaining tasks are marked missing, not failed.
If the model changes, both baseline and candidate must be rerun on the same
model.

### History hygiene

Every benchmark checkout is sanitized after `git checkout <baseCommit>`:
origin is removed, all refs except the current branch are deleted, reflog is
expired, and `git gc --prune=now` runs. This prevents the model from reading a
future fix commit with `git log/show`. The dataset's own Dockerfile does the
same cleanup.

## Tasks

Primary (used for baseline/candidate):

| id | language | repo | base commit | hidden test |
|---|---|---|---|---|
| google__gson-2337 | Java | google/gson | 0adcdc80d5ef3a40086a8abd6e2f55164a7c2597 | JsonReaderTest |
| google__gson-2475 | Java | google/gson | 7b5629bcfca156051253db7d6f6510db5862a967 | JsonWriterTest |
| mrdoob__three.js-14836 | JavaScript | mrdoob/three.js | c570b9bd95cf94829715b2cd3a8b128e37768a9c | Box3.tests.js |
| sveltejs__svelte-464 | JavaScript | sveltejs/svelte | 79c456333c255a8ae23acf02ed714b624cd1cca9 | validator test |

Holdout (not used for tuning): gson-2134, gson-2071, svelte-477,
svelte-630. They are in `tasks.json`. Candidate holdout result: 2/4 (both Java
pass, both Svelte fail for issue/test mismatch).

`bench/select-tasks.py` regenerates `tasks.json` and copies the hidden test
patch + solution patch into `bench/private/` (git-ignored). The agent workspace
is a clean checkout of `baseCommit`; it never receives either patch.

## Run

```bash
# one-time
./bench/download-data.sh
python3 bench/select-tasks.py
node bench/run-benchmark.js --validate --tasks primary   # solution must pass
node bench/run-benchmark.js --calibrate --tasks primary  # P2P environment baseline

# baseline / candidate (the key is read from the environment, never stored)
export OPENCODE_API_KEY='...'
node bench/run-benchmark.js --phase baseline  --tasks primary --resume
node bench/run-benchmark.js --phase candidate --tasks primary --resume

# summarize
node bench/summarize.js baseline candidate
```

Per task, the runner keeps:

- `bench/runs/<phase>-<time>/<task>/workspace` — agent checkout
- `.../agent.patch` — diff produced by the agent
- `.../harness.log` — harness/OpenCode trace
- `.../grade/<task>` — separate clean checkout with agent patch + hidden tests
- `.../grade/<task>.test.log` — verifier output

The score is the hidden verifier, never the agent's DONE message. A task passes
only when every F2P test passes and no P2P test regresses versus the clean-base
calibration.

Latest primary result: baseline 3/4 (47 turns, 791s), candidate 3 3/4
(29 turns, 489s). See `bench/results/REPORT.md`.

## Environment

- JDK 11 (`/opt/homebrew/opt/openjdk@11`) for the gson tasks.
- Node 16.20.2 in `bench/tools` for the JavaScript tasks.
- Maven 3.9 and npm on `PATH`.
- No Docker required. Test setup (`npm install`, `npm i --prefix test`) is done
  once per task and cached under `bench/cache/`.

Known adaptations (documented, not hidden):

- Java: the dataset's Docker command is reduced to
  `mvn -pl <module> -am -Dtest=<class> test`; the same test patch and F2P/P2P
  names are used.
- Mocha tasks: `--reporter json` is replaced with `--reporter tap` so test names
  remain machine-readable.
- three.js 0.124+ needs `npm i --prefix test`; the benchmark performs that in a
  throwaway install and uses a shared `node_modules` cache.

## Fixture

```bash
node bench/fixtures/run-fixture.js
```

The fixture is a root package.json plus a Maven `backend` module. Its frontend
test is always green. Score 1/1 requires: the prompt recommends the Maven module
test, the trace records that test running, and the Java verifier passes after
`fix.patch`.
