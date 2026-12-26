import { describe, it, expect } from "vitest";
import { DEFAULT_RESPONSE_LIMITS } from "../config/schema.js";
import { attachmentOptions, attachmentResult } from "./attachment.js";
import type { ToolCallContext } from "./types.js";

function read(content: Buffer, args: Record<string, unknown>) {
  return attachmentResult({ filename: "untrusted", contentType: "application/octet-stream", content },
    attachmentOptions(args), {
      limits: DEFAULT_RESPONSE_LIMITS,
      ok: structuredContent => ({ content: [], structuredContent }),
    } as ToolCallContext);
}

// A small valid PDF built in memory, including byte offsets for its xref.
function pdf() {
  const stream = "BT /F1 18 Tf 50 200 Td (Hello from Bridge) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let doc = "%PDF-1.4\n";
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  objects.forEach((body, index) => {
    xref += String(doc.length).padStart(10, "0") + " 00000 n \n";
    doc += (index + 1) + " 0 obj\n" + body + "\nendobj\n";
  });
  return Buffer.from(doc + xref + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + doc.length + "\n%%EOF\n");
}

describe("attachment reads through MCP", () => {
  it("reassembles exact bytes across the former single-response limit", async () => {
    const original = Buffer.alloc(1_100_003, "abcde");
    let offset = 0;
    let sha256;
    const parts: Buffer[] = [];
    do {
      const part = (await read(original, { offset, sha256 })).structuredContent!;
      expect(part.encoding).toBe("base64");
      expect(part.content!.toString().length).toBeLessThanOrEqual(DEFAULT_RESPONSE_LIMITS.maxAttachmentBytes);
      parts.push(Buffer.from(String(part.content), "base64"));
      sha256 = part.sha256;
      offset = part.nextOffset as number;
    } while (offset !== undefined);
    expect(parts.length).toBe(3);
    expect(Buffer.concat(parts).equals(original)).toBe(true);
    await expect(read(Buffer.from("other"), { sha256 })).rejects.toThrow("changed");
  });

  it("does not split UTF-8 across chunks", async () => {
    const text = "a".repeat(23999) + "🌍 مختبر";
    const first = (await read(Buffer.from(text), { format: "text" })).structuredContent!;
    expect(first.nextOffset).toBe(23999);
    const last = (await read(Buffer.from(text), { format: "text", offset: first.nextOffset })).structuredContent!;
    expect(last.nextOffset).toBeUndefined();
    expect(String(first.content) + last.content).toBe(text);
  });

  it("extracts PDF text and renders a scanned-page preview as a real MCP image", async () => {
    const result = await read(pdf(), { format: "text" });
    expect(result.structuredContent?.content).toContain("Hello from Bridge");
    const preview = await read(pdf(), { format: "image", page: 1 });
    expect(preview.content[0]).toMatchObject({ type: "image", mimeType: "image/jpeg", data: expect.stringMatching(/^\/9j/) });
  });

  it("rejects invalid ranges, modes, page numbers and binary-as-text", async () => {
    for (const args of [{ offset: -1 }, { offset: 0.1 }, { format: "path" }, { format: "text", page: -1 }]) {
      expect(() => attachmentOptions(args)).toThrow();
    }
    await expect(read(Buffer.from("ab"), { offset: 3 })).rejects.toThrow("Offset");
    await expect(read(Buffer.from([255]), { format: "text" })).rejects.toThrow("UTF-8");
  });
});
