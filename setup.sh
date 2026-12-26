#!/bin/sh
# Interactive first install. Passwords go only to Bridge and setup-bridge.
set -eu
cd "$(dirname "$0")"

fail() { printf 'Setup stopped: %s\n' "$*" >&2; exit 1; }
compose() { docker compose "$@"; }
[ -t 0 ] && [ -t 1 ] || fail "Run ./setup.sh in an interactive terminal."
command -v docker >/dev/null || fail "Install Docker with Compose: https://docs.docker.com/compose/install/"
compose version >/dev/null || fail "Install the Docker Compose plugin."
docker info >/dev/null 2>&1 || fail "Start Docker and check that your user can run docker."
compose up --help | grep -q -- '--wait-timeout' || fail "Update Docker Compose to a version supporting up --wait-timeout."

if [ ! -e .env ]; then
  if docker volume inspect "${COMPOSE_PROJECT_NAME:-protonmail-mcp}_bridge" >/dev/null 2>&1; then
    fail "Found an existing Bridge volume. Restore its original .env before continuing."
  fi
  umask 077
  key=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
  [ "${#key}" -eq 64 ] || fail "Could not generate a Bridge keyring passphrase."
  (set -C; while IFS= read -r line; do
    case "$line" in
      KEYRING_PASSPHRASE=*) printf 'KEYRING_PASSPHRASE=%s\n' "$key" ;;
      *) printf '%s\n' "$line" ;;
    esac
  done < .env.example > .env)
  unset key
  echo 'Created .env with a random keyring passphrase. Back it up securely with your volumes.'
else
  echo 'Using existing .env unchanged.'
fi
compose config --quiet
echo '1/4  Getting the Bridge and MCP images…'
compose pull protonmail-bridge
compose pull protonmail-mcp || compose build protonmail-mcp

bridge=$(compose ps -q protonmail-bridge)
if [ -n "$bridge" ]; then
  echo '2/4  Bridge is running; skipping interactive login.'
else
  cat <<'HELP'
2/4  In the Bridge prompt:
     login   Sign in to Proton (skip if already signed in).
     info    Note the Bridge Username and Password. Do not share them.
     exit    Return here to continue.
HELP
  compose run --rm --no-deps protonmail-bridge init
fi

echo '3/4  Waiting for Bridge to accept IMAP and SMTP connections…'
compose up -d --wait --wait-timeout 180 protonmail-bridge ||
  fail "Bridge did not start. Check docker compose logs protonmail-bridge and your keyring passphrase."

if compose run --rm --no-deps -T --entrypoint sh protonmail-mcp -c 'test -s /data/bridge.json'; then
  echo 'Verifying the existing MCP profile…'
  compose run --rm --no-deps -T protonmail-mcp doctor ||
    fail "Check your Bridge login and repeat setup-bridge as described in docs/docker.md."
else
  printf 'Bridge Username from info (usually your email): '
  IFS= read -r username
  [ -n "$username" ] || fail "A Bridge username is required."
  echo 'Use the Bridge password from info, NOT your Proton account password.'
  compose run --rm --no-deps protonmail-mcp setup-bridge --username "$username" ||
    fail "Check your Bridge credentials. See docs/docker.md for how to repeat setup-bridge."
fi

echo '4/4  Starting the private server and waiting for OAuth discovery…'
compose up -d --wait --wait-timeout 120 protonmail-mcp ||
  fail "Check docker compose ps and docker compose logs protonmail-mcp."
cat <<'HELP'
Ready. The default local MCP endpoint is http://127.0.0.1:8788/mcp (OAuth).
Create the AI label in Proton Mail and label one test message.
For a local client, follow README.md. For ChatGPT, follow docs/chatgpt.md.
Never publish /mcp on the internet.
HELP
