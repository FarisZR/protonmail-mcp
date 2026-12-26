import type { SimpleIMAPService } from "../services/simple-imap-service.js";
import type { SMTPService } from "../services/smtp-service.js";
import type { ProtonMailConfig } from "../types/index.js";
import type { ResponseLimits } from "../config/schema.js";
import type { SenderAddressLookup } from "../services/bridge-addresses.js";

export interface ToolDef {
  name: string;
  title?: string;
  description: string;
  annotations?: Record<string, unknown>;
  inputSchema: unknown;
  outputSchema?: unknown;
}

export type ToolResult = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

export interface ToolCallContext {
  args: Record<string, unknown>;
  imapService: SimpleIMAPService;
  smtpService: SMTPService;
  config: ProtonMailConfig;
  mailAccessLabel: string;
  senderAddresses: (opts?: { fresh?: boolean }) => Promise<SenderAddressLookup>;
  recordMailDelivery: (messageId?: string) => void;
  getCallerAllowedFolders: () => string[] | undefined;
  limits: ResponseLimits;
  ok: (structured: Record<string, unknown>, text?: string) => ToolResult;
  actionOk: (messageId?: string) => ToolResult;
  bulkOk: (result: { success: number; failed: number; errors: string[] }) => ToolResult;
  sendProgress: (progress: number, total: number, message: string) => Promise<void>;

  /** Shared cursors (email-list pagination). */
  encodeCursor: (c: { folder: string; offset: number; limit: number }) => string;
  decodeCursor: (token: string) => { folder: string; offset: number; limit: number } | null;

  MAX_BULK_IDS: number;
  MAX_BODY_LENGTH: number;
  MAX_SUBJECT_LENGTH: number;
}

export type ToolHandler = (ctx: ToolCallContext) => Promise<ToolResult>;
