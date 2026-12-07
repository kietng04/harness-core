# Harness v10 Max — MCP Sandbox Parity, Modular Agent Core, macOS Scale & 10-Task Multi-Lang Eval

Zero external npm dependencies (`playwright-core`, `ink`, `react` only). Every MCP flag, modular extraction, macOS APFS normalization, code-intel extractor, dry-run patch engine, and benchmark extension uses pure Node.js built-ins.

## 1. Real-LLM Eval Suite Expansion & Empirical Results (`opencode/hy4-flash-free`)

Expanded [`bench/eval-real-suite.js`](./bench/eval-real-suite.js) from 6 to **10 isolated multi-language tasks** (keeping all 6 v9 tasks verbatim and adding 4 harder tasks), plus `--filter <id1,id2>` and `--report-md` (`bench/results/<phase>.md`):
- `ts-rate-limiter` (TypeScript on Node 25 native `.ts`): burst clamping, fractional sub-token refill precision (`1e-9` epsilon), monotonic clock, atomic `consume(n)`, `retryAfterMs(n)`.
- `js-multi-file-router` (JavaScript `src/matcher.js` + `src/router.js`): path normalization, `:param` decoding, trailing `*` wildcard, specificity ordering, `405 Method Not Allowed` (`Allow` header) vs `404`.
- `py-dag-evaluator` (Python `pkg/parser.py` + `pkg/evaluator.py`): operator precedence, unary ops, case-insensitive multi-letter cell refs, transitive dirty invalidation, diamond DAG vs `CircularReferenceError`, `#DIV/0!` propagation & recovery.
- `c-ring-queue` (C compiled with `cc -Wall -Wextra -Werror -std=c11`): `capacity == 0` guard, wrap-around FIFO, overwrite-oldest push, `out == NULL` safe pop, zero compiler warnings.

Validation: `node bench/eval-real-suite.js --validate` reports **`EVAL SUITE VALIDATION OK (10/10 fail on base, 10/10 pass on gold)`**.

### Live Hard-4 Eval (`eval-v10-hard4`, `opencode/hy4-flash-free`, `--max-turns 10`)

During live verification, `eval-v10-hard4` uncovered a macOS symlink mismatch in `agent.js` OpenCode `compatReads`: `CFG.workdir` under `/var/folders/...` vs OpenCode's resolved `/private/var/folders/...` caused `path.relative(CFG.workdir, abs)` to emit `../../../../private/var/...`, making `policy.decide` deny Turn-1 `compatReads` with `exit=125`. Adding `resolveCompatReadPath()` (canonical `fs.realpathSync` on both root and target while keeping external symlinks denied) lifted `eval-v10-hard4` from `3/4 (75%, 329.3s)` to **`4/4 (100%, 241.8s)`**:

| Task | Language | Result | Turns | Wall (s) | Prompt (B) | Patch (B) |
|---|---|---|---:|---:|---:|---:|
| `ts-rate-limiter` | TypeScript | **PASS** | `3` | `36.2` | `15,783` | `2,237` |
| `js-multi-file-router` | JavaScript | **PASS** | `4` | `54.6` | `11,109` | `4,830` |
| `py-dag-evaluator` | Python | **PASS** | `5` | `78.7` | `27,371` | `7,867` |
| `c-ring-queue` | C (`-Werror`) | **PASS** | `7` | `72.3` | `15,904` | `4,801` |
| **Total (`eval-v10-hard4`)** | **4 languages** | **4/4 (100%)** | **19 (avg 4.75)** | **241.8s** | **70,167B** | — |

Reports: [`bench/results/eval-v10-hard4.json`](./bench/results/eval-v10-hard4.json) · [`bench/results/eval-v10-hard4.md`](./bench/results/eval-v10-hard4.md).

## 2. Core v10 Max Engineering Upgrades

### A. MCP Sandbox Parity & Controls ([`mcp-server.js`](./mcp-server.js))
- Added `'isolated'` to `ALLOWED_MODES` (`['preview', 'ask', 'yolo', 'readonly', 'isolated']`) and `copilot_run` schema.
- Exposed optional `noNetwork` (`--no-network`), `report` (`--report`), `persistentShell` (`--persistent-shell`), and `worktree` (`--worktree <path>`, validated non-empty string with control-char/null-byte rejection) in `copilot_run` and `buildRunArgv()`.
- Enriched `copilot_status` (`toolStatus()`) with live `osSandbox.probeSandbox()` (`available`, `backend`, `readProtect`, `networkBlock`) and `effectiveDefaultMode()` from `HARNESS_MODE`.
- Preserved the 2-tool MCP surface (`copilot_run`, `copilot_status`).

