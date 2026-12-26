/**
 * Integration tests for the HTTP transport. Spins up a tiny MCP server on
 * an ephemeral port and checks that:
 *  - the health endpoint is reachable without auth
 *  - authed MCP requests succeed
 *  - missing / wrong bearer → 401
 *  - oversized bodies → 400-ish (stream torn down)
 *
 * Uses the actual StreamableHTTPServerTransport — no mocking of the SDK.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { startHttpTransport, type HttpTransportHandle, clientIp } from "./http.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMailServer } from "../server.js";
import { SimpleIMAPService } from "../services/simple-imap-service.js";
import { AgentGrantStore } from "../agents/grant-store.js";
import { AddressInfo, createServer } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { createHash, randomBytes } from "crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import type { IncomingMessage } from "http";
import { writeOwnerOnlyJsonAtomically } from "../utils/atomic-json.js";

const testStorePaths: string[] = [];
function newGrantStore(): AgentGrantStore {
  const p = join(tmpdir(), `mp-grants-test-${randomBytes(6).toString("hex")}.json`);
  testStorePaths.push(p);
  return new AgentGrantStore(p);
}
function newGrantStoreWithPath(): { grants: AgentGrantStore; path: string } {
  const p = join(tmpdir(), `mp-grants-test-${randomBytes(6).toString("hex")}.json`);
  testStorePaths.push(p);
  return { grants: new AgentGrantStore(p), path: p };
}
async function mcpInitialize(url: string, token: string, callerIp?: string): Promise<Response> {
  return fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      ...(callerIp ? { "X-Forwarded-For": callerIp } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    }),
  });
}

async function issuePendingInteractiveToken(url: string, issuingIp?: string): Promise<{ clientId: string; token: string }> {
  const redirectUri = "http://localhost:9999/cb";
  const registered = await fetch(`${url}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: "pending HTTP test" }),
  });
  const { client_id: clientId } = await registered.json() as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = await fetch(`${url}/oauth/authorize?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString()}`, { redirect: "manual" });
  const code = new URL(authorize.headers.get("location") ?? redirectUri).searchParams.get("code") ?? "";
  const tokenResponse = await fetch(`${url}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(issuingIp ? { "X-Forwarded-For": issuingIp } : {}),
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }).toString(),
  });
  const { access_token: token } = await tokenResponse.json() as { access_token: string };
  return { clientId, token };
}

/** Run authorize + token for an already-registered client (as a host reusing its client_id). */
async function exchangeCodeForClient(url: string, clientId: string): Promise<string> {
  const redirectUri = "http://localhost:9999/cb";
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = await fetch(`${url}/oauth/authorize?${new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256",
  }).toString()}`, { redirect: "manual" });
  const code = new URL(authorize.headers.get("location") ?? redirectUri).searchParams.get("code") ?? "";
  const tokenResponse = await fetch(`${url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier }).toString(),
  });
  const { access_token: token } = await tokenResponse.json() as { access_token: string };
  return token;
}

/** Full interactive sign-in, returning the refresh token the host would keep. */
async function signInWithRefresh(url: string): Promise<{ clientId: string; token: string; refreshToken: string; grantTypes: string[] }> {
  const redirectUri = "http://localhost:9999/cb";
  const registered = await fetch(`${url}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: "refresh HTTP test" }),
  });
  const { client_id: clientId, grant_types: grantTypes } = await registered.json() as { client_id: string; grant_types: string[] };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = await fetch(`${url}/oauth/authorize?${new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256",
  }).toString()}`, { redirect: "manual" });
  const code = new URL(authorize.headers.get("location") ?? redirectUri).searchParams.get("code") ?? "";
  const tokenResponse = await fetch(`${url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier }).toString(),
  });
  const body = await tokenResponse.json() as { access_token: string; refresh_token: string };
  return { clientId, token: body.access_token, refreshToken: body.refresh_token, grantTypes };
}

async function refreshTokens(url: string, refreshToken: string, clientId?: string): Promise<{ status: number; body: { access_token?: string; refresh_token?: string; error?: string } }> {
  const res = await fetch(`${url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, ...(clientId ? { client_id: clientId } : {}) }).toString(),
  });
  return { status: res.status, body: await res.json() as { access_token?: string; refresh_token?: string; error?: string } };
}

