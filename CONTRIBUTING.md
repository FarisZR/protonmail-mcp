# Contributing to protonmail-mcp

Use Node.js 22.13 or newer, npm 10 or newer and Poppler utilities
(`pdftotext` and `pdftoppm`). Run from the repository root:

```sh
npm ci --ignore-scripts
npm run build
npm test
docker compose config --quiet
docker build -t protonmail-mcp:local .
docker run --rm --network none protonmail-mcp:local agent list
```

Use synthetic messages, isolated profiles and local transports in tests.
Never submit real mailbox data, credentials or tunnel configuration.

Keep the server headless and mail-only. When adding a tool, review its permission
preset, grant checks, label scope, source and destination folders, cancellation
and response limits. Test denial as well as success. Update the [tool guide](docs/tools.md)
and follow the [security model](SECURITY.md).