### B. Modular Agent Core & macOS `compatReads` Fix ([`prompt-builder.js`](./prompt-builder.js), [`copilot-dom.js`](./copilot-dom.js), [`agent.js`](./agent.js))
- Extracted [`prompt-builder.js`](./prompt-builder.js) (`parseReply`, `cleanBlock`, `canonicalScript`, `requestedSkill`, `extractOpenCodeBlock`, `mergeRanges`, `parsePlan`, `clampMiddle`, `clampTail`, `scrubSecrets`, `languageLine`, `batchToolLines`, `finalTurnInstruction`) with zero `require('./agent')`.
- Extracted [`copilot-dom.js`](./copilot-dom.js) (`SEL`, `PAGE_OWNER_KEY`, `isCopilotUrl`, `draftMatch`, `firstVisible`, `findSendButton`, `snapshot`, `waitForSubmit`, `marks`, `pageOwner`, `setPageOwner`, `dumpPage`, `allPages`, `composerVisibleInPage`, `pageHost`, `waitForComposer`, `waitForAnyComposer`, `findMockPage`, `injectMockFlags`, `findCopilotPage`, `resetChat`, `probe`) parameterized cleanly with zero circular requires.
- Preserved 100% of `agent.js`'s `module.exports` and added `resolveCompatReadPath()` for `/var` vs `/private/var` symlink safety.

### C. macOS APFS Scale, C/TS/Go Code Intel & Dry-Run Patch Engine ([`context-ledger.js`](./context-ledger.js), [`repo-search.js`](./repo-search.js), [`code-intel.js`](./code-intel.js), [`patch-engine.js`](./patch-engine.js))
- **APFS Case-Insensitive Path Normalization (`darwin`)**: `pathKey()` + `nativeRealpath()` (`fs.realpathSync.native` on macOS) across `context-ledger.js` (`record`, `preparePrompt`, `recordReadRange`, `findCachedRead`, `invalidate`) and `repo-search.js` (`walk`, `ensureTrigramIndex`, `updateTrigramFiles`, `read`, `inScope`, `parseRgOutput`, `searchPatternGroupAsync`), deduping/invalidating case-insensitively while preserving exact on-disk casing.
- **C/C++, TypeScript & Go Symbol Extraction**: `code-intel.js` adds C/C++ functions, `typedef struct`/`enum`/`union` (block + forward), and `.h` prototypes; TS generic `class Foo<T> implements Bar`, type-literal `findBraceEnd`, balanced-assign arrows, and multiline generic methods; Go `interface` methods, grouped `type (...)` blocks, generic structs, and method receivers (`receiver` + `Recv.Name` in `symbolMap`).
- **In-RAM `dryRun: true` Patch Engine**: `applyPatch()` and `applyDiff()` accept `dryRun: true`, running the full 6-tier/symbol/range/unified-diff matcher, policy/symlink containment, and syntax pre-flight and returning `{ ok, dryRun: true, previewDiff, changedFiles, changes, stats }` without mutating disk or creating `.harness/`.

## 3. Observed Verification Results (`test/v10-max.js` + Full Suite)

- `npm test`: **26/26 PASS** (`node agent.js --selftest` + 25 suites including [`test/v10-max.js`](./test/v10-max.js) with **128 assertions**; `cli --map cold boot=74ms`, `instant grep p50=5ms`, `Delta prompts: 612 bytes sent, 5769 bytes saved (90%)`).
- `node bench/fixtures/run-fixture.js`: **`FIXTURE SCORE 1/1`**.
- `node bench/abc-v4-v5-v6.js`: `cliColdBoot 346.44ms -> 123.84ms (2.8x)`, `bm25WarmP50 136.65ms -> 1.39ms (98.31x)`, `symbolP50 9.16ms -> 0.03ms (305.33x)`, `crossProcessGrep 346.44ms -> 1.17ms (296.1x)`, `shell20Cmds 26.5ms -> 7.6ms (3.49x)`, `testRepeat 271.9ms -> 33.5ms (8.12x)`.
- `node bench/perf-bench.js`: BM25F `coldMs=60.31, warm p50=1.21ms`; Trigram literal `p50=0.66ms`; Symbol `p50=0.04ms`; 6-tier cascade `6/6`; DAG 6 reads `43ms (5.58x)`; distillation `96.2%` saved (`42513 -> 1617 B`); test cache `167ms -> 31.57ms (5x)`.
- `node bench/eval-real-suite.js --validate`: **`10/10` fail on base, `10/10` pass on gold**.
- `node bench/eval-real-suite.js --phase eval-v10-hard4 --filter ts-rate-limiter,js-multi-file-router,py-dag-evaluator,c-ring-queue --provider opencode --model opencode/hy4-flash-free --max-turns 10 --report-md`: **`4/4 (100%)`**.
