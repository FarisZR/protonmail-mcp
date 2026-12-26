import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { validateAttachments, sanitizeAttachments } from "../utils/helpers.js";
import type { ToolDef, ToolHandler } from "./types.js";

export const defs: ToolDef[] = [
  {
    name: "save_draft",
    title: "Save Draft",
    description:
      "Save an email as a draft in the Drafts folder without sending it. All fields are optional — drafts can be incomplete. Returns the server-assigned UID.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient address(es), comma-separated" },
        cc: { type: "string", description: "CC addresses, comma-separated" },
        bcc: { type: "string", description: "BCC addresses, comma-separated" },
        subject: { type: "string", description: "Email subject line" },
        body: { type: "string", description: "Email body (plain text or HTML)" },
        isHtml: { type: "boolean", default: false },
        attachments: { type: "array", description: "Attachments as objects with filename, content (base64), contentType" },
        inReplyTo: { type: "string", description: "Message-ID this is a reply to" },
        references: { type: "array", items: { type: "string" }, description: "Thread reference Message-IDs" },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        success: { type: "boolean" },
        uid: { type: "number", description: "IMAP UID assigned to the draft" },
        error: { type: "string" },
      },
      required: ["success"],
    },
  },
];

export const handlers: Record<string, ToolHandler> = {
  save_draft: async (ctx) => {
    const { args, imapService, ok, MAX_SUBJECT_LENGTH, MAX_BODY_LENGTH } = ctx;
    const sdAttErr = validateAttachments(args.attachments);
    if (sdAttErr) throw new McpError(ErrorCode.InvalidParams, sdAttErr);
    if (args.to !== undefined && typeof args.to !== "string") {
      throw new McpError(ErrorCode.InvalidParams, "'to' must be a string when provided.");
    }
    if (args.subject !== undefined && typeof args.subject !== "string") {
      throw new McpError(ErrorCode.InvalidParams, "'subject' must be a string.");
    }
    if (args.subject !== undefined && typeof args.subject === "string" && (args.subject as string).length > MAX_SUBJECT_LENGTH) {
      throw new McpError(ErrorCode.InvalidParams, `'subject' must not exceed ${MAX_SUBJECT_LENGTH} characters (RFC 2822 limit).`);
    }
    if (args.body !== undefined && (typeof args.body !== "string" || !(args.body as string).trim())) {
      throw new McpError(ErrorCode.InvalidParams, "'body' must be a non-empty string when provided.");
    }
    if (args.body !== undefined && (args.body as string).length > MAX_BODY_LENGTH) {
      throw new McpError(ErrorCode.InvalidParams, `'body' must not exceed ${MAX_BODY_LENGTH} bytes (${MAX_BODY_LENGTH / 1024 / 1024} MB).`);
    }
    if (args.isHtml !== undefined && typeof args.isHtml !== "boolean") {
      throw new McpError(ErrorCode.InvalidParams, "'isHtml' must be a boolean when provided.");
    }
    if (args.cc !== undefined && typeof args.cc !== "string") {
      throw new McpError(ErrorCode.InvalidParams, "'cc' must be a string when provided.");
    }
    if (args.bcc !== undefined && typeof args.bcc !== "string") {
      throw new McpError(ErrorCode.InvalidParams, "'bcc' must be a string when provided.");
    }
    if (args.inReplyTo !== undefined && typeof args.inReplyTo !== "string") {
      throw new McpError(ErrorCode.InvalidParams, "'inReplyTo' must be a string when provided.");
    }
    if (args.references !== undefined) {
      if (!Array.isArray(args.references)) {
        throw new McpError(ErrorCode.InvalidParams, "'references' must be an array of strings when provided.");
      }
      for (let i = 0; i < (args.references as unknown[]).length; i++) {
        if (typeof (args.references as unknown[])[i] !== "string") {
          throw new McpError(ErrorCode.InvalidParams, `'references[${i}]' must be a string.`);
        }
      }
    }
    const draftResult = await imapService.saveDraft({
      to: args.to as string | undefined,
      cc: args.cc as string | undefined,
      bcc: args.bcc as string | undefined,
      subject: args.subject as string | undefined,
      body: args.body as string | undefined,
      isHtml: args.isHtml as boolean | undefined,
      attachments: sanitizeAttachments(args.attachments),
      inReplyTo: args.inReplyTo as string | undefined,
      references: args.references as string[] | undefined,
    });
    if (!draftResult.success) {
      return { content: [{ type: "text" as const, text: `Failed to save draft: ${draftResult.error}` }], isError: true };
    }
    return ok({ success: true, uid: draftResult.uid }, `Draft saved (UID: ${draftResult.uid ?? "unknown"})`);
  },
};
