import { accountIdentityFingerprint } from "./accounts/identity.js";
import { AgentGrantStore } from "./agents/grant-store.js";
import { dataFile, ensureDataDir } from "./config/paths.js";
import { loadBridge, loadSettings } from "./config/loader.js";
import { createMailServer } from "./server.js";
import { OutgoingLabelQueue } from "./services/outgoing-labels.js";
import { SimpleIMAPService } from "./services/simple-imap-service.js";
import { SMTPService } from "./services/smtp-service.js";
import { startHttpTransport } from "./transports/http.js";
import { logger } from "./utils/logger.js";

async function main() {
  const [command = "daemon", action, clientId] = process.argv.slice(2);
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(`protonmail-mcp — headless, label-scoped Proton Mail Bridge MCP server

  protonmail-mcp daemon                    Serve private HTTP MCP (default)
  protonmail-mcp doctor                    Check Bridge IMAP and SMTP authentication
  protonmail-mcp agent list                List registered OAuth clients
  protonmail-mcp agent approve CLIENT_ID   Approve a pending client
  protonmail-mcp agent revoke CLIENT_ID    Block a registered client

Docker setup: docker compose run --rm --no-deps protonmail-mcp setup-bridge --username YOUR_BRIDGE_USERNAME
Documentation: https://github.com/FarisZR/protonmail-mcp#readme`);
    return;
  }
  ensureDataDir();
  const grants = new AgentGrantStore(dataFile("agents.json"));
  if (command === "agent") {
    try {
      if (action === "list") {
        for (const g of grants.list()) console.log(JSON.stringify({ id: g.clientId, name: g.clientName, status: g.status }));
      } else if (clientId && action === "revoke") {
        if (!grants.revoke(clientId)) throw new Error("Unknown client.");
      } else if (clientId && action === "approve") {
        if (!grants.approve({ clientId, preset: "full", onlyIfPending: true })) throw new Error("No pending client.");
      } else throw new Error("Usage: protonmail-mcp agent list | approve CLIENT_ID | revoke CLIENT_ID");
    } finally { grants.close(); }
    return;
  }
  if (command !== "daemon" && command !== "doctor") throw new Error("Usage: protonmail-mcp [daemon | doctor | agent]");
  const account = loadBridge();
  const { username, password, bridgeCertPath } = account;
  const credentials = { username, password, bridgeCertPath, secure: account.tlsMode === "ssl" };
  const config = {
    imap: { ...credentials, host: account.imapHost, port: account.imapPort },
    smtp: { ...credentials, host: account.smtpHost, port: account.smtpPort },
  };
  const imap = new SimpleIMAPService();
  const connect = () => imap.connect(account.imapHost, account.imapPort, username, password, bridgeCertPath, credentials.secure);
  if (command === "doctor") {
    const smtp = new SMTPService(config);
    try {
      await connect();
      await smtp.verifyConnection();
      console.log("Bridge IMAP and SMTP authenticated.");
    } finally {
      await Promise.all([imap.disconnect(), smtp.close()]);
      grants.close();
    }
    return;
  }

  const settings = loadSettings();
  const identity = accountIdentityFingerprint(account);
  await connect();
  const labels = new OutgoingLabelQueue(dataFile("outgoing-labels-" + identity + ".json"), imap,
    () => settings.folder.slice("Labels/".length), async () => { if (!imap.isActive()) await connect(); });
  const smtp = new SMTPService(config, labels);
  const { createSession, events } = createMailServer({ id: account.id, identity, config, imap, smtp, labels }, grants, settings);
  const http = await startHttpTransport({
    server: createSession(), createServer: createSession,
    host: settings.host, port: settings.port, path: "/mcp",
    oauthEnabled: true, oauthIssuer: settings.issuer, oauthTokensPath: dataFile("oauth-tokens.json"),
    agentGrants: grants, autoApproveAgents: settings.autoApprove,
  });
  events.start();
  void imap.startIdle().catch(error => logger.warn("IMAP IDLE failed", "Bridge", error));
  const sweep = setInterval(() => {
    try {
      grants.flushCounters();
      grants.expireStalePending(5 * 60_000);
    } catch (error) { logger.warn("Grant maintenance failed", "OAuth", error); }
  }, 60_000).unref();

  async function stop() {
    setTimeout(() => process.exit(1), 10_000).unref();
    clearInterval(sweep);
    events.stop();
    await http.close();
    imap.stopIdle();
    await Promise.allSettled([imap.disconnect(), smtp.close()]);
    grants.flushCounters();
    grants.close();
    process.exit(0);
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "protonmail-mcp startup failed");
  process.exit(1);
});
