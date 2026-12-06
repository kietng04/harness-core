/**
 * CLI usage help & argument parser for harness-core (v9).
 * Zero external dependencies.
 */

'use strict';

const VALUE_FLAGS = new Set([
  '--session', '--cdp', '--chat-url', '--max-turns', '--max-total-ms',
  '--max-turn-ms', '--profile', '--workdir', '--auto-compact', '--verify', '--lang',
  '--search', '--grep', '--outline', '--map', '--daemon',
  '--provider', '--model', '--api-base', '--api-key', '--opencode-agent', '--opencode-bin',
  '--patch-format', '--worktree',
]);

function usage() {
  return [
    'Edge Copilot terminal harness (v9)',
    '',
    'Usage:',
    '  node agent.js "goal"                 run a goal (default: yolo)',
    '  node agent.js --ask "goal"           approve each action',
    '  node agent.js --yolo "goal"          host unrestricted, no approvals',
    '  node agent.js --preview "goal"       propose only, never execute',
    '  node agent.js --readonly "goal"      engine-enforced read-only + sandbox',
    '  node agent.js --isolated "goal"      OS kernel Seatbelt / bwrap isolation',
    '  node agent.js --no-network "goal"    kernel-block IP network traffic inside sandbox',
    '  node agent.js --report "goal"        print run metrics & tool timing summary',
    '  node agent.js --continue [file]      resume a saved session',
    '  node agent.js --verify <file.json>   run manifest checks before accepting DONE',
    '  node agent.js --review "goal"        opt-in independent reviewer after verify',
    '  node agent.js --review-required "goal" reviewer result is required for done',
    '  node agent.js --no-review "goal"    disable a reviewer saved in the session',
    '  node agent.js --per-run "goal"       fresh chat before every turn',
    '  node agent.js --auto-compact 10 "goal"  COMPACT handoff -> new chat',
    '  node agent.js --new-chat            compact handoff + new chat, then exit',
    '  node agent.js --no-attach "goal"     disable the ATTACH protocol',
    '  node agent.js --launch "goal"        launch Edge (debug profile) if needed',
    '  node agent.js --login                launch Edge and wait for Copilot sign-in',
    '  node agent.js --probe                inspect selectors on the live page',
    '  node agent.js --prompt "goal"        print the first prompt, no browser',
    '  node agent.js --context              show repo instructions + memory + git',
    '  node agent.js --search "query"      local BM25F inverted repo search (no network)',
    '  node agent.js --grep "literal"      instant literal grep (trigram index)',
    '  node agent.js --outline <file>      multi-language file symbol outline',
    '  node agent.js --map [query]         PageRank dependency-ranked repo map',
    '  node agent.js --index                build/update the local search index',
    '  node agent.js --selftest             run unit tests (no browser)',
    '  node agent.js --mock                 local end-to-end test (headless Edge)',
    '  node agent.js --json "goal"          machine-readable result (used by MCP)',
    '  node agent.js --events               NDJSON control events (used by TUI)',
    '  node agent.js --provider api|anthropic|openai|gemini --model <id> "goal"',
    '                                       native zero-dep streaming API with prompt caching',
    '  node agent.js --provider opencode --model <provider/model> "goal"',
    '                                       use OpenCode CLI as a text-only provider',
    '  node agent.js [opts] -- <goal>       everything after -- is the literal goal',
    '',
    'Options:',
    '  --cdp <url>          CDP endpoint (default http://127.0.0.1:9222)',
    '  --chat-url <url>     Copilot URL (default https://copilot.cloud.microsoft/chat)',
    '  --max-turns <n>      turn budget (default 60)',
    '  --auto-compact <n>   new chat every N turns (default 10)',
    '  --workdir <dir>      project directory (default: current directory)',
    '  --worktree <dir>     create a clean git worktree and run there',
    '  --session <file>     session JSON path',
    '  --verify <file>      verification manifest (absolute command + args)',
    '  --lang <code>        answer language: vi (default) or en',
    '  --profile <dir>      Edge profile used by --launch/--login',
    '  --provider <name>    edge (default), opencode, api, openai, anthropic, gemini',
    '  --model <id>         model id (e.g. anthropic/claude-sonnet-4-5, openai/gpt-5, deepseek/deepseek-chat)',
    '  --api-base <url>     override API base URL (OpenAI/Anthropic/Gemini compatible)',
    '  --api-key <key>      override API key (prefer env vars)',
    '  --opencode-agent <n> text-only agent name (default harness-text)',
    '  --opencode-bin <p>   opencode executable (default: opencode on PATH)',
    '  --patch-format <f>   find (default) or unified; guides repo.apply_patch',
    '',
    'Env: CDP_URL, CHAT_URL, EDGE_BIN, EDGE_PROFILE, HARNESS_HOME, HARNESS_MODE,',
    '     HARNESS_NO_NETWORK=1, HARNESS_REPORT=1, HARNESS_NATIVE_TOOLS=1,',
    '     HARNESS_PROVIDER=edge|opencode|api, HARNESS_MODEL=<provider/model>,',
    '     OPENCODE_BIN, OPENCODE_AGENT, OPENCODE_TIMEOUT_MS, HARNESS_PATCH_FORMAT=find|unified,',
    '     HARNESS_LANG=vi|en, MAX_TURNS, MAX_TURN_MS, MAX_TOTAL_MS, SCRIPT_TIMEOUT_MS,',
    '     AUTO_COMPACT_TURNS, APPROVAL_TIMEOUT_MS, HARNESS_ISOLATED_BACKEND,',
    '     HARNESS_MAX_WALK_FILES, HARNESS_MAX_GRAPH_FILES,',
    '     HARNESS_REVIEW=1|required, REVIEW_MAX',
  ].join('\n');
}

function makeFlagError(msg, ErrorCtor) {
  if (typeof ErrorCtor === 'function') return new ErrorCtor('bad_flag', msg);
  const err = new Error(msg);
  err.code = 'bad_flag';
  return err;
}

function parseArgv(argv, opts = {}) {
  const flags = new Set();
  const values = {};
  const rest = [];
  const list = Array.isArray(argv) ? argv : [];

  for (let i = 0; i < list.length; i++) {
    const arg = list[i];
    if (arg === '--') {
      // Everything after -- is the literal goal, even if it starts with --.
      rest.push(...list.slice(i + 1));
      break;
    }
    if (!String(arg).startsWith('--')) {
      rest.push(arg);
      continue;
    }

    let key = arg;
    let value = null;
    const eq = arg.indexOf('=');
    if (eq >= 0) {
      key = arg.slice(0, eq);
      value = arg.slice(eq + 1);
    }

    if (key === '--continue' || key === '--map') {
      flags.add(key);
      if (value == null && list[i + 1] && !String(list[i + 1]).startsWith('--')) {
        value = list[++i];
      }
      if (value != null) values[key] = value;
      continue;
    }

    if (VALUE_FLAGS.has(key)) {
      if (value == null) value = list[++i];
      if (value == null) throw makeFlagError(key + ' needs a value', opts.ErrorCtor);
      values[key] = value;
      continue;
    }

    flags.add(key);
  }

  return { flags, values, goal: rest.join(' ').trim() };
}

module.exports = {
  VALUE_FLAGS,
  usage,
  parseArgv,
};