async function revokeAtEndpoint(url: string, token: string): Promise<void> {
  await fetch(`${url}/oauth/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }).toString(),
  });
}

function fakeReq(remote: string, headers: Record<string, string | undefined> = {}): IncomingMessage {
  return {
    socket: { remoteAddress: remote } as unknown,
    headers,
  } as unknown as IncomingMessage;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address() as AddressInfo;
      const port = addr.port;
      s.close(() => resolve(port));
    });
  });
}

function buildServer(): McpServer {
  const srv = new McpServer({ name: "protonmail-mcp-test", version: "0.0.0" }, {
    capabilities: { tools: { listChanged: false } },
  });
  srv.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  return srv;
}

describe("clientIp — X-Forwarded-For trust model", () => {
  it("returns the socket address when no XFF header is present", () => {
    expect(clientIp(fakeReq("203.0.113.7"))).toBe("203.0.113.7");
  });

  it("trusts XFF when the direct peer is loopback (IPv4)", () => {
    expect(clientIp(fakeReq("127.0.0.1", { "x-forwarded-for": "203.0.113.7, 10.0.0.1" })))
      .toBe("10.0.0.1");
  });

  it("trusts XFF when the direct peer is IPv6 loopback", () => {
    expect(clientIp(fakeReq("::1", { "x-forwarded-for": "203.0.113.9" }))).toBe("203.0.113.9");
  });

  it("trusts XFF when the direct peer is IPv4-mapped IPv6 loopback", () => {
    expect(clientIp(fakeReq("::ffff:127.0.0.1", { "x-forwarded-for": "198.51.100.4" })))
      .toBe("198.51.100.4");
  });

  it("IGNORES XFF when the direct peer is NOT loopback (no header-spoofing wide open)", () => {
    expect(clientIp(fakeReq("203.0.113.7", { "x-forwarded-for": "1.2.3.4" })))
      .toBe("203.0.113.7");
  });

  it("takes the right-most proxy-observed token from a comma-separated XFF list", () => {
    expect(clientIp(fakeReq("127.0.0.1", { "x-forwarded-for": "  198.51.100.5  , 10.0.0.1 " })))
      .toBe("10.0.0.1");
  });

  it("does not let a spoofed left-most value satisfy an IP pin", () => {
    expect(clientIp(fakeReq("127.0.0.1", {
      "x-forwarded-for": "192.0.2.10, 203.0.113.77",
    }))).toBe("203.0.113.77");
  });

  it("uses the right-most token across duplicate XFF header values", () => {
    expect(clientIp(fakeReq("127.0.0.1", {
      "x-forwarded-for": ["192.0.2.10", "203.0.113.77"],
    }))).toBe("203.0.113.77");
  });

  it("falls back to the socket address when XFF is empty", () => {
    expect(clientIp(fakeReq("127.0.0.1", { "x-forwarded-for": " , " }))).toBe("127.0.0.1");
  });
});

afterEach(() => {
  // Clean up any temp service-account stores created during a test.
  while (testStorePaths.length) {
    const p = testStorePaths.pop();
    if (!p) continue;
    for (const suffix of ["", ".quota.sqlite", ".quota.sqlite-wal", ".quota.sqlite-shm", ".quota.sqlite-journal"]) {
      try { rmSync(p + suffix, { recursive: suffix === "", force: true }); } catch { /* ignore */ }
    }
  }
});

describe("HTTP transport", () => {
  let handle: HttpTransportHandle | null = null;

  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
  });

  it("serves only mail through PKCE and rechecks label access on the next attachment chunk", async () => {
    const home = mkdtempSync(join(tmpdir(), "protonmail-mcp-"));
    vi.stubEnv("HOME", home);
    const grants = new AgentGrantStore(join(home, "grants.json"));
    const client = new Client({ name: "integration", version: "1" });
    try {
      const port = await freePort();
      const imap = new SimpleIMAPService();
      let approved = true;
      const attachment = Buffer.alloc(700_000, "a");
      vi.spyOn(imap, "syncFolders").mockResolvedValue([
        { path: "INBOX", name: "INBOX", totalMessages: 2, unreadMessages: 0 },
      ]);
      vi.spyOn(imap, "getLabelUidScopes").mockImplementation(async function* (_, label) {
        expect(label).toBe("Labels/AI");
        yield { folder: "INBOX", uidValidity: 1n, uids: approved ? ["42"] : [], unread: 0 };
      });
      vi.spyOn(imap, "scopeIdentities").mockReturnValue(new Map([["42", "proton-id"]]));
      vi.spyOn(imap, "readLabelIdentities").mockImplementation(async () => new Set(approved ? ["proton-id"] : []));
      const download = vi.spyOn(imap, "downloadAttachment").mockResolvedValue({
        content: attachment, size: attachment.length, filename: "notes.txt", contentType: "text/plain",
      });
      const { createSession } = createMailServer({
        id: "primary", identity: "id", imap, config: { smtp: { username: "test@example.org" } },
      } as Parameters<typeof createMailServer>[0], grants, {
        folder: "Labels/AI", preset: "read_only", port, host: "127.0.0.1", issuer: undefined, autoApprove: true,
      });
      handle = await startHttpTransport({ server: createSession(), createServer: createSession, port,
        oauthEnabled: true, agentGrants: grants, autoApproveAgents: true });
      const { token } = await issuePendingInteractiveToken("http://127.0.0.1:" + port);
      await client.connect(new StreamableHTTPClientTransport(new URL(handle.url), {
        requestInit: { headers: { Authorization: "Bearer " + token } },
      }));
      expect(client.getServerVersion()?.name).toBe("protonmail-mcp");
      expect(client.getServerCapabilities()).not.toHaveProperty("prompts");
      expect(client.getServerCapabilities()).not.toHaveProperty("resources");
      const { tools } = await client.listTools();
      const names = tools.map(t => t.name);
      expect(names).toContain("download_attachment");
      for (const name of ["send_email", "start_bridge", "get_logs", "pass_get", "schedule_email"]) {
        expect(names).not.toContain(name);
      }
      const args = { email_id: "42", folder: "INBOX", attachment_index: 0, format: "text" };
      const call = (offset: number) => client.callTool({ name: "download_attachment", arguments: { ...args, offset } });
      const first = await call(0);
      expect(first.structuredContent).toMatchObject({ size: attachment.length, nextOffset: 24_000, encoding: "utf8" });
      const next = await call(24_000);
      expect(next.structuredContent).toMatchObject({ nextOffset: 48_000 });
      approved = false;
      expect((await call(48_000)).isError).toBe(true);
      expect(download).toHaveBeenCalledTimes(2);
      expect((await client.callTool({ name: "send_email", arguments: {} })).isError).toBe(true);
    } finally {
      await client.close();
      grants.close();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("serves an unauthenticated /health probe", async () => {
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(),
      port,
      host: "127.0.0.1",
      oauthEnabled: true,
    });
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string };
    expect(body.status).toBe("ok");
  });

  it("serves requests when bound to an IPv6 host", async () => {
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(),
      port,
      host: "::1",
      oauthEnabled: true,
    });
    expect(handle.url).toBe(`http://[::1]:${port}/mcp`);
    expect(handle.issuer).toBe(`http://[::1]:${port}`);
    const res = await fetch(`http://[::1]:${port}/health`);
    expect(res.status).toBe(200);
  });

  it("rejects MCP requests with no Authorization header (401 + WWW-Authenticate)", async () => {
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(),
      port,
      host: "127.0.0.1",
      oauthEnabled: true,
    });
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/Bearer/i);
  });

  it("rejects MCP requests with a bearer that is not an issued OAuth token", async () => {
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(),
      port,
      host: "127.0.0.1",
      oauthEnabled: true,
    });
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer not-a-real-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  it("returns 404 for unknown paths", async () => {
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(),
      port,
      host: "127.0.0.1",
      oauthEnabled: true,
    });
    const res = await fetch(`http://127.0.0.1:${port}/elsewhere`);
    expect(res.status).toBe(404);
  });

  it("throws when started without OAuth (static bearer was removed)", async () => {
    const port = await freePort();
    await expect(
      startHttpTransport({ server: buildServer(), port, oauthEnabled: false }),
    ).rejects.toThrow(/OAuth|remoteOauthEnabled/);
  });

  it("XPORT-015 — never advertises 0.0.0.0 as the OAuth issuer host", async () => {
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(),
      port,
      host: "0.0.0.0",
      oauthEnabled: true,
    });
    expect(handle.issuer).toBeDefined();
    expect(handle.issuer).not.toContain("0.0.0.0");
    expect(handle.issuer).toContain("127.0.0.1");
  });

  it("dispatches an authed tools/list round-trip via a PKCE token", async () => {
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(),
      port,
      host: "127.0.0.1",
      oauthEnabled: true,
    });
    const url = `http://127.0.0.1:${port}`;
    const { token } = await issuePendingInteractiveToken(url);
    expect(token).toBeTruthy();
    // StreamableHTTP requires the client to first POST an `initialize` message,
    // carrying the issued bearer.
    const initRes = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        },
      }),
    });
    expect(initRes.status).toBeLessThan(400);
  });

  it("accepts a PKCE token when OAuth and MCP use different proxy IPs", async () => {
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true,
    });
    const url = `http://127.0.0.1:${port}`;
    const { token } = await issuePendingInteractiveToken(url, "192.0.2.10");
    expect(token).toBeTruthy();
    const response = await mcpInitialize(url, token, "192.0.2.20");
    expect(response.status).toBe(200);
    await response.text();
  });

  it("freshly rejects and revokes existing bearer tokens after an external grant revocation", async () => {
    const port = await freePort();
    const { grants, path } = newGrantStoreWithPath();
    handle = await startHttpTransport({
      server: buildServer(),
      port,
      host: "127.0.0.1",
      oauthEnabled: true,
      agentGrants: grants,
    });
    const url = `http://127.0.0.1:${port}`;
    const first = await issuePendingInteractiveToken(url);
    grants.approve({ clientId: first.clientId, preset: "full" });
    const second = { token: await exchangeCodeForClient(url, first.clientId) };

    // Simulate another process writing the authoritative grant file. This
    // intentionally emits no in-process notification, proving the bearer
    // gate's fresh snapshot instead of its existing notification fast path.
    const external = JSON.parse(readFileSync(path, "utf-8")) as { grants: Array<Record<string, unknown>> };
    const grant = external.grants.find(candidate => candidate.clientId === first.clientId)!;
    grant.status = "revoked";
    grant.revokedAt = new Date().toISOString();
    writeOwnerOnlyJsonAtomically(path, external);
    expect(grants.get(first.clientId)?.status).toBe("active");

    expect((await mcpInitialize(url, first.token)).status).toBe(401);
    // The first definitive revoked snapshot purges every cached bearer for
    // this client, not merely the token used in that request.
    expect((await mcpInitialize(url, second.token)).status).toBe(401);
  });

  it("fails closed on corrupt or unreadable fresh grants without irreversibly purging the bearer", async () => {
    const port = await freePort();
    const { grants, path } = newGrantStoreWithPath();
    handle = await startHttpTransport({
      server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true, agentGrants: grants,
    });
    const url = `http://127.0.0.1:${port}`;
    const issued = await issuePendingInteractiveToken(url);
    const goodGrantFile = JSON.parse(readFileSync(path, "utf-8"));

    writeFileSync(path, "{ malformed", "utf-8");
    expect((await mcpInitialize(url, issued.token)).status).toBe(401);

    // EISDIR represents the same security boundary as an unreadable file. It
    // must remain unavailable (not "missing"), or the transport would purge
    // a bearer based on a transient filesystem failure. A directory produces
    // a deterministic non-ENOENT read error without depending on chmod.
    rmSync(path, { force: true });
    mkdirSync(path, { mode: 0o700 });
    expect((await mcpInitialize(url, issued.token)).status).toBe(401);
    rmSync(path, { recursive: true, force: true });
    writeOwnerOnlyJsonAtomically(path, goodGrantFile);
    // Reuse the SAME token after both transient failures. A purge caused by
    // either malformed JSON or EISDIR would leave this request at 401.
    expect((await mcpInitialize(url, issued.token)).status).toBeLessThan(400);
  });

  it("auto-approve activates an interactive client on registration", async () => {
    const port = await freePort();
    const grants = newGrantStore();
    handle = await startHttpTransport({
      server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true, agentGrants: grants, autoApproveAgents: true,
    });
    const url = `http://127.0.0.1:${port}`;
    const issued = await issuePendingInteractiveToken(url);
    expect(grants.get(issued.clientId)).toMatchObject({ status: "active", preset: "full" });
    expect((await mcpInitialize(url, issued.token)).status).toBeLessThan(400);
  });

  it("recreates a missing grant when a persisted client signs in again", async () => {
    const oauthTokensPath = join(tmpdir(), `mp-oauth-regrant-${randomBytes(6).toString("hex")}.json`);
    testStorePaths.push(oauthTokensPath);
    const { grants, path } = newGrantStoreWithPath();
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true, agentGrants: grants, oauthTokensPath,
    });
    const url = `http://127.0.0.1:${port}`;
    const first = await issuePendingInteractiveToken(url);
    // The 5-minute sweep deletes the pending grant and revokes its token.
    grants.expireStalePending(-1);
    expect(grants.get(first.clientId)).toBeUndefined();
    expect((await mcpInitialize(url, first.token)).status).toBe(401);
    await handle.close();

    // Restart with auto-approve; the host reuses its persisted client_id.
    const grants2 = new AgentGrantStore(path);
    const port2 = await freePort();
    handle = await startHttpTransport({
      server: buildServer(), port: port2, host: "127.0.0.1", oauthEnabled: true, agentGrants: grants2, oauthTokensPath, autoApproveAgents: true,
    });
    const url2 = `http://127.0.0.1:${port2}`;
    const token = await exchangeCodeForClient(url2, first.clientId);
    expect(grants2.get(first.clientId)?.status).toBe("active");
    expect((await mcpInitialize(url2, token)).status).toBeLessThan(400);
  });

  it("re-creates a pending request (not access) for a returning client without auto-approve", async () => {
    const port = await freePort();
    const grants = newGrantStore();
    handle = await startHttpTransport({ server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true, agentGrants: grants });
    const url = `http://127.0.0.1:${port}`;
    const first = await issuePendingInteractiveToken(url);
    grants.expireStalePending(-1);
    await exchangeCodeForClient(url, first.clientId);
    expect(grants.get(first.clientId)?.status).toBe("pending");
  });

  it("auto-approve keeps a revoked client blocked", async () => {
    const port = await freePort();
    const grants = newGrantStore();
    handle = await startHttpTransport({
      server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true, agentGrants: grants, autoApproveAgents: true,
    });
    const url = `http://127.0.0.1:${port}`;
    const first = await issuePendingInteractiveToken(url);
    grants.revoke(first.clientId);
    const token = await exchangeCodeForClient(url, first.clientId);
    expect(grants.get(first.clientId)?.status).toBe("revoked");
    expect((await mcpInitialize(url, token)).status).toBe(401);
  });

  describe("refresh tokens (silent renewal, no reconnect)", () => {
    it("renews a lapsed session without user interaction", async () => {
      const port = await freePort();
      const grants = newGrantStore();
      handle = await startHttpTransport({
        server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true, agentGrants: grants, autoApproveAgents: true,
      });
      const url = `http://127.0.0.1:${port}`;
      const signIn = await signInWithRefresh(url);
      expect(signIn.grantTypes).toEqual(["authorization_code", "refresh_token"]);
      expect(signIn.refreshToken).toBeTruthy();

      // The access token is gone (expired or revoked), as after 24 h.
      await revokeAtEndpoint(url, signIn.token);
      expect((await mcpInitialize(url, signIn.token)).status).toBe(401);

      const renewed = await refreshTokens(url, signIn.refreshToken, signIn.clientId);
      expect(renewed.status).toBe(200);
      expect(renewed.body.refresh_token).toBeTruthy();
      expect(renewed.body.refresh_token).not.toBe(signIn.refreshToken);
      expect((await mcpInitialize(url, renewed.body.access_token!)).status).toBeLessThan(400);

      // And again from the successor.
      const again = await refreshTokens(url, renewed.body.refresh_token!, signIn.clientId);
      expect(again.status).toBe(200);
    });

    it("refreshes after a daemon restart", async () => {
      const oauthTokensPath = join(tmpdir(), `mp-oauth-refresh-${randomBytes(6).toString("hex")}.json`);
      testStorePaths.push(oauthTokensPath);
      const grants = newGrantStore();
      const firstPort = await freePort();
      // Like production, the public issuer stays fixed across restarts.
      const oauthIssuer = "https://mail.example";
      handle = await startHttpTransport({ server: buildServer(), port: firstPort, host: "127.0.0.1", oauthEnabled: true, oauthIssuer, oauthTokensPath, agentGrants: grants, autoApproveAgents: true });
      const signIn = await signInWithRefresh(`http://127.0.0.1:${firstPort}`);
      await handle.close();
      handle = null;
      const secondPort = await freePort();
      handle = await startHttpTransport({ server: buildServer(), port: secondPort, host: "127.0.0.1", oauthEnabled: true, oauthIssuer, oauthTokensPath, agentGrants: grants, autoApproveAgents: true });
      const renewed = await refreshTokens(`http://127.0.0.1:${secondPort}`, signIn.refreshToken, signIn.clientId);
      expect(renewed.status).toBe(200);
      expect((await mcpInitialize(`http://127.0.0.1:${secondPort}`, renewed.body.access_token!)).status).toBeLessThan(400);
    });

    it("refuses to refresh a revoked client and drops its refresh token", async () => {
      const port = await freePort();
      const { grants, path } = newGrantStoreWithPath();
      handle = await startHttpTransport({
        server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true, agentGrants: grants, autoApproveAgents: true,
      });
      const url = `http://127.0.0.1:${port}`;
      const signIn = await signInWithRefresh(url);
      // Revoke from "another process": only the file changes.
      new AgentGrantStore(path).revoke(signIn.clientId);
      const refused = await refreshTokens(url, signIn.refreshToken, signIn.clientId);
      expect(refused.status).toBe(400);
      expect(refused.body.error).toBe("invalid_grant");
    });

    it("rejects a refresh token presented with another client_id, or an unknown one", async () => {
      const port = await freePort();
      handle = await startHttpTransport({
        server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true, agentGrants: newGrantStore(), autoApproveAgents: true,
      });
      const url = `http://127.0.0.1:${port}`;
      const signIn = await signInWithRefresh(url);
      expect((await refreshTokens(url, signIn.refreshToken, "pmc_00000000000000000000000000000000")).body.error).toBe("invalid_grant");
      expect((await refreshTokens(url, "not-a-token", signIn.clientId)).body.error).toBe("invalid_grant");
      // The legitimate client is unaffected by those attempts.
      expect((await refreshTokens(url, signIn.refreshToken, signIn.clientId)).status).toBe(200);
    });

    it("asks the host to retry (503) while grant storage is unreadable, keeping the refresh token", async () => {
      const port = await freePort();
      const { grants, path } = newGrantStoreWithPath();
      handle = await startHttpTransport({
        server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true, agentGrants: grants, autoApproveAgents: true,
      });
      const url = `http://127.0.0.1:${port}`;
      const signIn = await signInWithRefresh(url);
      const good = JSON.parse(readFileSync(path, "utf-8"));
      writeFileSync(path, "{ malformed", "utf-8");
      const retry = await refreshTokens(url, signIn.refreshToken, signIn.clientId);
      expect(retry.status).toBe(503);
      expect(retry.body.error).toBe("temporarily_unavailable");
      writeOwnerOnlyJsonAtomically(path, good);
      expect((await refreshTokens(url, signIn.refreshToken, signIn.clientId)).status).toBe(200);
    });
  });

  it("preserves pending bearer behavior for the dispatcher to report approval status", async () => {
    const port = await freePort();
    const grants = newGrantStore();
    handle = await startHttpTransport({
      server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true, agentGrants: grants,
    });
    const url = `http://127.0.0.1:${port}`;
    const pending = await issuePendingInteractiveToken(url);
    expect(grants.getAuthorizationSnapshot(pending.clientId)).toMatchObject({
      kind: "present",
      grant: { status: "pending" },
    });
    // HTTP authenticates the bearer; the full MCP dispatcher owns the
    // user-facing pending-grant denial/audit when the real server is wired.
    expect((await mcpInitialize(url, pending.token)).status).toBeLessThan(400);
  });

  describe("OAuth 2.1 mode (automatic consent)", () => {
    async function startOauth(): Promise<{ url: string; port: number }> {
      const port = await freePort();
      handle = await startHttpTransport({
        server: buildServer(),
        port,
        host: "127.0.0.1",
        bearerToken: "",
        oauthEnabled: true,
      });
      return { url: `http://127.0.0.1:${port}`, port };
    }

    async function dcr(url: string, redirectUris: string[] = ["http://localhost:9999/cb"], clientName?: string): Promise<{ client_id: string }> {
      const reg = await fetch(`${url}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: redirectUris, ...(clientName ? { client_name: clientName } : {}) }),
      });
      return await reg.json() as { client_id: string };
    }

    async function pkce(): Promise<{ verifier: string; challenge: string }> {
      const { createHash, randomBytes: rb } = await import("crypto");
      const verifier = rb(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      return { verifier, challenge };
    }

    // Automatic consent: GET /oauth/authorize issues a code and 302-redirects,
    // with NO human password step (the human gate is per-agent Approve/Deny).
    async function getCode(url: string, clientId: string, challenge: string, redirectUri = "http://localhost:9999/cb", extra: Record<string, string> = {}): Promise<{ status: number; location: string; code: string }> {
      const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", ...extra });
      const res = await fetch(`${url}/oauth/authorize?${q.toString()}`, { redirect: "manual" });
      const location = res.headers.get("location") ?? "";
      let code = "";
      try { if (location) code = new URL(location).searchParams.get("code") ?? ""; } catch { /* non-redirect error response */ }
      return { status: res.status, location, code };
    }

    it("starts in automatic-consent mode when OAuth is enabled without an admin password", async () => {
      const { url } = await startOauth();
      const res = await fetch(`${url}/.well-known/oauth-authorization-server`);
      expect(res.status).toBe(200);
    });

    // The shared static bearer was removed — an arbitrary pre-shared token is
    // never accepted; only OAuth-issued tokens authenticate.
    it("rejects an arbitrary (non-OAuth) bearer token", async () => {
      const port = await freePort();
      handle = await startHttpTransport({
        server: buildServer(),
        port,
        host: "127.0.0.1",
        oauthEnabled: true,
      });
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer static-secret" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status).toBe(401);
    });

    it("serves RFC 8414 oauth-authorization-server metadata", async () => {
      const { url } = await startOauth();
      const res = await fetch(`${url}/.well-known/oauth-authorization-server`);
      expect(res.status).toBe(200);
      const body = await res.json() as { issuer: string; token_endpoint: string; code_challenge_methods_supported: string[]; grant_types_supported: string[]; token_endpoint_auth_methods_supported: string[] };
      expect(body.issuer).toMatch(/^http:\/\/127\.0\.0\.1:/);
      expect(body.token_endpoint).toContain("/oauth/token");
      expect(body.code_challenge_methods_supported).toContain("S256");
      expect(body.grant_types_supported).toContain("authorization_code");
      expect(body.grant_types_supported).not.toContain("client_credentials");
      expect(body.grant_types_supported).toContain("refresh_token");
      expect(body.token_endpoint_auth_methods_supported).toEqual(["none"]);
    });

    describe("session ownership (XPORT-016)", () => {
      // The Mcp-Session-Id is a routing handle, not a credential. A second agent
      // holding its OWN valid token must not be able to attach to a peer's
      // session by presenting the peer's id — on GET that would hand it the
      // peer's server->client SSE stream, and on DELETE it would let it tear the
      // peer's session down.
      async function twoAuthedClients() {
        const port = await freePort();
        handle = await startHttpTransport({ server: buildServer(), port, host: "127.0.0.1", oauthEnabled: true });
        const url = `http://127.0.0.1:${port}`;
        const tokenA = (await issuePendingInteractiveToken(url)).token;
        const tokenB = (await issuePendingInteractiveToken(url)).token;
        const init = await mcpInitialize(url, tokenA);
        expect(init.status).toBe(200);
        const sid = init.headers.get("mcp-session-id") ?? "";
        expect(sid).toBeTruthy();
        return { url, tokenA, tokenB, sid };
      }

      const listTools = (url: string, token: string, sid: string) =>
        fetch(`${url}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
            "mcp-session-id": sid,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        });

      it("refuses a POST that presents another client's session id", async () => {
        const { url, tokenB, sid } = await twoAuthedClients();
        const res = await listTools(url, tokenB, sid);
        // Treated as if the session did not exist, so a prober cannot use the
        // response to confirm the id is live.
        expect(res.status).toBe(400);
        expect(JSON.stringify(await res.json())).toContain("no valid session ID");
      }, 15_000);

      it("refuses a GET (SSE attach) on another client's session id", async () => {
        const { url, tokenB, sid } = await twoAuthedClients();
        const res = await fetch(`${url}/mcp`, {
          method: "GET",
          headers: { Accept: "text/event-stream", Authorization: `Bearer ${tokenB}`, "mcp-session-id": sid },
        });
        expect(res.status).toBe(400);
        await res.body?.cancel();
      }, 15_000);

      it("refuses a DELETE on another client's session id, and the owner keeps working", async () => {
        const { url, tokenA, tokenB, sid } = await twoAuthedClients();
        const stolen = await fetch(`${url}/mcp`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${tokenB}`, "mcp-session-id": sid },
        });
        expect(stolen.status).toBe(400);
        // The owner's session survived the attempted teardown.
        const owner = await listTools(url, tokenA, sid);
        expect(owner.status).toBe(200);
      }, 15_000);

      it("still routes the owning client to its own session", async () => {
        const { url, tokenA, sid } = await twoAuthedClients();
        const res = await listTools(url, tokenA, sid);
        expect(res.status).toBe(200);
      }, 15_000);
    });

    it("accepts a registered client after a transport restart", async () => {
      const oauthTokensPath = join(tmpdir(), `mp-oauth-restart-${randomBytes(6).toString("hex")}.json`);
      testStorePaths.push(oauthTokensPath);
      const firstPort = await freePort();
      handle = await startHttpTransport({ server: buildServer(), port: firstPort, host: "127.0.0.1", oauthEnabled: true, oauthTokensPath });
      const client = await dcr(`http://127.0.0.1:${firstPort}`);
      await handle.close();
      handle = null;
      const secondPort = await freePort();
      handle = await startHttpTransport({ server: buildServer(), port: secondPort, host: "127.0.0.1", oauthEnabled: true, oauthTokensPath });
      const { challenge } = await pkce();
      const authorized = await getCode(`http://127.0.0.1:${secondPort}`, client.client_id, challenge);
      expect(authorized.status).toBe(302);
      expect(authorized.code).toBeTruthy();
    });

    it("serves RFC 9728 oauth-protected-resource metadata", async () => {
      const { url } = await startOauth();
      const res = await fetch(`${url}/.well-known/oauth-protected-resource`);
      expect(res.status).toBe(200);
      const body = await res.json() as { resource: string; authorization_servers: string[] };
      expect(body.resource).toContain("/mcp");
      expect(body.authorization_servers).toHaveLength(1);
    });

    it("rejects DCR without any redirect_uris", async () => {
      const { url } = await startOauth();
      const res = await fetch(`${url}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "Test" }),
      });
      expect(res.status).toBe(400);
    });

    it("auto-consents on GET /oauth/authorize → 302 with a code (no password)", async () => {
      const { url } = await startOauth();
      const client = await dcr(url, ["http://localhost:9999/cb"], "Inky");
      const { challenge } = await pkce();
      const { status, location, code } = await getCode(url, client.client_id, challenge);
      expect(status).toBe(302);
      expect(location).toContain("http://localhost:9999/cb");
      expect(code).toBeTruthy();
    });

    it("completes an end-to-end PKCE flow: register → authorize (auto) → token → /mcp", async () => {
      const { url } = await startOauth();
      const client = await dcr(url, ["http://localhost:9999/cb"], "E2E");
      const { verifier, challenge } = await pkce();
      const { code } = await getCode(url, client.client_id, challenge, "http://localhost:9999/cb", { state: "xyz", scope: "mcp:full" });
      expect(code).toBeTruthy();

      const tokenRes = await fetch(`${url}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: client.client_id,
          redirect_uri: "http://localhost:9999/cb",
          code_verifier: verifier,
        }).toString(),
      });
      expect(tokenRes.status).toBe(200);
      const tok = await tokenRes.json() as { access_token: string; token_type: string };
      expect(tok.token_type).toBe("Bearer");

      const mcp = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${tok.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "e2e-test", version: "0" } },
        }),
      });
      expect(mcp.status).toBeLessThan(400);
    });

    it("rejects a token request with a tampered code_verifier (PKCE fails)", async () => {
      const { url } = await startOauth();
      const client = await dcr(url);
      const { challenge } = await pkce();
      const { code } = await getCode(url, client.client_id, challenge);
      const tokenRes = await fetch(`${url}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: client.client_id,
          redirect_uri: "http://localhost:9999/cb",
          code_verifier: "totally-different",
        }).toString(),
      });
      expect(tokenRes.status).toBe(400);
      expect((await tokenRes.json() as { error: string }).error).toBe("invalid_grant");
    });

    it("XPORT-009 — DCR rejects javascript:/data:/file: redirect_uri schemes", async () => {
      const { url } = await startOauth();
      for (const bad of ["javascript:alert(1)", "data:text/html,<script>1</script>", "file:///etc/passwd", "ftp://x/cb"]) {
        const res = await fetch(`${url}/oauth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ redirect_uris: [bad] }),
        });
        expect(res.status, `scheme ${bad} should be rejected`).toBe(400);
        expect((await res.json() as { error: string }).error).toBe("invalid_redirect_uri");
      }
    });

    it("XPORT-009 — DCR still accepts loopback http + https + custom native schemes", async () => {
      const { url } = await startOauth();
      for (const ok of ["http://localhost:9999/cb", "http://127.0.0.1:5000/cb", "https://app.example.com/cb", "com.example.app:/oauth/callback"]) {
        const res = await fetch(`${url}/oauth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ redirect_uris: [ok] }),
        });
        expect(res.status, `scheme ${ok} should be accepted`).toBe(201);
      }
    });

    it("returns WWW-Authenticate pointing to the resource-metadata doc when OAuth is on", async () => {
      const { url } = await startOauth();
      const res = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status).toBe(401);
      const auth = res.headers.get("www-authenticate") ?? "";
      expect(auth).toContain("resource_metadata");
      expect(auth).toContain("/.well-known/oauth-protected-resource");
    });

    it("rate-limits aggressive OAuth probing from a single IP", async () => {
      const port = await freePort();
      handle = await startHttpTransport({
        server: buildServer(),
        port,
        host: "127.0.0.1",
        bearerToken: "",
        oauthEnabled: true,
        rateLimitPerSecond: 5,
        rateLimitBurst: 3,
      });
      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          fetch(`http://127.0.0.1:${port}/.well-known/oauth-authorization-server`),
        ),
      );
      expect(responses.map(r => r.status)).toContain(429);
    });

    it("token endpoint rejects unsupported grant types", async () => {
      const { url } = await startOauth();
      const res = await fetch(`${url}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "password" }).toString(),
      });
      expect(res.status).toBe(400);
      expect((await res.json() as { error: string }).error).toBe("unsupported_grant_type");
    });

    it("token endpoint rejects missing Content-Type with 415 (RFC 6749 strict)", async () => {
      const { url } = await startOauth();
      const res = await fetch(`${url}/oauth/token`, { method: "POST", body: "grant_type=authorization_code" });
      expect(res.status).toBe(415);
      expect((await res.json() as { error: string }).error).toBe("invalid_request");
    });

    it("token endpoint rejects mismatched redirect_uri / client_id / unknown codes", async () => {
      const { url } = await startOauth();
      const unknown = await fetch(`${url}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: "nope",
          client_id: "pmc_x",
          redirect_uri: "http://x/cb",
          code_verifier: "v",
        }).toString(),
      });
      expect(unknown.status).toBe(400);
      expect((await unknown.json() as { error: string }).error).toBe("invalid_grant");

      const client = await dcr(url, ["http://localhost:9998/cb"]);
      const { verifier, challenge } = await pkce();
      const { code } = await getCode(url, client.client_id, challenge, "http://localhost:9998/cb");
      const wrongClient = await fetch(`${url}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: "pmc_wrong",
          redirect_uri: "http://localhost:9998/cb",
          code_verifier: verifier,
        }).toString(),
      });
      expect(wrongClient.status).toBe(400);
    });

    it("revoke endpoint returns 200 even for unknown tokens (RFC 7009)", async () => {
      const { url } = await startOauth();
      const res = await fetch(`${url}/oauth/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: "does-not-exist" }).toString(),
      });
      expect(res.status).toBe(200);
    });

    it("GET /oauth/authorize rejects unknown client_id with 400", async () => {
      const { url } = await startOauth();
      const { status } = await getCode(url, "pmc_unknown", "x".repeat(43), "http://x/cb");
      expect(status).toBe(400);
    });

    it("GET /oauth/authorize rejects non-S256 PKCE method", async () => {
      const { url } = await startOauth();
      const client = await dcr(url);
      const q = new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: "http://localhost:9999/cb",
        code_challenge: "x".repeat(43),
        code_challenge_method: "plain",
      });
      const res = await fetch(`${url}/oauth/authorize?${q.toString()}`, { redirect: "manual" });
      expect(res.status).toBe(400);
    });

    it("GET /oauth/authorize rejects a malformed code_challenge (auto-consent still validates PKCE)", async () => {
      const { url } = await startOauth();
      const client = await dcr(url);
      const { status } = await getCode(url, client.client_id, ""); // empty challenge
      expect(status).toBe(400);
    });

    it("DCR rejects malformed redirect_uri entries", async () => {
      const { url } = await startOauth();
      const res = await fetch(`${url}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["not-a-url"] }),
      });
      expect(res.status).toBe(400);
    });

    it("token/revoke endpoints surface a 400 for malformed bodies", async () => {
      const { url } = await startOauth();
      const token = await fetch(`${url}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
      expect(token.status).toBe(400);
      const revoke = await fetch(`${url}/oauth/revoke`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
      expect(revoke.status).toBe(400);
    });

    it("rejects an OAuth token bound to a different resource (RFC 8707)", async () => {
      const port = await freePort();
      handle = await startHttpTransport({
        server: buildServer(),
        port,
        host: "127.0.0.1",
        bearerToken: "",
        oauthEnabled: true,
        oauthIssuer: `http://127.0.0.1:${port}`,
      });
      const baseUrl = `http://127.0.0.1:${port}`;
      const client = await dcr(baseUrl, ["http://localhost:9998/cb"]);
      const { verifier, challenge } = await pkce();
      const { code } = await getCode(baseUrl, client.client_id, challenge, "http://localhost:9998/cb", { resource: "https://other.example.com/mcp" });

      const tokRes = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: client.client_id,
          redirect_uri: "http://localhost:9998/cb",
          code_verifier: verifier,
        }).toString(),
      });
      expect(tokRes.status).toBe(200);
      const token = (await tokRes.json() as { access_token: string }).access_token;

      const mcp = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(mcp.status).toBe(401);
      expect(mcp.headers.get("www-authenticate")).toMatch(/resource does not match/i);
    });
  });

  it("rate-limits authed /mcp callers per token", async () => {
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(),
      port,
      host: "127.0.0.1",
      oauthEnabled: true,
      rateLimitPerSecond: 1,
      rateLimitBurst: 4,
    });
    const url = `http://127.0.0.1:${port}`;
    const { token } = await issuePendingInteractiveToken(url);
    // auth bucket is 3x the burst (see http.ts), so burst=4 ⇒ authed cap ≈ 12.
    const responses = await Promise.all(
      Array.from({ length: 15 }, () =>
        fetch(`${url}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      ),
    );
    expect(responses.map(r => r.status)).toContain(429);
  });

  it("returns 500 when the transport handler throws", async () => {
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(),
      port,
      host: "127.0.0.1",
      oauthEnabled: true,
    });
    const url = `http://127.0.0.1:${port}`;
    const { token } = await issuePendingInteractiveToken(url);
    // A deliberately malformed JSON body — readJsonBody throws after auth, the
    // listener catches, writes 500.
    const res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: "{malformed json",
    });
    expect(res.status).toBe(500);
  });

  it("rejects bodies that exceed the size cap", async () => {
    const port = await freePort();
    handle = await startHttpTransport({
      server: buildServer(),
      port,
      host: "127.0.0.1",
      oauthEnabled: true,
    });
    const url = `http://127.0.0.1:${port}`;
    const { token } = await issuePendingInteractiveToken(url);
    // Build a 2 MB JSON payload (default cap is 1 MB).
    const big = "x".repeat(2_100_000);
    const res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "test", payload: big }),
    }).catch((e) => ({ status: 500, error: e } as unknown as Response));
    // Either the server returns 500 (handled error) or the socket aborts
    // mid-stream (fetch rejects with a network error). Both are acceptable
    // outcomes for an oversized body — the key invariant is that the server
    // does NOT succeed with a 2xx.
    if (res && typeof (res as Response).status === "number") {
      expect((res as Response).status).toBeGreaterThanOrEqual(400);
    }
  });
});
