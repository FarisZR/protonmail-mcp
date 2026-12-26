import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(join(tmpdir(), "protonmail-mcp-"));
vi.stubEnv("HOME", home);
const { configPath, loadBridge, loadSettings, saveBridge } = await import("./loader.js");
vi.unstubAllEnvs();
afterAll(() => rmSync(home, { recursive: true, force: true }));

const account = {
  id: "primary", providerType: "proton-bridge", imapHost: "protonmail-bridge", imapPort: 143,
  smtpHost: "protonmail-bridge", smtpPort: 25, tlsMode: "starttls", bridgeCertPath: "/data/bridge-cert.pem",
  username: "owner@example.org", password: "bridge-password",
} as const;

describe("container profile", () => {
  it("reads the old Docker account slot and preserves the startup probe on password rotation", () => {
    expect(configPath).toBe(join(home, ".mailpouch.json"));
    writeFileSync(configPath, JSON.stringify({
      connection: { ...account, password: "" }, accounts: [account], activeAccountId: "primary", aiAccessLabel: "AI",
    }));
    expect(loadBridge()).toEqual(account);
    saveBridge({ ...account, password: "rotated" });
    expect(loadBridge().password).toBe("rotated");
    expect(JSON.parse(readFileSync(configPath, "utf8")).connection.username).toBe(account.username);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(loadSettings({})).toMatchObject({ folder: "Labels/AI", autoApprove: false, preset: "read_only" });
    expect(loadSettings({ PROTONMAIL_MCP_AI_ACCESS_LABEL: "Team", MAILPOUCH_AI_ACCESS_LABEL: "Old",
      PROTONMAIL_MCP_PERMISSION_PRESET: "supervised", PROTONMAIL_MCP_AUTO_APPROVE_AGENTS: "false",
      MAILPOUCH_AUTO_APPROVE_AGENTS: "true" })).toMatchObject({ folder: "Labels/Team", preset: "supervised", autoApprove: false });
    expect(() => loadSettings({ PROTONMAIL_MCP_AI_ACCESS_LABEL: "", MAILPOUCH_AI_ACCESS_LABEL: "AI" })).toThrow();
    expect(loadSettings({ MAILPOUCH_PUBLIC_URL: "https://mcp.example.org/", MAILPOUCH_AUTO_APPROVE_AGENTS: "true",
      MAILPOUCH_PERMISSION_PRESET: "supervised", MAILPOUCH_AI_ACCESS_LABEL: "AI" }))
      .toMatchObject({ folder: "Labels/AI", autoApprove: true, issuer: "https://mcp.example.org", preset: "supervised" });
  });

  it("never starts unfiltered or guesses between accounts", () => {
    writeFileSync(configPath, JSON.stringify({ accounts: [account] }));
    for (const value of [undefined, "", "  ", "AI/Other", "../Sent"]) {
      expect(() => loadSettings({ MAILPOUCH_AI_ACCESS_LABEL: value })).toThrow();
    }
    expect(() => loadSettings({ MAILPOUCH_AI_ACCESS_LABEL: "AI", MAILPOUCH_AI_ACCESS_LABEL_OFF: "true" })).toThrow();
    expect(() => loadSettings({ MAILPOUCH_AI_ACCESS_LABEL: "AI", MAILPOUCH_PUBLIC_URL: "http://mail.example.org" })).toThrow();
    writeFileSync(configPath, JSON.stringify({ accounts: [account, account] }));
    expect(() => loadBridge()).toThrow("exactly one");
  });
});
