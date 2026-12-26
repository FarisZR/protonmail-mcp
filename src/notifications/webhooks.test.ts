import { describe, it, expect, vi } from "vitest";
import { isPrivateWebhookTarget, WebhookDispatcher } from "./webhooks.js";

describe("isPrivateWebhookTarget", () => {
  it("flags loopback / RFC-1918 / link-local / ULA / metadata", () => {
    for (const u of [
      "http://127.0.0.1/x",
      "http://10.0.0.1/x",
      "http://172.16.0.1/x",
      "http://172.31.255.254/x",
      "http://192.168.1.1/x",
      "http://169.254.169.254/latest",
      "http://0.0.0.0/x",
      "http://localhost/x",
      "http://foo.localhost/x",
      "http://metadata.google.internal/computeMetadata",
      "http://[::1]/x",
      "http://[fe80::1]/x",
      "http://[fd00::1]/x",
      "http://[::ffff:7f00:1]/x",
      "http://100.64.0.1/x",
      "http://198.18.0.1/x",
      "http://192.0.2.1/x",
      "http://example.local/x",
      "http://router.home.arpa/x",
    ]) expect(isPrivateWebhookTarget(u)).toBe(true);
  });

  it("rejects non-http(s) schemes and malformed URLs", () => {
    expect(isPrivateWebhookTarget("file:///etc/passwd")).toBe(true);
    expect(isPrivateWebhookTarget("ftp://example.com/")).toBe(true);
    expect(isPrivateWebhookTarget("not a url")).toBe(true);
  });

  it("allows public http(s) destinations", () => {
    expect(isPrivateWebhookTarget("https://hooks.slack.com/services/X/Y/Z")).toBe(false);
    expect(isPrivateWebhookTarget("https://example.com/hook")).toBe(false);
    expect(isPrivateWebhookTarget("http://172.32.0.1/")).toBe(false); // just outside RFC-1918
  });
});


describe("MCP event callback delivery", () => {
  it("blocks private IPs and DNS answers, including mixed public/private answers", async () => {
    const fetcher = vi.fn();
    const dispatcher = new WebhookDispatcher({ fetcher, resolveHostname: async () => [
      { address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 },
    ] });
    await expect(dispatcher.post("https://localhost", {}, "")).rejects.toThrow();
    await expect(dispatcher.post("https://example.org", {}, "")).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
