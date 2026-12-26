# protonmail-mcp

A headless [Model Context Protocol](https://modelcontextprotocol.io/) server for one
Proton Mail Bridge account. Connect ChatGPT through an authenticated
[OpenAI MCP tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
and choose which messages it can read by applying a Proton label.

- **Read:** search live mail, follow threads, read PDF or text attachments, view scans
  and photos, and download larger files in chunks.
- **Write:** save drafts, send, reply, forward, organize folders and labels, and update flags.
  A permission preset controls which tools are available.
- **Subscribe:** receive signed webhook notifications for new Inbox mail and replies.

The server speaks Streamable HTTP at `/mcp`. It has no desktop app, settings UI,
local mail index, scheduler, public file server or stdio transport.

## Docker image

[GitHub Actions](https://github.com/FarisZR/protonmail-mcp/actions/workflows/docker.yml)
builds and tests the image, then publishes Linux AMD64 and ARM64 variants to
`ghcr.io/fariszr/protonmail-mcp`. Use `edge` for the latest build from `main`
or pin `sha-<full-commit>` in production. See [image tags and setup](docs/docker.md#image-tags).

**Breaking change:** start with a fresh MCP data volume, run `setup-bridge`
and reconnect your OAuth clients. Previous profiles, grants, tokens and environment
variable names are not imported. Your Proton mailbox is separate from this volume.

## Quick start

You need Docker Compose and a Proton plan that includes Bridge. In Proton Mail,
create the label **AI** and apply it to a test message. Copy [.env.example](.env.example)
to `.env` and review the settings. Start with `PROTONMAIL_MCP_PERMISSION_PRESET=read_only`
if you only need search and attachments. Compose defaults to `supervised`, which **allows sending**.

```sh
docker compose build protonmail-mcp  # or: docker compose pull protonmail-mcp
docker compose run --rm protonmail-bridge init
# In Bridge, run: login, then info, then exit.
docker compose up -d protonmail-bridge
docker compose run --rm --no-deps protonmail-mcp setup-bridge --username YOUR_BRIDGE_USERNAME
docker compose up -d
docker compose exec protonmail-mcp protonmail-mcp doctor
```

Enter your Proton account password **only in Bridge**. The setup prompt takes the
separate Bridge password from `info`. It pins the Bridge certificate on the private
Docker network. The doctor command checks IMAP and SMTP without sending mail.

## Connect ChatGPT

1. Give the tunnel private access to `http://protonmail-mcp:8788/mcp` on the Compose
   network or `http://127.0.0.1:8788/mcp` on the host. **Never publish /mcp.**
2. Set `PROTONMAIL_MCP_PUBLIC_URL` to your HTTPS OAuth origin. Publish only the
   [OAuth routes](docs/docker.md#private-mcp-and-public-oauth), then recreate the service.
3. Connect using OAuth. Check the pending client ID and approve it using the
   [operator commands](docs/docker.md#client-approval). Do not identify a client by its display name alone.
4. Ask the agent to list the latest authorized Inbox message. Remove the label in Proton
   and check that a **new** read no longer returns it. Removing a label cannot retract
   information a client already received.

## Documentation

- [Deployment, configuration and troubleshooting](docs/docker.md)
- [Mail tools and attachment examples](docs/tools.md)
- [Access label, grants and security boundaries](SECURITY.md)
- [Contributing and running tests](CONTRIBUTING.md)

The project is maintained at [FarisZR/protonmail-mcp](https://github.com/FarisZR/protonmail-mcp).
It is derived from [MailPouch](https://github.com/chandshy/mailpouch) by Charles Handshy
and distributed under the [MIT license](LICENSE).
