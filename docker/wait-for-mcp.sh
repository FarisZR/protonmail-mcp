#!/bin/sh
# Start the OpenAI tunnel client only once protonmail-mcp answers, and restart it if
# it never becomes ready.
#
# tunnel-client discovers protonmail-mcp's OAuth metadata once, at startup. If
# protonmail-mcp is not listening yet (host reboot, Docker upgrade: every container
# starts at once and dockerd ignores depends_on), discovery fails, the client
# logs "startup catalog failed; control-plane polling disabled" and stays up
# but dead, so ChatGPT can no longer reach protonmail-mcp.
set -u

MCP_METADATA_URL="http://protonmail-mcp:8788/.well-known/oauth-protected-resource"
READY_URL="http://127.0.0.1:8080/readyz"
CHECK_INTERVAL=30
MAX_FAILURES=10   # 10 x 30 s = 5 minutes not ready

until wget -q -T 5 -O /dev/null "$MCP_METADATA_URL"; do
  echo "Waiting for protonmail-mcp at $MCP_METADATA_URL"
  sleep 5
done
echo "protonmail-mcp is up; starting tunnel-client"

/usr/bin/tunnel-client run &
child=$!
trap 'kill -TERM "$child" 2>/dev/null; wait "$child"; exit 0' TERM INT

# Watchdog: exit when the client stays not-ready, so the restart policy starts
# a fresh container that waits for protonmail-mcp again.
failures=0
while kill -0 "$child" 2>/dev/null; do
  sleep "$CHECK_INTERVAL" &
  wait $!
  if wget -q -T 5 -O /dev/null "$READY_URL"; then
    failures=0
  else
    failures=$((failures + 1))
  fi
  if [ "$failures" -ge "$MAX_FAILURES" ]; then
    echo "tunnel-client not ready for $((CHECK_INTERVAL * MAX_FAILURES)) s; exiting so Docker restarts it" >&2
    kill -TERM "$child" 2>/dev/null
    wait "$child"
    exit 1
  fi
done
wait "$child"
