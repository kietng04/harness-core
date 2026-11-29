#!/usr/bin/env node
'use strict';

const args = process.argv.slice(2);
const mi = args.indexOf('--model');
const model = mi >= 0 ? args[mi + 1] : '';
const sessionID = 'ses_fallback_fake';

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

if (/bad/.test(model)) {
  emit({
    type: 'error',
    timestamp: Date.now(),
    sessionID,
    error: {
      name: 'APIError',
      data: { message: 'rate limit reached (429)', statusCode: 429, isRetryable: true },
    },
  });
} else {
  emit({ type: 'step_start', timestamp: Date.now(), sessionID, part: { id: 's1', messageID: 'm1', sessionID, type: 'step-start' } });
  emit({
    type: 'text',
    timestamp: Date.now(),
    sessionID,
    part: {
      id: 't1',
      messageID: 'm1',
      sessionID,
      type: 'text',
      text: 'DONE\nFallback model answered.',
      time: { start: Date.now(), end: Date.now() },
    },
  });
  emit({
    type: 'step_finish',
    timestamp: Date.now(),
    sessionID,
    part: {
      id: 'f1', messageID: 'm1', sessionID, type: 'step-finish', reason: 'stop',
      tokens: { total: 1, input: 1, output: 1, reasoning: 0, cache: { write: 0, read: 0 } }, cost: 0,
    },
  });
}
