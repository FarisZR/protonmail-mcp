#!/bin/sh
set -eu
export PROTONMAIL_MCP_HOST="${PROTONMAIL_MCP_HOST-${MAILPOUCH_HOST-0.0.0.0}}"
export PROTONMAIL_MCP_BRIDGE_GRPC_CONFIG="${PROTONMAIL_MCP_BRIDGE_GRPC_CONFIG-${MAILPOUCH_BRIDGE_GRPC_CONFIG-/run/mailpouch-bridge/grpcServerConfig.json}}"
if [ "${1:-}" = setup-bridge ]; then
  shift
  exec node /app/docker/setup-bridge.mjs "$@"
fi
exec protonmail-mcp "$@"
