import { describe, it, expect, vi } from "vitest";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ToolCallContext, ToolResult } from "./types.js";

import { handlers as readingHandlers } from "./reading.js";
import { handlers as sendingHandlers } from "./sending.js";

const DEFAULT_LIMITS = {
  maxResponseBytes: 1_000_000,
  maxEmailBodyChars: 10_000,
  maxEmailListResults: 100,
  maxAttachmentBytes: 1_000_000,
  warnOnLargeResponse: false,
};

/** Build a minimal ToolCallContext; override only what a given handler touches. */
function makeCtx(overrides: Partial<ToolCallContext>): ToolCallContext {
  const ok = (structured: Record<string, unknown>, text?: string): ToolResult => ({
    content: [{ type: "text" as const, text: text ?? JSON.stringify(structured) }],
    structuredContent: structured,
  });
  return {
    args: {},
    limits: DEFAULT_LIMITS,
    ok,
    getAnalyticsEmails: async () => ({ inbox: [], sent: [] }),
    invalidateAnalytics: () => {},
    ...overrides,
  } as unknown as ToolCallContext;
}

describe("tool input hygiene (v3.0.53)", () => {
  // ── TOOL-001 — search_emails folders cast ──────────────────────────────
  describe("TOOL-001 search_emails folders", () => {
    it("rejects a string folders arg instead of iterating per-character", async () => {
      const ctx = makeCtx({
        args: { folders: "INBOX" },
        imapService: { searchEmails: vi.fn() } as never,
      });
      await expect(readingHandlers.search_emails(ctx)).rejects.toBeInstanceOf(McpError);
    });

    it("rejects an object folders arg", async () => {
      const ctx = makeCtx({
        args: { folders: {} },
        imapService: { searchEmails: vi.fn() } as never,
      });
      await expect(readingHandlers.search_emails(ctx)).rejects.toBeInstanceOf(McpError);
    });

    it("still accepts a valid string[] folders arg", async () => {
      const searchEmails = vi.fn().mockResolvedValue([]);
      const ctx = makeCtx({ args: { folders: ["INBOX", "Sent"] }, imapService: { searchEmails } as never });
      await expect(readingHandlers.search_emails(ctx)).resolves.toBeDefined();
      expect(searchEmails).toHaveBeenCalledOnce();
    });
  });

  // ── VALID-002 — search_emails length-caps body/text/bcc ────────────────
  describe("VALID-002 search_emails body/text/bcc length cap", () => {
    const over = "x".repeat(501);
    for (const field of ["body", "text", "bcc"] as const) {
      it(`rejects an over-long '${field}' filter`, async () => {
        const ctx = makeCtx({
          args: { [field]: over },
          imapService: { searchEmails: vi.fn() } as never,
        });
        await expect(readingHandlers.search_emails(ctx)).rejects.toBeInstanceOf(McpError);
      });
    }

    it("accepts body/text/bcc filters at the 500-char boundary", async () => {
      const searchEmails = vi.fn().mockResolvedValue([]);
      const ctx = makeCtx({
        args: { body: "x".repeat(500), text: "y".repeat(500), bcc: "z".repeat(500) },
        imapService: { searchEmails } as never,
      });
      await expect(readingHandlers.search_emails(ctx)).resolves.toBeDefined();
      expect(searchEmails).toHaveBeenCalledOnce();
    });
  });

  // ── TOOL-002 — request_permission_escalation reason required ───────────
  describe("TOOL-025 get_email_by_id clone", () => {
    it("leaves the service-returned email.body untruncated", async () => {
      const longBody = "x".repeat(DEFAULT_LIMITS.maxEmailBodyChars + 5_000);
      const cached = { id: "1", body: longBody };
      const ctx = makeCtx({
        args: { emailId: "1" },
        imapService: { getEmailById: vi.fn().mockResolvedValue(cached) } as never,
      });
      const res = await readingHandlers.get_email_by_id(ctx);
      // The returned (truncated) copy must differ from the still-intact cached object.
      expect((res.structuredContent as { body: string }).body).toContain("truncated");
      expect(cached.body).toBe(longBody);
      expect(cached.body.length).toBe(longBody.length);
    });
  });

  describe("sending tool hardening (SMTP-009/010/013)", () => {
    const sendOk = { success: true as const, messageId: "msg-1" };
    function sendCtx(overrides: Partial<ToolCallContext>): ToolCallContext {
      const sendEmail = vi.fn().mockResolvedValue(sendOk);
      return makeCtx({
        actionOk: (messageId?: string) => ({
          content: [{ type: "text" as const, text: JSON.stringify({ success: true, messageId }) }],
          structuredContent: { success: true, messageId },
        }),
        MAX_SUBJECT_LENGTH: 100,
        MAX_BODY_LENGTH: 1_000_000,
        smtpService: { sendEmail } as never,
        config: { smtp: { username: "me@example.com" } } as never,
        ...overrides,
      });
    }

    it("SMTP-013: send_email rejects an omitted subject", async () => {
      const ctx = sendCtx({ args: { to: "a@example.com", body: "hi" } });
      await expect(sendingHandlers.send_email(ctx)).rejects.toBeInstanceOf(McpError);
    });

    it("SMTP-013: send_email rejects a blank subject", async () => {
      const ctx = sendCtx({ args: { to: "a@example.com", body: "hi", subject: "   " } });
      await expect(sendingHandlers.send_email(ctx)).rejects.toBeInstanceOf(McpError);
    });

    it("SMTP-009: reply_to_email caps the Re: subject to MAX_SUBJECT_LENGTH", async () => {
      const sendEmail = vi.fn().mockResolvedValue(sendOk);
      const longSubject = "x".repeat(998);
      const ctx = sendCtx({
        args: { emailId: "1", body: "reply" },
        smtpService: { sendEmail } as never,
        imapService: {
          getEmailById: vi.fn().mockResolvedValue({ id: "1", from: "p@example.com", subject: longSubject, to: [], cc: [] }),
          setFlag: vi.fn().mockResolvedValue(true),
        } as never,
      });
      await sendingHandlers.reply_to_email(ctx);
      const sent = sendEmail.mock.calls[0][0] as { subject: string };
      expect(sent.subject.length).toBeLessThanOrEqual(100);
    });

    it("SMTP-010: forward_email escapes the user message when the original is HTML", async () => {
      const sendEmail = vi.fn().mockResolvedValue(sendOk);
      const ctx = sendCtx({
        args: { emailId: "1", to: "dest@example.com", message: "<script>alert(1)</script>" },
        smtpService: { sendEmail } as never,
        imapService: {
          getEmailById: vi.fn().mockResolvedValue({ id: "1", from: "p@example.com", subject: "Hi", date: new Date(), to: [], isHtml: true, body: "<p>orig</p>" }),
          setFlag: vi.fn().mockResolvedValue(true),
        } as never,
      });
      await sendingHandlers.forward_email(ctx);
      const sent = sendEmail.mock.calls[0][0] as { body: string };
      expect(sent.body).not.toContain("<script>");
      expect(sent.body).toContain("&lt;script&gt;");
    });

    it("SMTP-010: forward_email leaves the user message intact when the original is plain text", async () => {
      const sendEmail = vi.fn().mockResolvedValue(sendOk);
      const ctx = sendCtx({
        args: { emailId: "1", to: "dest@example.com", message: "see < below" },
        smtpService: { sendEmail } as never,
        imapService: {
          getEmailById: vi.fn().mockResolvedValue({ id: "1", from: "p@example.com", subject: "Hi", date: new Date(), to: [], isHtml: false, body: "orig" }),
          setFlag: vi.fn().mockResolvedValue(true),
        } as never,
      });
      await sendingHandlers.forward_email(ctx);
      const sent = sendEmail.mock.calls[0][0] as { body: string };
      expect(sent.body).toContain("see < below");
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // v3.0.62 low-severity sweep
  // ════════════════════════════════════════════════════════════════════════

  // ── TOOL-016 — search_emails larger/smaller must be non-negative finite ──
  describe("TOOL-016 search_emails larger/smaller", () => {
    for (const field of ["larger", "smaller"] as const) {
      it(`rejects a negative '${field}'`, async () => {
        const ctx = makeCtx({ args: { [field]: -1 }, imapService: { searchEmails: vi.fn() } as never });
        await expect(readingHandlers.search_emails(ctx)).rejects.toBeInstanceOf(McpError);
      });
      it(`rejects a NaN '${field}'`, async () => {
        const ctx = makeCtx({ args: { [field]: Number.NaN }, imapService: { searchEmails: vi.fn() } as never });
        await expect(readingHandlers.search_emails(ctx)).rejects.toBeInstanceOf(McpError);
      });
    }
    it("accepts a non-negative larger/smaller", async () => {
      const searchEmails = vi.fn().mockResolvedValue([]);
      const ctx = makeCtx({ args: { larger: 0, smaller: 1024 }, imapService: { searchEmails } as never });
      await expect(readingHandlers.search_emails(ctx)).resolves.toBeDefined();
    });
  });

  // ── TOOL-017 — sentBefore/sentSince require parseable date strings ───────
  describe("TOOL-017 search_emails sentBefore/sentSince", () => {
    for (const field of ["sentBefore", "sentSince"] as const) {
      it(`rejects a non-string '${field}'`, async () => {
        const ctx = makeCtx({ args: { [field]: 1234 }, imapService: { searchEmails: vi.fn() } as never });
        await expect(readingHandlers.search_emails(ctx)).rejects.toBeInstanceOf(McpError);
      });
      it(`rejects an unparseable '${field}'`, async () => {
        const ctx = makeCtx({ args: { [field]: "not-a-date" }, imapService: { searchEmails: vi.fn() } as never });
        await expect(readingHandlers.search_emails(ctx)).rejects.toBeInstanceOf(McpError);
      });
    }
    it("accepts an ISO date string", async () => {
      const searchEmails = vi.fn().mockResolvedValue([]);
      const ctx = makeCtx({ args: { sentBefore: "2026-01-01T00:00:00Z" }, imapService: { searchEmails } as never });
      await expect(readingHandlers.search_emails(ctx)).resolves.toBeDefined();
      expect((searchEmails.mock.calls[0][0] as { sentBefore: Date }).sentBefore).toBeInstanceOf(Date);
    });
  });

  // ── VALID-016 — fts_search validates the folder filter ───────────────────
});
