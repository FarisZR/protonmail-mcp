#!/bin/sh
set -eu
if [ "${1:-}" = setup-bridge ]; then
  shift
  exec node /app/docker/setup-bridge.mjs "$@"
fi
exec protonmail-mcp "$@"
