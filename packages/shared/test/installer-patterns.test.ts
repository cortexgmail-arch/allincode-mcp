import { describe, expect, it } from "vitest";

const CBM_ASSETS = [
  "codebase-memory-mcp-ui-windows-amd64.zip",
  "codebase-memory-mcp-ui-linux-amd64-portable.tar.gz",
  "codebase-memory-mcp-ui-darwin-arm64.tar.gz",
  "codebase-memory-mcp-linux-amd64-portable.tar.gz",
  "codebase-memory-mcp-linux-arm64-portable.tar.gz",
  "codebase-memory-mcp-darwin-amd64.tar.gz",
  "codebase-memory-mcp-darwin-arm64.tar.gz",
  "codebase-memory-mcp-linux-amd64.tar.gz",
  "codebase-memory-mcp-linux-arm64.tar.gz",
  "codebase-memory-mcp-windows-amd64.zip",
  "codebase-memory-mcp-windows-arm64.zip"
];

const MCP_PROXY_ASSETS = [
  "mcp-proxy_1.10.0_darwin_amd64.tar.gz",
  "mcp-proxy_1.10.0_darwin_arm64.tar.gz",
  "mcp-proxy_1.10.0_linux_amd64.tar.gz",
  "mcp-proxy_1.10.0_linux_arm64.tar.gz",
  "mcp-proxy_1.10.0_windows_amd64.tar.gz"
];

const AST_GREP_ASSETS = [
  "app-aarch64-apple-darwin.zip",
  "app-aarch64-pc-windows-msvc.zip",
  "app-aarch64-unknown-linux-gnu.zip",
  "app-x86_64-apple-darwin.zip",
  "app-x86_64-pc-windows-msvc.zip",
  "app-x86_64-unknown-linux-gnu.zip"
];

const CLOUDFLARED_ASSETS = [
  "cloudflared-darwin-amd64.tgz",
  "cloudflared-darwin-arm64.tgz",
  "cloudflared-linux-amd64",
  "cloudflared-linux-arm64",
  "cloudflared-windows-amd64.exe"
];

const RIPGREP_ASSETS = [
  "ripgrep-16.0.0-aarch64-apple-darwin.tar.gz",
  "ripgrep-16.0.0-aarch64-pc-windows-msvc.zip",
  "ripgrep-16.0.0-aarch64-unknown-linux-gnu.tar.gz",
  "ripgrep-16.0.0-x86_64-apple-darwin.tar.gz",
  "ripgrep-16.0.0-x86_64-pc-windows-msvc.zip",
  "ripgrep-16.0.0-x86_64-unknown-linux-gnu.tar.gz"
];

const UV_ASSETS = [
  "uv-aarch64-apple-darwin.tar.gz",
  "uv-aarch64-pc-windows-msvc.zip",
  "uv-aarch64-unknown-linux-gnu.tar.gz",
  "uv-x86_64-apple-darwin.tar.gz",
  "uv-x86_64-pc-windows-msvc.zip",
  "uv-x86_64-unknown-linux-gnu.tar.gz"
];

describe("installer release asset patterns (Windows/Linux/macOS)", () => {
  it("selects exact headless codebase-memory-mcp CLI archives (never -ui- or -portable)", () => {
    expect(CBM_ASSETS.find((a) => /^codebase-memory-mcp-windows-amd64\.zip$/.test(a))).toBe(
      "codebase-memory-mcp-windows-amd64.zip"
    );
    expect(CBM_ASSETS.find((a) => /^codebase-memory-mcp-linux-amd64\.tar\.gz$/.test(a))).toBe(
      "codebase-memory-mcp-linux-amd64.tar.gz"
    );
    expect(CBM_ASSETS.find((a) => /^codebase-memory-mcp-darwin-arm64\.tar\.gz$/.test(a))).toBe(
      "codebase-memory-mcp-darwin-arm64.tar.gz"
    );
  });

  it("matches mcp-proxy .tar.gz across Windows, Linux, and macOS", () => {
    expect(MCP_PROXY_ASSETS.find((a) => /^mcp-proxy_.*_windows_amd64\.tar\.gz$/.test(a))).toBe(
      "mcp-proxy_1.10.0_windows_amd64.tar.gz"
    );
    expect(MCP_PROXY_ASSETS.find((a) => /^mcp-proxy_.*_linux_arm64\.tar\.gz$/.test(a))).toBe(
      "mcp-proxy_1.10.0_linux_arm64.tar.gz"
    );
    expect(MCP_PROXY_ASSETS.find((a) => /^mcp-proxy_.*_darwin_amd64\.tar\.gz$/.test(a))).toBe(
      "mcp-proxy_1.10.0_darwin_amd64.tar.gz"
    );
  });

  it("matches ast-grep, ripgrep, and uv Rust target triples", () => {
    for (const [os, arch, triple, ext] of [
      ["windows", "amd64", "x86_64-pc-windows-msvc", "zip"],
      ["windows", "arm64", "aarch64-pc-windows-msvc", "zip"],
      ["linux", "amd64", "x86_64-unknown-linux-gnu", "tar\\.gz"],
      ["linux", "arm64", "aarch64-unknown-linux-gnu", "tar\\.gz"],
      ["darwin", "amd64", "x86_64-apple-darwin", "tar\\.gz"],
      ["darwin", "arm64", "aarch64-apple-darwin", "tar\\.gz"]
    ] as const) {
      expect(AST_GREP_ASSETS.some((a) => new RegExp(`^app-${triple}\\.zip$`).test(a))).toBe(true);
      expect(RIPGREP_ASSETS.some((a) => new RegExp(`^ripgrep-.*-${triple}\\.${ext}$`).test(a))).toBe(true);
      expect(UV_ASSETS.some((a) => new RegExp(`^uv-${triple}\\.${ext}$`).test(a))).toBe(true);
      void os;
      void arch;
    }
  });

  it("matches cloudflared bare binary on Linux/Windows and .tgz on macOS", () => {
    expect(CLOUDFLARED_ASSETS.find((a) => /^cloudflared-windows-amd64\.exe$/.test(a))).toBe(
      "cloudflared-windows-amd64.exe"
    );
    expect(CLOUDFLARED_ASSETS.find((a) => /^cloudflared-linux-arm64$/.test(a))).toBe(
      "cloudflared-linux-arm64"
    );
    expect(CLOUDFLARED_ASSETS.find((a) => /^cloudflared-darwin-arm64\.tgz$/.test(a))).toBe(
      "cloudflared-darwin-arm64.tgz"
    );
  });
});
