import { z } from "zod";

export const LOCAL_TOOL_KEYS = [
  "cbm",
  "serena",
  "playwright",
  "python_bundle",
  "rust_bundle",
  "fs_edit_safe",
  "job_run",
  "verify_project",
  "git_push"
] as const;

export const LocalToolKeySchema = z.enum(LOCAL_TOOL_KEYS);
export type LocalToolKey = z.infer<typeof LocalToolKeySchema>;

export const LocalToolPolicySchema = z.object({
  tool_key: z.string().min(1).max(64),
  enabled: z.boolean(),
  auto_ai_detect: z.boolean(),
  ai_locked: z.boolean(),
  updated_at: z.number().int()
});
export type LocalToolPolicy = z.infer<typeof LocalToolPolicySchema>;

export interface LocalToolPolicySeed {
  tool_key: LocalToolKey;
  enabled: boolean;
  auto_ai_detect: boolean;
  ai_locked: boolean;
}

export const DEFAULT_LOCAL_TOOL_POLICIES: readonly LocalToolPolicySeed[] = [
  { tool_key: "cbm", enabled: true, auto_ai_detect: true, ai_locked: false },
  { tool_key: "serena", enabled: true, auto_ai_detect: true, ai_locked: false },
  { tool_key: "playwright", enabled: false, auto_ai_detect: true, ai_locked: false },
  { tool_key: "python_bundle", enabled: true, auto_ai_detect: true, ai_locked: false },
  { tool_key: "rust_bundle", enabled: true, auto_ai_detect: true, ai_locked: false },
  { tool_key: "fs_edit_safe", enabled: true, auto_ai_detect: false, ai_locked: false },
  { tool_key: "job_run", enabled: true, auto_ai_detect: false, ai_locked: false },
  { tool_key: "verify_project", enabled: true, auto_ai_detect: false, ai_locked: false },
  { tool_key: "git_push", enabled: false, auto_ai_detect: false, ai_locked: true }
] as const;

export interface SessionPolicyRequest {
  enable?: readonly string[];
  disable?: readonly string[];
}

export interface LockedOverrideNotice {
  tool_key: string;
  requested: "enable" | "disable";
  current_enabled: boolean;
  reason: "ai_locked";
}

export interface ManualOnlyOverrideNotice {
  tool_key: string;
  requested: "enable" | "disable";
  current_enabled: boolean;
  reason: "manual_only";
}

export interface ResolvedSessionToolPolicies {
  active: string[];
  disabled: string[];
  locked_overrides_ignored: LockedOverrideNotice[];
  manual_only_overrides_ignored: ManualOnlyOverrideNotice[];
  unknown_keys_ignored: string[];
}

/**
 * Pure policy resolver enforcing user-owned `local_tool_policies` during `session_init`.
 * - Any tool with `ai_locked === true` can NEVER be enabled or disabled by the AI agent.
 * - Any tool with `auto_ai_detect === false` is manual-only and cannot be flipped by AI.
 * - When the same key appears in both `enable` and `disable`, `disable` takes precedence
 *   (unless locked or manual-only, in which case the stored user state always wins).
 */
export function resolveSessionToolPolicies(
  policies: readonly LocalToolPolicy[],
  request: SessionPolicyRequest = {}
): ResolvedSessionToolPolicies {
  const byKey = new Map<string, LocalToolPolicy>();
  for (const policy of policies) {
    byKey.set(policy.tool_key, policy);
  }

  const requestedActions = new Map<string, "enable" | "disable">();
  for (const key of request.enable ?? []) {
    requestedActions.set(key, "enable");
  }
  // If a key is present in both lists, disable takes deterministic precedence.
  for (const key of request.disable ?? []) {
    requestedActions.set(key, "disable");
  }

  const effective = new Map<string, boolean>();
  for (const policy of policies) {
    effective.set(policy.tool_key, policy.enabled);
  }

  const lockedIgnored: LockedOverrideNotice[] = [];
  const manualOnlyIgnored: ManualOnlyOverrideNotice[] = [];
  const unknownIgnored: string[] = [];

  for (const [toolKey, action] of requestedActions.entries()) {
    const policy = byKey.get(toolKey);
    if (!policy) {
      unknownIgnored.push(toolKey);
      continue;
    }

    const desiredEnabled = action === "enable";
    if (desiredEnabled === policy.enabled) {
      // No state change requested.
      continue;
    }

    if (policy.ai_locked) {
      lockedIgnored.push({
        tool_key: toolKey,
        requested: action,
        current_enabled: policy.enabled,
        reason: "ai_locked"
      });
      continue;
    }

    if (!policy.auto_ai_detect) {
      manualOnlyIgnored.push({
        tool_key: toolKey,
        requested: action,
        current_enabled: policy.enabled,
        reason: "manual_only"
      });
      continue;
    }

    effective.set(toolKey, desiredEnabled);
  }

  const active: string[] = [];
  const disabled: string[] = [];
  for (const [toolKey, isEnabled] of effective.entries()) {
    if (isEnabled) {
      active.push(toolKey);
    } else {
      disabled.push(toolKey);
    }
  }

  active.sort();
  disabled.sort();
  unknownIgnored.sort();

  return {
    active,
    disabled,
    locked_overrides_ignored: lockedIgnored,
    manual_only_overrides_ignored: manualOnlyIgnored,
    unknown_keys_ignored: unknownIgnored
  };
}
