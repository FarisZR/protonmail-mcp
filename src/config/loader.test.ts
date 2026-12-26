import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(join(tmpdir(), "protonmail-mcp-"));
vi.stubEnv("PROTONMAIL_MCP_DATA_DIR", join(home, "data"));
const { configPath, loadBridge, loadSettings, saveBridge } = await import("./loader.js");
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const account = {
  id: "primary", providerType: "proton-bridge", imapHost: "protonmail-bridge", imapPort: 143,
  smtpHost: "protonmail-bridge", smtpPort: 25, tlsMode: "starttls", bridgeCertPath: "/data/bridge-cert.pem",
  username: "owner@example.org", password: "bridge-password",
} as const;

describe("Bridge profile", () => {
  it("writes one owner-only profile without a connection mirror", () => {
    expect(configPath).toBe(join(home, "data", "bridge.json"));
    saveBridge(account);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(account);
    expect(loadBridge()).toEqual(account);
    saveBridge({ ...account, password: "rotated" });
    expect(loadBridge().password).toBe("rotated");
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  it("rejects account registries, connection mirrors and profiles without a pin", () => {
    saveBridge(account);
    for (const profile of [{ accounts: [account] }, { connection: account }, { ...account, bridgeCertPath: "" }]) {
      writeFileSync(configPath, JSON.stringify(profile));
      expect(() => loadBridge()).toThrow();
    }
  });

  it("takes policy only from explicit environment settings", () => {
    expect(loadSettings({ PROTONMAIL_MCP_AI_ACCESS_LABEL: "Team" }))
      .toMatchObject({ folder: "Labels/Team", preset: "read_only", autoApprove: false });
    expect(loadSettings({ PROTONMAIL_MCP_PUBLIC_URL: "https://mcp.example.org/", PROTONMAIL_MCP_AUTO_APPROVE_AGENTS: "true",
      PROTONMAIL_MCP_PERMISSION_PRESET: "supervised", PROTONMAIL_MCP_AI_ACCESS_LABEL: "AI" }))
      .toMatchObject({ folder: "Labels/AI", autoApprove: true, issuer: "https://mcp.example.org", preset: "supervised" });
    for (const value of [undefined, "", "  ", "AI/Other", "../Sent"]) {
      expect(() => loadSettings({ PROTONMAIL_MCP_AI_ACCESS_LABEL: value })).toThrow();
    }
    expect(() => loadSettings({ PROTONMAIL_MCP_AI_ACCESS_LABEL: "AI", PROTONMAIL_MCP_PUBLIC_URL: "http://mail.example.org" })).toThrow();
  });
});
