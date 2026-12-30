import { describe, expect, it } from "vitest";
import {
  ConnectorCreateInputSchema,
  DEFAULT_LOCAL_TOOL_POLICIES,
  ERROR_CODES,
  SessionInitPayloadSchema,
  deriveAuthTokenHint,
  maskTokenHint,
  resolveSessionToolPolicies,
  type LocalToolPolicy
} from "../src/index.js";

function toPolicies(now = 1_700_000_000_000): LocalToolPolicy[] {
  return DEFAULT_LOCAL_TOOL_POLICIES.map((seed) => ({
    ...seed,
    updated_at: now
  }));
}

describe("resolveSessionToolPolicies", () => {
  it("prevents AI from disabling an ON tool when ai_locked is true", () => {
    const policies = toPolicies().map((p) =>
      p.tool_key === "cbm" ? { ...p, enabled: true, auto_ai_detect: true, ai_locked: true } : p
    );
    const resolved = resolveSessionToolPolicies(policies, { disable: ["cbm"] });
    expect(resolved.active).toContain("cbm");
    expect(resolved.disabled).not.toContain("cbm");
    expect(resolved.locked_overrides_ignored).toEqual([
      { tool_key: "cbm", requested: "disable", current_enabled: true, reason: "ai_locked" }
    ]);
  });

  it("prevents AI from enabling an OFF tool when ai_locked is true", () => {
    const policies = toPolicies(); // git_push defaults to enabled=false, ai_locked=true
    const resolved = resolveSessionToolPolicies(policies, { enable: ["git_push"] });
    expect(resolved.disabled).toContain("git_push");
    expect(resolved.active).not.toContain("git_push");
    expect(resolved.locked_overrides_ignored).toEqual([
      { tool_key: "git_push", requested: "enable", current_enabled: false, reason: "ai_locked" }
    ]);
  });

  it("allows AI to toggle auto_ai_detect=true tools when unlocked", () => {
    const policies = toPolicies();
    const resolved = resolveSessionToolPolicies(policies, {
      enable: ["playwright"],
      disable: ["serena"]
    });
    expect(resolved.active).toContain("playwright");
    expect(resolved.disabled).toContain("serena");
    expect(resolved.locked_overrides_ignored).toHaveLength(0);
    expect(resolved.manual_only_overrides_ignored).toHaveLength(0);
  });

  it("blocks AI from toggling manual-only tools (auto_ai_detect=false)", () => {
    const policies = toPolicies(); // fs_edit_safe has enabled=true, auto_ai_detect=false, ai_locked=false
    const resolved = resolveSessionToolPolicies(policies, { disable: ["fs_edit_safe"] });
    expect(resolved.active).toContain("fs_edit_safe");
    expect(resolved.manual_only_overrides_ignored).toEqual([
      {
        tool_key: "fs_edit_safe",
        requested: "disable",
        current_enabled: true,
        reason: "manual_only"
      }
    ]);
  });

  it("ignores unknown keys and no-op requests and breaks enable+disable ties deterministically", () => {
    const policies = toPolicies();
    const resolved = resolveSessionToolPolicies(policies, {
      enable: ["cbm", "git_push", "nonexistent_tool"],
      disable: ["cbm", "git_push"]
    });
    // disable takes precedence over enable on unlocked auto-detect tool `cbm`
    expect(resolved.disabled).toContain("cbm");
    // git_push is already disabled, so disable is a no-op (no conflict emitted)
    expect(resolved.locked_overrides_ignored).toHaveLength(0);
    expect(resolved.unknown_keys_ignored).toEqual(["nonexistent_tool"]);
  });
});

describe("shared schemas & masking helpers", () => {
  it("exposes all standardized error codes", () => {
    expect(Object.keys(ERROR_CODES).sort()).toEqual([
      "ACCESS_DENIED",
      "IDEMPOTENCY_CONFLICT",
      "INVALID_PARAMS",
      "KILL_SWITCH_ACTIVE",
      "NODE_OFFLINE",
      "PATH_OUTSIDE_WORKSPACE",
      "READ_ONLY_BLOCKED",
      "SHA256_MISMATCH",
      "SSRF_BLOCKED",
      "TOOL_DISABLED_BY_POLICY",
      "UNAUTHORIZED"
    ]);
  });

  it("enforces prefix rules by connector type", () => {
    expect(
      ConnectorCreateInputSchema.safeParse({
        name: "github",
        prefix: "",
        type: "remote_http_mcp",
        endpoint_url: "https://api.github.com/mcp",
        auth: { headers: { Authorization: "Bearer secret-token-8f2a" } }
      }).success
    ).toBe(false);

    expect(
      ConnectorCreateInputSchema.safeParse({
        name: "workstation",
        prefix: "",
        type: "tunnel_node",
        endpoint_url: "https://node.example.com/mcp",
        auth: {
          headers: {
            "CF-Access-Client-Id": "id-1234",
            "CF-Access-Client-Secret": "super-secret-9b7c"
          }
        }
      }).success
    ).toBe(true);
  });

  it("masks secrets to last 4 chars only", () => {
    expect(maskTokenHint("Bearer ghp_1234567890abcd")).toBe("••••abcd");
    expect(maskTokenHint("tiny")).toBe("••••");
    expect(
      deriveAuthTokenHint({
        headers: {
          "CF-Access-Client-Id": "abc",
          "CF-Access-Client-Secret": "secret-value-8f2a"
        }
      })
    ).toBe("••••8f2a");
  });

  it("validates session_init payloads with defaults", () => {
    const parsed = SessionInitPayloadSchema.parse({
      project_dir: "my-repo",
      languages: ["python", "rust"]
    });
    expect(parsed.runtime).toBe("docker");
    expect(parsed.languages).toEqual(["python", "rust"]);
  });
});
