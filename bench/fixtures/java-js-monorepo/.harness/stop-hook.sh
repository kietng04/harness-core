#!/bin/sh
cat >/dev/null
if [ ! -f .hook-once ]; then
  : > .hook-once
  echo '{"decision":"block","reason":"stop hook wants one more evidence turn"}'
  exit 2
fi
echo '{"decision":"allow"}'
