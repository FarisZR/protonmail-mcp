# Upgrade from MailPouch to protonmail-mcp

The project moved from `FZR-forks/mailpouch` to
[FarisZR/protonmail-mcp](https://github.com/FarisZR/protonmail-mcp).
This is a single-account, headless Proton Mail Bridge server. It replaces the
HTTP mail service, not a desktop installation.

1. Back up the Bridge and MCP data volumes. Check for pending scheduled sends or
   reminders **before** switching: they will no longer run. Confirm one Bridge
   account with a pinned certificate and a valid access label.
2. For an **existing Komodo deployment**, keep the service name, private tunnel
   URL, public OAuth issuer, Bridge network, gRPC mount and `/data` volume. Change
   only the MCP image to a verified `ghcr.io/fariszr/protonmail-mcp:sha-<full-commit>`
   tag. Existing wrappers can still run `/app/docker/entrypoint.sh daemon`.
3. For an **existing standalone Compose deployment**, stop the old stack without
   deleting its volumes. Set `COMPOSE_PROJECT_NAME=mailpouch` and
   `PROTONMAIL_MCP_DATA_VOLUME=mailpouch_mailpouch` in `.env` if you used the
   old defaults. For custom projects, use the actual old project and volume
   names. Check `docker compose config --volumes` and the volume mappings before
   starting. The new Compose service is named `protonmail-mcp`.
4. Check `doctor`, OAuth discovery and the client grant. Refresh the client's
   tool catalog. Test a labeled and an unlabeled message using a fresh call.
   Do not publish the MCP route to fix a tunnel error.

## Compatibility

Use `PROTONMAIL_MCP_*` settings for new installs. Existing `MAILPOUCH_*` values
for supported options remain fallbacks; the new names take precedence. Do not
set both sets of names. Old configuration switches cannot disable the label
requirement. The Docker image retains the `mailpouch` executable alias,
`/run/mailpouch-bridge` mount and `/data/.mailpouch*` state paths to preserve
startup probes, credentials, grants, OAuth tokens and pending label jobs.

There is no settings server, tray, stdio mode, keychain import, account switcher,
local search index, scheduled delivery, permanent delete or unrelated integration.
Use the [operator CLI](docker.md#client-approval) for grants and the
[mail tools](tools.md) for mailbox operations.
