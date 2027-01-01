import os from "node:os";
import {
  DEFAULT_LOCAL_TOOL_POLICIES,
  LocalToolPolicySchema,
  SessionInitPayloadSchema,
  resolveSessionToolPolicies,
  type LocalToolPolicy,
  type ResolvedSessionToolPolicies
} from "@allincode/shared";
import { z } from "zod";
import {
  DockerRuntime,
  NativeRuntime,
  type RuntimeAdapter
} from "../runtime/docker-runtime.js";
import type { ContainerResourcePlan } from "../runtime/resource-planner.js";
import { detectHostCapabilities, isDockerDaemonAvailable } from "../runtime/env-detect.js";
import { resolveJailedPath, toWorkspaceRelativePosix } from "../security/workspace.js";
import type { IdempotencyEntry } from "./fs-tools.js";
import type { GitPushIdempotencyEntry } from "./git-push.js";
import { detectWindowsShell } from "./jobs.js";

export interface ActiveSessionState {
  project_dir: string;
  languages: string[];
  requested_runtime: "docker" | "native";
  effective_runtime: "docker" | "native";
  runtime_fallback_warning?: string;
  resource_plan: ContainerResourcePlan;
  active: string[];
  disabled: string[];
  locked_overrides_ignored: ResolvedSessionToolPolicies["locked_overrides_ignored"];
  manual_only_overrides_ignored: ResolvedSessionToolPolicies["manual_only_overrides_ignored"];
  unknown_keys_ignored: string[];
  initialized_at: number;
}

export interface NodeCoreContext {
  workspaceRoot: string;
  policies: LocalToolPolicy[];
  activeSession: ActiveSessionState | null;
  editIdempotency: Map<string, IdempotencyEntry>;
  gitPushIdempotency: Map<string, GitPushIdempotencyEntry>;
  dockerAvailableFn?: () => Promise<boolean>;
}

const PoliciesArraySchema = z.array(LocalToolPolicySchema);

export function loadLocalToolPolicies(envJson?: string): LocalToolPolicy[] {
  const now = Date.now();
  if (envJson && envJson.trim().length > 0) {
    try {
      const parsed = JSON.parse(envJson);
      const validated = PoliciesArraySchema.safeParse(parsed);
      if (validated.success) {
        return validated.data;
      }
      process.stderr.write(
        `[node-core] Invalid LOCAL_TOOL_POLICIES_JSON schema; falling back to defaults.\n`
      );
    } catch {
      process.stderr.write(
        `[node-core] Failed to parse LOCAL_TOOL_POLICIES_JSON; falling back to defaults.\n`
      );
    }
  }
  return DEFAULT_LOCAL_TOOL_POLICIES.map((seed) => ({
    ...seed,
    updated_at: now
  }));
}

export async function getNodeStatus(ctx: NodeCoreContext) {
  const capabilities = await detectHostCapabilities(ctx.workspaceRoot);
  const winShell = process.platform === "win32" ? detectWindowsShell() : null;
  return {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    node_version: process.version,
    shell:
      winShell
        ? {
            name: winShell.file === "pwsh.exe" ? "pwsh" : "powershell",
            variant: winShell.variant,
            command_separator: winShell.commandSeparator
          }
        : { name: "bash", variant: "posix-bash", command_separator: "&&" },
    workspace_root: ctx.workspaceRoot,
    runtimes: capabilities.runtimes,
    binaries: capabilities.binaries,
    active_session: ctx.activeSession
  };
}

export async function runSessionInit(ctx: NodeCoreContext, rawInput: unknown) {
  const input = SessionInitPayloadSchema.parse(rawInput);

  // Enforce workspace jail on project_dir
  const resolvedProjectDir = resolveJailedPath(ctx.workspaceRoot, input.project_dir, {
    allowRoot: true
  });
  const relProjectDir = toWorkspaceRelativePosix(ctx.workspaceRoot, resolvedProjectDir) || ".";

  const checkDocker = ctx.dockerAvailableFn ?? isDockerDaemonAvailable;
  const dockerAdapter: RuntimeAdapter = new DockerRuntime(checkDocker);
  const nativeAdapter: RuntimeAdapter = new NativeRuntime();
  const dockerAvailable = input.runtime === "docker" ? await dockerAdapter.isAvailable() : false;

  let effectiveRuntime: "docker" | "native" = input.runtime;
  let fallbackWarning: string | undefined;
  if (input.runtime === "docker" && !dockerAvailable) {
    effectiveRuntime = "native";
    fallbackWarning =
      "Docker Engine is unavailable on this host; falling back cleanly to native runtime.";
  }

  const activeAdapter = effectiveRuntime === "docker" ? dockerAdapter : nativeAdapter;
  const resourcePlan = activeAdapter.planResources(input.resources);

  const resolvedPolicies = resolveSessionToolPolicies(ctx.policies, {
    ...(input.enable !== undefined ? { enable: input.enable } : {}),
    ...(input.disable !== undefined ? { disable: input.disable } : {})
  });

  const sessionState: ActiveSessionState = {
    project_dir: relProjectDir,
    languages: input.languages,
    requested_runtime: input.runtime,
    effective_runtime: effectiveRuntime,
    ...(fallbackWarning !== undefined ? { runtime_fallback_warning: fallbackWarning } : {}),
    resource_plan: resourcePlan,
    active: resolvedPolicies.active,
    disabled: resolvedPolicies.disabled,
    locked_overrides_ignored: resolvedPolicies.locked_overrides_ignored,
    manual_only_overrides_ignored: resolvedPolicies.manual_only_overrides_ignored,
    unknown_keys_ignored: resolvedPolicies.unknown_keys_ignored,
    initialized_at: Date.now()
  };

  ctx.activeSession = sessionState;

  return {
    ok: true,
    ...sessionState
  };
}
