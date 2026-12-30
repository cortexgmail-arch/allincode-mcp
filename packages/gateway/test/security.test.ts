import { describe, expect, it } from "vitest";
import {
  isToolAllowedInReadOnly,
  validateEndpointUrl,
  verifyBearerToken,
  withSecurityHeaders
} from "../src/security/auth.js";

describe("constant-time Bearer authentication", () => {
  const secret = "mcp-secret-token-7a8b9c0d1e2f";

  it("accepts matching Bearer tokens case-insensitively", async () => {
    expect(await verifyBearerToken(`Bearer ${secret}`, secret)).toBe(true);
    expect(await verifyBearerToken(`bearer   ${secret} `, secret)).toBe(true);
  });

  it("rejects missing, malformed, bare, or wrong tokens", async () => {
    expect(await verifyBearerToken(null, secret)).toBe(false);
    expect(await verifyBearerToken("", secret)).toBe(false);
    expect(await verifyBearerToken(secret, secret)).toBe(false); // missing Bearer prefix
    expect(await verifyBearerToken(`Basic ${secret}`, secret)).toBe(false);
    expect(await verifyBearerToken(`Bearer ${secret}x`, secret)).toBe(false);
    expect(await verifyBearerToken("Bearer wrong", secret)).toBe(false);
    expect(await verifyBearerToken(`Bearer ${secret}`, "")).toBe(false);
  });
});

describe("HTTP security headers", () => {
  it("sets Referrer-Policy, X-Content-Type-Options, and X-Robots-Tag", () => {
    const secured = withSecurityHeaders(new Response("ok", { status: 200 }));
    expect(secured.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(secured.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(secured.headers.get("X-Robots-Tag")).toBe("noindex");
  });
});

describe("SSRF validateEndpointUrl", () => {
  it("allows valid public HTTPS endpoints", () => {
    expect(validateEndpointUrl("https://api.github.com/mcp").ok).toBe(true);
    expect(validateEndpointUrl("https://mcp.example.com:8443/v1/mcp").ok).toBe(true);
    expect(validateEndpointUrl("https://8.8.8.8/mcp").ok).toBe(true);
  });

  it.each([
    "http://api.github.com/mcp",
    "ftp://example.com/file",
    "https://user:pass@example.com/mcp",
    "https://localhost/mcp",
    "https://localhost./mcp",
    "https://foo.localhost/mcp",
    "https://printer.local/mcp",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://127.0.0.1/mcp",
    "https://127.1/mcp",
    "https://0.0.0.0/mcp",
    "https://10.0.0.5/mcp",
    "https://172.16.0.1/mcp",
    "https://172.31.255.254/mcp",
    "https://192.168.1.10/mcp",
    "https://169.254.169.254/latest/meta-data/",
    "https://100.64.0.1/mcp",
    "https://224.0.0.1/mcp",
    "https://[::1]/mcp",
    "https://[::]/mcp",
    "https://[fe80::1]/mcp",
    "https://[fc00::1]/mcp",
    "https://[fd12:3456:789a::1]/mcp",
    "https://[ff02::1]/mcp",
    "https://[::ffff:127.0.0.1]/mcp",
    "https://[::ffff:8.8.8.8]/mcp",
    "https://[64:ff9b::169.254.169.254]/mcp",
    "not-a-url"
  ])("blocks unsafe endpoint %s with SSRF_BLOCKED", (url) => {
    const result = validateEndpointUrl(url);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("SSRF_BLOCKED");
    }
  });
});

describe("Default-Deny isToolAllowedInReadOnly", () => {
  it("denies unknown tools by default", () => {
    expect(isToolAllowedInReadOnly("delete_repository")).toBe(false);
    expect(isToolAllowedInReadOnly("mystery_tool")).toBe(false);
    expect(isToolAllowedInReadOnly("fs_edit_safe")).toBe(false);
  });

  it("allows explicit read-only allowlist tools when annotations are absent", () => {
    for (const tool of [
      "get_issue",
      "list_repos",
      "search_issues",
      "read_file",
      "describe_schema",
      "fs_tree",
      "fs_read",
      "search_code",
      "verify_project",
      "job_logs"
    ]) {
      expect(isToolAllowedInReadOnly(tool)).toBe(true);
    }
  });

  it("honors annotations.readOnlyHint true and false", () => {
    expect(isToolAllowedInReadOnly("custom_inspect", { readOnlyHint: true })).toBe(true);
    expect(isToolAllowedInReadOnly("get_but_actually_mutates", { readOnlyHint: false })).toBe(
      false
    );
  });

  it("applies overrides with deny always taking precedence over allow and hints", () => {
    expect(
      isToolAllowedInReadOnly("custom_safe", { readOnlyHint: false }, { allow: ["custom_*"] })
    ).toBe(true);

    expect(
      isToolAllowedInReadOnly(
        "get_secret",
        { readOnlyHint: true },
        { allow: ["get_secret"], deny: ["get_*"] }
      )
    ).toBe(false);
  });
});
