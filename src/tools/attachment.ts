import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import type { ToolCallContext, ToolResult } from "./types.js";

type FilePart = { filename: string; contentType: string; content: Buffer };
const invalid = (message: string) => new McpError(ErrorCode.InvalidParams, message);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const TEXT_BYTES = 24_000;

export function attachmentOptions(args: Record<string, unknown>) {
  const { format = "base64", offset = 0, sha256, page } = args;
  if (format !== "base64" && format !== "text" && format !== "image") throw invalid("Use base64, text or image.");
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || (format === "image" && offset)) {
    throw invalid("Invalid byte offset.");
  }
  if (sha256 !== undefined && (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256))) throw invalid("Invalid sha256.");
  if (page !== undefined && (format === "base64" || typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > 100_000)) {
    throw invalid("Use a positive PDF page number with text or image.");
  }
  return { format, offset, sha256, page };
}

// Poppler reads stdin only. Never interpret sender-provided names as paths,
// command arguments or URLs, and never persist a decrypted attachment.
function readPdf(input: Buffer, image: boolean, page?: number): Promise<Buffer> {
  const pages = page ? ["-f", String(page), "-l", String(page)] : [];
  return new Promise((resolve, reject) => {
    const child = execFile(image ? "pdftoppm" : "pdftotext",
      image ? [...pages, "-singlefile", "-scale-to", "1500", "-jpeg", "-"] : [...pages, "-enc", "UTF-8", "-", "-"],
      { encoding: "buffer", timeout: 15_000, killSignal: "SIGKILL", maxBuffer: image ? MAX_IMAGE_BYTES : 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout.length) reject(invalid("Cannot read that PDF. Try a single valid page or download as base64."));
        else resolve(stdout);
      });
    // An invalid PDF can close stdin before the write completes.
    child.stdin?.on("error", () => {}).end(input);
  });
}

export async function attachmentResult(
  file: FilePart, options: ReturnType<typeof attachmentOptions>, ctx: ToolCallContext,
): Promise<ToolResult> {
  const raw = file.content;
  const { offset, format, page } = options;
  const sha256 = createHash("sha256").update(raw).digest("hex");
  if (options.sha256 !== undefined && options.sha256 !== sha256) throw invalid("Attachment changed; restart at offset 0.");
  const info = { filename: file.filename, contentType: file.contentType, size: raw.length, sha256 };
  const pdf = raw.subarray(0, 5).equals(Buffer.from("%PDF-"));
  if (page && !pdf) throw invalid("page applies only to PDF files.");

  if (format === "image") {
    const bytes = pdf ? await readPdf(raw, true, page ?? 1) : raw;
    const mimeType = bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg"
      : bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ? "image/png" : undefined;
    if (!mimeType || bytes.length > MAX_IMAGE_BYTES) throw invalid("Preview supports PDF pages and PNG/JPEG up to 5 MiB. Use base64 for other files.");
    return {
      structuredContent: { ...info, encoding: "image", ...(pdf ? { page: page ?? 1 } : {}) },
      content: [{ type: "image", mimeType, data: bytes.toString("base64") }],
    };
  }

  const text = format === "text";
  const bytes = text && pdf ? await readPdf(raw, false, page) : raw;
  if (offset > bytes.length) throw invalid("Offset exceeds content length.");
  // A multiple of three keeps non-final binary chunks free of base64 padding.
  const capacity = text ? TEXT_BYTES : Math.floor(ctx.limits.maxAttachmentBytes / 4) * 3;
  let end = Math.min(offset + capacity, bytes.length);
  if (text) {
    while (end < bytes.length && end > offset && (bytes[end] & 0xc0) === 0x80) end--;
    if (end === offset && offset !== bytes.length) throw invalid("Invalid UTF-8 text; use base64.");
  }
  const chunk = bytes.subarray(offset, end);
  let content: string;
  if (text) {
    try {
      content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(chunk);
      if (content.includes("\0")) throw new Error();
    } catch { throw invalid("Not UTF-8 text or invalid text offset. Use base64 to download."); }
    if (pdf && !content.trim() && end === bytes.length) throw invalid("No selectable text here. Use format=image and a PDF page number.");
  } else content = chunk.toString("base64");

  const result = {
    ...info, encoding: text ? "utf8" : "base64", content, offset, totalBytes: bytes.length,
    ...(page ? { page } : {}), ...(end < bytes.length ? { nextOffset: end } : {}),
  };
  return ctx.ok(result);
}
