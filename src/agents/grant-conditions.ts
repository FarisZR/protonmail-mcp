import { ALL_TOOLS, type ToolName } from "../config/schema.js";
import type { GrantConditions } from "./types.js";

/** Bound a durable rolling-hour ledger even when an operator configures many grants. */
export const MAX_AGENT_TOOL_CALLS_PER_HOUR = 10_000;

/** A valid cap is a whole number of calls; zero deliberately disables a tool. */
export function isValidAgentToolHourlyCap(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= MAX_AGENT_TOOL_CALLS_PER_HOUR;
}

export function sanitizeGrantConditions(input: unknown): GrantConditions | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;

  const raw = input as Record<string, unknown>;
  const out: GrantConditions = {};
  if (typeof raw.expiresAt === "string") out.expiresAt = raw.expiresAt;
  if (typeof raw.accountId === "string") out.accountId = raw.accountId;
  if (Array.isArray(raw.folderAllowlist)) {
    out.folderAllowlist = raw.folderAllowlist.filter((value): value is string => typeof value === "string");
  }
  if (Array.isArray(raw.ipPins)) {
    out.ipPins = raw.ipPins.filter((value): value is string => typeof value === "string");
  }
  if (out.accountId && typeof raw.accountIdentity === "string" && /^[a-f0-9]{64}$/i.test(raw.accountIdentity)) {
    out.accountIdentity = raw.accountIdentity;
  }

  const rawCaps = raw.maxCallsPerHourByTool;
  if (rawCaps && typeof rawCaps === "object" && !Array.isArray(rawCaps)) {
    const knownTools = new Set<string>(ALL_TOOLS as readonly string[]);
    const caps: Partial<Record<ToolName, number>> = {};
    for (const [canonicalTool, value] of Object.entries(rawCaps as Record<string, unknown>)) {
      if (!knownTools.has(canonicalTool) || !isValidAgentToolHourlyCap(value)) continue;

      caps[canonicalTool as ToolName] = value;
    }
    if (Object.keys(caps).length > 0) out.maxCallsPerHourByTool = caps;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}
