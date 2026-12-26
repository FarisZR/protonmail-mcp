# Connect ChatGPT through an OpenAI tunnel

Finish the [local setup](../README.md#quick-start) first. The tunnel carries
private MCP calls. A separate public HTTPS endpoint handles browser sign-in.
You need a domain, a reverse proxy and a workspace with access to custom MCP
servers and [OpenAI tunnels](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels).
If your workspace does not offer tunnels, use a local MCP client instead.

## 1. Publish only the OAuth endpoints

Choose a hostname such as `auth.example.org` and point its DNS to your TLS
reverse proxy. Use the [Caddy example](docker.md#private-mcp-and-public-oauth)
or equivalent. Replace the sample hostname everywhere. Do not forward port 8788
from the internet. The proxy must be able to reach that port privately.

## 2. Create the tunnel

In OpenAI Platform's tunnel settings, create a tunnel for this connector.
Creating a tunnel requires Tunnels Read + Manage. Use a runtime API key with
Tunnels Read + Use. Edit the existing `.env` **without replacing the keyring
passphrase**. Set these three values, without a trailing slash on the URL:

```dotenv
PROTONMAIL_MCP_PUBLIC_URL=https://auth.example.org
OPENAI_MCP_TUNNEL_ID=your-tunnel-id
OPENAI_MCP_TUNNEL_KEY=your-runtime-api-key
```

Keep the file private. Do not paste it into chat, logs or bug reports.
From the checkout, run:

```sh
docker compose -f compose.yaml -f compose.tunnel.yaml up -d --wait --wait-timeout 180
docker compose -f compose.yaml -f compose.tunnel.yaml ps
curl -fsS https://auth.example.org/.well-known/oauth-authorization-server
curl -s -o /dev/null -w '%{http_code}\n' https://auth.example.org/mcp
```

Both mail services and the tunnel should be healthy. The first URL should
return JSON with your HTTPS issuer. The second must return the proxy's
**404**, not an MCP response. Test public access from outside your network.
Use both `-f` flags for future stack updates and restarts.

## 3. Add the client

In ChatGPT, choose **Add custom MCP server**, select **Tunnel**, choose your
tunnel and select **OAuth**. Complete the connection. Menu names may vary
by workspace. The tunnel already knows the private server URL.

[Approve the new registration](docker.md#client-approval) in the terminal
within five minutes, then retry the connection if prompted. Leave automatic
approval disabled unless the endpoint is independently protected. Test with a
single labeled message as described in the [quick start](../README.md).

If the tunnel does not become healthy, check the ID, the key's Tunnels Read +
Use permission and whether the public issuer is reachable from the Docker host.
Inspect `docker compose -f compose.yaml -f compose.tunnel.yaml logs --tail=30 tunnel-client`
locally. Do not share unredacted logs. Never make the MCP route public to fix
a tunnel problem.
