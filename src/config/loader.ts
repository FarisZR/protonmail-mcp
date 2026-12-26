import { option } from "./env.js";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AccountSpec } from "../accounts/types.js";
import { accessLabelFolder } from "../security/label-access.js";
import { writeOwnerOnlyJsonAtomically } from "../utils/atomic-json.js";
import { ALL_TOOLS, READ_TOOLS, SEND_TOOLS, PERMISSION_PRESETS, type PermissionPreset, type ServerPermissions } from "./schema.js";

export function buildPermissions(preset: PermissionPreset): ServerPermissions {
  const tools = {} as ServerPermissions["tools"];
  for (const tool of ALL_TOOLS) {
    const read = READ_TOOLS.some(t => t === tool);
    const send = SEND_TOOLS.some(t => t === tool);
    const enabled = preset === "read_only" ? read : preset === "send_only" ? read || send || tool === "save_draft" : true;
    let rateLimit: number | null = null;
    if (preset === "supervised") {
      if (send) rateLimit = 200;
      if (tool.startsWith("bulk_") || tool === "create_folder" || tool === "rename_folder") rateLimit = 100;
    } else if (preset === "send_only" && send) rateLimit = 50;
    tools[tool] = { enabled, rateLimit };
  }
  return { preset, tools };
}

export const dataFile = (suffix: string) => join(homedir(), ".mailpouch" + suffix);
export const configPath = dataFile(".json");

interface Profile {
  connection: Partial<AccountSpec>;
  accounts?: AccountSpec[];
  activeAccountId?: string;
  aiAccessLabel?: string;
  permissions?: ServerPermissions;
}

function readProfile(): Profile {
  if (!existsSync(configPath)) throw new Error("Run setup-bridge --username YOUR_BRIDGE_USERNAME first.");
  const profile: Profile = JSON.parse(readFileSync(configPath, "utf8"));
  if (profile.accounts && profile.accounts.length !== 1) throw new Error("Expected exactly one Bridge account.");
  return profile;
}

function validPort(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port.");
  return port;
}

export function loadBridge(): AccountSpec {
  // The original container stored the password on accounts[0], not its connection mirror.
  const profile = readProfile();
  const account = profile.accounts?.[0] ?? profile.connection;
  if (!account || (account.providerType && account.providerType !== "proton-bridge") ||
      (account.tlsMode !== undefined && !["ssl", "starttls"].includes(account.tlsMode))) {
    throw new Error("Expected one Proton Mail Bridge profile.");
  }
  const required = (value: unknown): string => {
    if (typeof value !== "string" || !value.trim()) throw new Error("Missing pinned Bridge connection. Run setup-bridge again.");
    return value;
  };
  return {
    id: required(account.id ?? "primary"), providerType: "proton-bridge",
    username: required(account.username), password: required(account.password),
    imapHost: required(account.imapHost), imapPort: validPort(account.imapPort ?? 0),
    smtpHost: required(account.smtpHost), smtpPort: validPort(account.smtpPort ?? 0),
    bridgeCertPath: required(account.bridgeCertPath), tlsMode: account.tlsMode ?? "starttls",
  };
}

export function saveBridge(account: AccountSpec) {
  const old = existsSync(configPath) ? readProfile() : undefined;
  const id = old?.accounts?.[0]?.id ?? account.id;
  // Komodo's startup probe checks connection.username; keep the password in one place.
  writeOwnerOnlyJsonAtomically(configPath, {
    connection: { username: account.username }, accounts: [{ ...account, id }], activeAccountId: id,
    aiAccessLabel: old?.aiAccessLabel, permissions: old?.permissions,
  });
}

export function loadSettings(env = process.env) {
  const profile = readProfile();
  const folder = accessLabelFolder(option("AI_ACCESS_LABEL", env) ?? profile.aiAccessLabel);
  if (!folder || option("AI_ACCESS_LABEL_OFF", env) === "true") {
    throw new Error("PROTONMAIL_MCP_AI_ACCESS_LABEL is required. Unfiltered access is not supported.");
  }
  const preset = (option("PERMISSION_PRESET", env) || profile.permissions?.preset || "read_only") as PermissionPreset;
  if (!PERMISSION_PRESETS.includes(preset) || preset === "custom") throw new Error("Invalid PROTONMAIL_MCP_PERMISSION_PRESET.");
  const auto = option("AUTO_APPROVE_AGENTS", env) || "false";
  if (!["true", "false"].includes(auto)) throw new Error("PROTONMAIL_MCP_AUTO_APPROVE_AGENTS must be true or false.");
  const issuer = option("PUBLIC_URL", env)?.replace(/\/+$/, "") || undefined;
  if (issuer) {
    const url = new URL(issuer);
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.origin !== issuer || !(url.protocol === "https:" || (local && url.protocol === "http:"))) {
      throw new Error("PROTONMAIL_MCP_PUBLIC_URL must be an HTTPS origin or HTTP on loopback.");
    }
  }
  return {
    folder, preset, autoApprove: auto === "true",
    port: validPort(Number(option("PORT", env) ?? 8788)),
    host: option("HOST", env) || "127.0.0.1",
    issuer,
  };
}
