# protonmail-mcp

Let an AI assistant read **only the Proton Mail messages you label**. For example,
label a receipt **AI** and ask your assistant to find the total in its PDF.
It can also search threads and read images. Sending and editing are off by default.

This is a self-hosted connector. Proton Mail Bridge signs in to your account
on your computer. The connector checks the label before returning mail to an
[MCP](https://modelcontextprotocol.io/) client, such as ChatGPT. Information
you ask it to read **is sent to that client**. There is no web inbox or settings UI.

## Quick start

You need a Proton plan that includes [Bridge](https://proton.me/mail/bridge),
[Docker with Compose](https://docs.docker.com/compose/install/), Git and a
terminal on Linux, macOS or Windows with WSL. Keep Docker running while you
use the connector. You do **not** need Node.js or a GitHub account.

1. In Proton Mail, create a **label** named `AI` (not a folder) and apply it
   to one harmless test message in your Inbox.
2. Run these commands:

   ```sh
   git clone https://github.com/FarisZR/protonmail-mcp.git
   cd protonmail-mcp
   ./setup.sh
   ```

3. At the Bridge prompt, enter `login` and sign in with Proton. Enter `info`
   and note the **Bridge Username and Password** privately. Enter `exit`.
4. When the installer asks, use those **Bridge** credentials. Your Proton
   account password goes only into Bridge. Wait for `Ready`.

The installer downloads both images, generates a keyring passphrase in `.env`,
checks both mail connections without sending mail, and starts the server.
Back up `.env` securely with your Docker volumes. If a step fails, see
[manual setup and repair](docs/docker.md#manual-setup-and-credential-repair).

## Connect your assistant

- **ChatGPT:** follow the [tunnel setup](docs/chatgpt.md). You need access to
  OpenAI tunnels and a public HTTPS hostname for OAuth. The local address alone
  will not work from ChatGPT. **Never expose `/mcp` to the internet.**
- **Local MCP client:** on the same computer, add a Streamable HTTP server at
  `http://127.0.0.1:8788/mcp`. Choose OAuth with dynamic client registration.
  Opening that URL in a browser is not a login flow.

By default, approve each new client within five minutes. Verify its registration
ID before approving; the display name alone is not proof of identity.

```sh
docker compose exec protonmail-mcp protonmail-mcp agent list
docker compose exec protonmail-mcp protonmail-mcp agent approve CLIENT_ID
```

Replace `CLIENT_ID` with the pending ID. Then ask: **“List the subject of the
newest message in my Inbox. Don't change anything.”** You should see your
test message. Remove its label, wait for Bridge to sync, and ask for a **fresh**
lookup. Removing access cannot retract content the assistant already received.

## Next steps

- [Read attachments, search, draft and organize mail](docs/tools.md)
- [Enable sending or change the access label](docs/docker.md#compose-configuration)
- [Docker image tags, troubleshooting and backups](docs/docker.md)
- [Security and privacy](SECURITY.md) · [Development](CONTRIBUTING.md)

This server supports one Bridge account. It uses a dedicated data volume and
does not import previous installations. [GitHub Actions](https://github.com/FarisZR/protonmail-mcp/actions/workflows/docker.yml)
publishes Linux AMD64 and ARM64 images at `ghcr.io/fariszr/protonmail-mcp:edge`.

Derived from [MailPouch](https://github.com/chandshy/mailpouch) by Charles Handshy.
[MIT license](LICENSE).
