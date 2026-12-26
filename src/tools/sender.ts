/**
 * The optional `from` argument of the outbound-mail tools.
 *
 * When Proton Bridge's address list is available (see
 * services/bridge-addresses.ts), agents are shown the account's real sender
 * addresses in the tool schema and an unlisted `from` is refused before any
 * SMTP work starts. Without that list, a syntactically valid `from` is passed
 * through and Bridge itself decides.
 */

import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { isValidEmail } from "../utils/helpers.js";
import { isKnownSender, senderAddressKey } from "../services/bridge-addresses.js";
import type { ToolCallContext, ToolDef } from "./types.js";

/** Tools whose inputSchema carries a `from` sender argument. */
export const SENDER_TOOLS: ReadonlySet<string> = new Set([
  "send_email", "reply_to_email", "forward_email",
]);

/**
 * Whether some sending tool is usable: enabled globally AND allowed by the
 * caller's grant. Both must hold for the same tool; `grantAllows` is
 * undefined for a trusted caller without a grant gate.
 */
export function someSenderToolUsable(
  enabled: (tool: string) => boolean,
  grantAllows?: (tool: string) => boolean,
): boolean {
  return [...SENDER_TOOLS].some(tool => enabled(tool) && (grantAllows?.(tool) ?? true));
}

/** Static `from` schema, used when Bridge's address list is unavailable. */
export const FROM_SCHEMA_FIELD = {
  type: "string",
  description:
    "Sender address (optional). Must be an address of this Proton account; omit to send from the account's login address. Do not invent addresses.",
} as const;

/** Syntax check shared by every sender tool. */
export function senderAddress(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isValidEmail(value)) {
    throw new McpError(ErrorCode.InvalidParams, "'from' must be a valid email address.");
  }
  return value;
}

/**
 * Validate `args.from` for this call's account. Returns the sender to use
 * (undefined = the account's login address). Throws InvalidParams, naming
 * the allowed addresses, when Bridge reports that the account cannot send
 * from it. A miss is re-checked against a fresh list first, so an address
 * added in Proton moments ago is not refused from a stale cache.
 */
export async function resolveSenderAddress(ctx: ToolCallContext): Promise<string | undefined> {
  const from = senderAddress(ctx.args.from);
  if (from === undefined || !ctx.senderAddresses) return from;
  const login = ctx.config?.smtp?.username;
  if (login && senderAddressKey(from) === senderAddressKey(login)) return from;

  let lookup = await ctx.senderAddresses();
  if (!lookup.available || isKnownSender(from, lookup.addresses)) return from;
  lookup = await ctx.senderAddresses({ fresh: true });
  if (!lookup.available || isKnownSender(from, lookup.addresses)) return from;

  throw new McpError(
    ErrorCode.InvalidParams,
    `'from' ${from} is not a sender address of this Proton account. Use one of: ${lookup.addresses.join(", ")}`
      + (login ? `, or omit 'from' to send as ${login}.` : "."),
  );
}

/** Every address of this call's account, for excluding "self" from reply-all. */
export async function ownAddresses(ctx: ToolCallContext): Promise<string[]> {
  if (!ctx.senderAddresses) return [];
  const lookup = await ctx.senderAddresses();
  return lookup.available ? lookup.addresses : [];
}

/** Advertise known addresses without blocking +tags or addresses added later. */
export function withSenderAddressHints(
  defs: ToolDef[],
  addresses: readonly string[],
  login: string,
): ToolDef[] {
  const allowed = [...addresses];
  if (login && !isKnownSender(login, allowed)) allowed.unshift(login);
  if (allowed.length === 0) return defs;
  const field = {
    type: "string",
    examples: allowed,
    description:
      `Sender address (optional). This Proton account can send from: ${allowed.join(", ")}. `
      + `Omit to send from ${login || allowed[0]}. Any other address is rejected.`,
  };
  return defs.map(def => {
    if (!SENDER_TOOLS.has(def.name)) return def;
    const schema = def.inputSchema as { properties?: Record<string, unknown> } | undefined;
    if (!schema?.properties?.from) return def;
    return { ...def, inputSchema: { ...schema, properties: { ...schema.properties, from: field } } };
  });
}
