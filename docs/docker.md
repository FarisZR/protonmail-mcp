# Deploy protonmail-mcp

Start with the [initial Bridge login and setup](../README.md#quick-start).
The [Compose file](../compose.yaml) pairs a headless Bridge container with
`protonmail-mcp`. Bridge has no published ports. The MCP listener is mapped to
host loopback on port 8788. The [optional ChatGPT guide](chatgpt.md) adds a tunnel client.
You supply a TLS reverse proxy for public OAuth.

## Image tags

The [Docker workflow](../.github/workflows/docker.yml) builds a local Linux AMD64
image and runs it offline as a non-root user. It checks the CLI, the writable
data directory, SQLite and both PDF tools before the multi-platform build.
Pull requests build without publishing. Pushes to `main` publish `edge` and
`sha-<full-commit>`. Published semantic-version releases also produce version
tags and, for stable releases, `latest`. The workflow can also be started manually.

The installer pulls the published image without a GitHub login. To update later,
set `PROTONMAIL_MCP_TAG` in `.env`, then run `docker compose pull protonmail-mcp`
and `docker compose up -d --wait protonmail-mcp`. With the tunnel enabled, use
both Compose files as shown in the [ChatGPT guide](chatgpt.md).
The workflow summary lists the published tags and digest.

## Manual setup and credential repair

These are the steps automated by `./setup.sh`. For a **new install**, copy
`.env.example` to `.env`, restrict it with `chmod 600 .env`, and set a random
hexadecimal `KEYRING_PASSPHRASE` before login. Do not overwrite an existing file.

```sh
docker compose pull
docker compose run --rm --no-deps protonmail-bridge init
# In Bridge: login (if needed), info, exit
docker compose up -d --wait --wait-timeout 180 protonmail-bridge
```

For a **password correction** or a verified Bridge certificate change, repeat
only the following block with the username from `info`. Use the same mailbox.
The prompt expects your **Bridge** password, not your Proton account password.

```sh
docker compose run --rm --no-deps protonmail-mcp setup-bridge --username YOUR_BRIDGE_USERNAME
docker compose up -d --force-recreate --wait protonmail-mcp
docker compose exec protonmail-mcp protonmail-mcp doctor
```

If you lost the Bridge login details, stop the two services with
`docker compose stop protonmail-mcp protonmail-bridge` before running the
interactive Bridge command above. Do not start a second Bridge using the same
vault. Never delete the volumes or change the keyring passphrase to troubleshoot.

## Persistent state

Use a **new MCP data volume** when replacing a previous installation. Back up old
volumes first. Do not copy old profiles or grant files into the new volume.
A working Bridge account need not be recreated: if keeping your existing Bridge,
verify its connectivity, run the MCP setup command and reauthorize clients.
Replace custom startup probes, shell wrappers and proxy targets with the current
[Compose service definitions](../compose.yaml). This is not an image-only upgrade.

- `data:/data` holds `bridge.json`, the pinned certificate, client grants, OAuth
  state, audit records, subscriptions and pending outgoing label jobs. Keep it
  private and persistent across restarts of the new service.
- `bridge:/root` holds Bridge's separate vault. The MCP service does not mount it.
- `bridge-grpc:/run/protonmail-bridge` shares the sender-discovery socket and
  token. The MCP service mounts this volume read-only.

## Private MCP and public OAuth

| Caller | Destination |
| --- | --- |
| Authenticated tunnel on the Compose network | `http://protonmail-mcp:8788/mcp` |
| Authenticated tunnel on the Docker host | `http://127.0.0.1:8788/mcp` |
| OAuth client or browser | Your HTTPS issuer, for example `https://auth.example.org` |

Set `PROTONMAIL_MCP_PUBLIC_URL=https://auth.example.org` in `.env`. Use the same
origin for `MCP_OAUTH_TRUSTED_ORIGINS` and `HARPOON_OAUTH_FORWARD_ORIGINS` on
tunnel clients that use those settings. Point the tunnel's `MCP_SERVER_URL` at
the private URL above. Keep tunnel credentials outside this repository.

Example Caddy site on the Docker **host**. A containerized proxy on the same
network would use `protonmail-mcp:8788` instead of loopback.

```caddyfile
auth.example.org {
    @oauth path /.well-known/oauth-protected-resource /.well-known/oauth-authorization-server /oauth/register /oauth/authorize /oauth/token /oauth/revoke
    handle @oauth {
        reverse_proxy 127.0.0.1:8788
    }
    handle {
        respond 404
    }
}
```

Recreate the service and check both sides of the boundary:

```sh
docker compose up -d protonmail-mcp
curl -fsS http://127.0.0.1:8788/.well-known/oauth-protected-resource
curl -fsS https://auth.example.org/.well-known/oauth-authorization-server
curl -i https://auth.example.org/mcp   # expect the proxy's 404, not an MCP response
```

## Client approval

Registration and OAuth consent are automatic. A new client normally needs manual
approval within five minutes. Match the ID against your current registration
before approving. Replace `CLIENT_ID` with the ID, not the client name.

```sh
docker compose exec protonmail-mcp protonmail-mcp agent list
docker compose exec protonmail-mcp protonmail-mcp agent approve CLIENT_ID
# To block a previously approved client:
docker compose exec protonmail-mcp protonmail-mcp agent revoke CLIENT_ID
```

Auto-approval gives every newly registered client the server's permission ceiling.
Use it **only** when access to the private endpoint is independently authenticated.
See the [security model](../SECURITY.md).

## Compose configuration

Edit `.env` and run `docker compose up -d` to apply changes. A restart alone does
not load changed Compose variables.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PROTONMAIL_MCP_PUBLIC_URL` | `http://127.0.0.1:8788` | Public OAuth origin. Use HTTPS outside loopback, no path. |
| `PROTONMAIL_MCP_AI_ACCESS_LABEL` | `AI` | One Proton label name, not a folder path. |
| `PROTONMAIL_MCP_AUTO_APPROVE_AGENTS` | `false` | Activate new clients without operator approval. |
| `PROTONMAIL_MCP_PERMISSION_PRESET` | `read_only` | Maximum permissions for all clients. |
| `PROTONMAIL_MCP_BIND` | `127.0.0.1` | Host bind address. Keep it private. |
| `PROTONMAIL_MCP_TAG` | `edge` | Image tag for `ghcr.io/fariszr/protonmail-mcp`. Prefer `sha-<full-commit>` for production. |
| `KEYRING_PASSPHRASE` | unset | Optional Bridge keyring passphrase. Set before initialization and keep stable. |

`read_only` allows reads including downloads. `send_only` adds drafts and sending
(50 calls per sending tool per hour). `supervised` includes organization and
limits each sending tool to 200 calls/hour and each bulk or folder-management
tool to 100/hour. `full` removes those preset rate limits, not the label,
grant checks or confirmations. No preset provides permanent deletion.

## Troubleshooting

- **Bridge sign-in or certificate changed:** verify the private network, then run
  `setup-bridge` again using the current Bridge credentials. Restart the MCP
  service and run `doctor`. Do not disable TLS verification.
- **Empty mail list:** check the actual folder and label in Proton, wait for Bridge
  to sync, and try a new call. An Inbox search does not include archived messages.
- **No alternate From addresses:** verify the read-only Bridge gRPC mount. Only
  send from an address enabled for the signed-in account.
- **OAuth succeeds but a tool fails:** check the client status, preset and issuer.
  Reconnect after an expired registration. Check the public proxy never routes
  `/mcp`, even if OAuth appears to work.
- **Uncertain delivery after a timeout:** check Sent in Proton before retrying.
  A connection failure after submission does not prove non-delivery.
