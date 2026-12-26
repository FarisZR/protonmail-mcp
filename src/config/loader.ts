import { existsSync, readFileSync } from "node:fs";
import { dataFile, ensureDataDir } from "./paths.js";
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

export const configPath = dataFile("bridge.json");

function validPort(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port.");
  return port;
}

function bridgeProfile(account: AccountSpec): AccountSpec {
  if (!account || account.providerType !== "proton-bridge" ||
      (account.tlsMode !== "ssl" && account.tlsMode !== "starttls")) {
    throw new Error("Expected a single Proton Mail Bridge profile. Run setup-bridge.");
  }
  const required = (value: unknown): string => {
    if (typeof value !== "string" || !value.trim()) throw new Error("Missing pinned Bridge connection. Run setup-bridge again.");
    return value;
  };
  return {
    id: required(account.id), providerType: "proton-bridge",
    username: required(account.username), password: required(account.password),
    imapHost: required(account.imapHost), imapPort: validPort(account.imapPort),
    smtpHost: required(account.smtpHost), smtpPort: validPort(account.smtpPort),
    bridgeCertPath: required(account.bridgeCertPath), tlsMode: account.tlsMode,
  };
}

export function loadBridge(): AccountSpec {
  if (!existsSync(configPath)) throw new Error("Run setup-bridge --username YOUR_BRIDGE_USERNAME first.");
  return bridgeProfile(JSON.parse(readFileSync(configPath, "utf8")));
}

export function saveBridge(account: AccountSpec) {
  ensureDataDir();
  writeOwnerOnlyJsonAtomically(configPath, bridgeProfile(account));
}

export function loadSettings(env = process.env) {
  const folder = accessLabelFolder(env.PROTONMAIL_MCP_AI_ACCESS_LABEL);
  if (!folder) {
    throw new Error("PROTONMAIL_MCP_AI_ACCESS_LABEL is required. Unfiltered access is not supported.");
  }
  const preset = (env.PROTONMAIL_MCP_PERMISSION_PRESET ?? "read_only") as PermissionPreset;
  if (!PERMISSION_PRESETS.includes(preset) || preset === "custom") throw new Error("Invalid PROTONMAIL_MCP_PERMISSION_PRESET.");
  const auto = env.PROTONMAIL_MCP_AUTO_APPROVE_AGENTS || "false";
  if (!["true", "false"].includes(auto)) throw new Error("PROTONMAIL_MCP_AUTO_APPROVE_AGENTS must be true or false.");
  const issuer = env.PROTONMAIL_MCP_PUBLIC_URL?.replace(/\/+$/, "") || undefined;
  if (issuer) {
    const url = new URL(issuer);
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.origin !== issuer || !(url.protocol === "https:" || (local && url.protocol === "http:"))) {
      throw new Error("PROTONMAIL_MCP_PUBLIC_URL must be an HTTPS origin or HTTP on loopback.");
    }
  }
  return {
    folder, preset, autoApprove: auto === "true",
    port: validPort(Number(env.PROTONMAIL_MCP_PORT ?? 8788)),
    host: env.PROTONMAIL_MCP_HOST || "127.0.0.1",
    issuer,
  };
}
