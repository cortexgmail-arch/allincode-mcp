import path from "node:path";
import { ERROR_CODES, GatewayError } from "@allincode/shared";
import { resolveJailedPath } from "../security/workspace.js";
import { isDockerDaemonAvailable } from "./env-detect.js";
import {
  planContainerResources,
  type ContainerResourcePlan,
  type HostResourceCeilings
} from "./resource-planner.js";

export const DEFAULT_DEVNODE_IMAGE = "allincode-devnode:latest";
export const UV_CACHE_VOLUME = "allincode-uv-cache";
export const CARGO_CACHE_VOLUME = "allincode-cargo-cache";

export const FORBIDDEN_CONTAINER_ENV_EXACT = new Set<string>([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITHUB_PAT",
  "GITLAB_TOKEN",
  "GL_TOKEN",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "MASTER_KEY",
  "PREVIOUS_MASTER_KEY",
  "MCP_CLIENT_TOKEN",
  "ADMIN_PASSWORD",
  "CLOUDFLARE_TUNNEL_TOKEN",
  "CLOUDFLARE_API_TOKEN"
]);

const FORBIDDEN_MOUNT_SEGMENTS = [
  ".ssh",
  ".gitconfig",
  ".git-credentials",
  ".config/gh",
  ".config\\gh",
  ".aws",
  ".gnupg",
  ".kube",
  "docker.sock",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa"
];

export interface DockerRunOptions {
  workspaceRoot: string;
  projectDir: string;
  resources: ContainerResourcePlan;
  image?: string;
  user?: string;
  scopedNetworkName?: string;
  env?: Record<string, string>;
  extraMounts?: string[];
  command?: string[];
}

export interface RuntimeAdapter {
  readonly mode: "native" | "docker";
  isAvailable(): Promise<boolean>;
  planResources(
    requested?: {
      cpu_cores?: number;
      ram_gb_estimate?: number;
      safety_margin_pct?: number;
      network_mode?: "none" | "scoped" | "host";
    },
    ceilings?: HostResourceCeilings
  ): ContainerResourcePlan;
}

export function isForbiddenContainerEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return FORBIDDEN_CONTAINER_ENV_EXACT.has(upper) || upper.startsWith("CF_ACCESS_");
}

export function assertMountSafe(mountSpec: string): void {
  const lower = mountSpec.toLowerCase();
  for (const segment of FORBIDDEN_MOUNT_SEGMENTS) {
    if (lower.includes(segment)) {
      throw new GatewayError(
        ERROR_CODES.PATH_OUTSIDE_WORKSPACE,
        `Zero-Credential Container Policy forbids mounting '${segment}' into a project container.`
      );
    }
  }
}

/**
 * Pure builder emitting hardened `docker run` CLI arguments enforcing:
 * - Non-root user (`1000:1000` default)
 * - `--cap-drop=ALL` and `--security-opt=no-new-privileges:true`
 * - Hard CPU, RAM+margin, swap, and PID limits
 * - Scoped/isolated networking
 * - Persistent named `uv` and `cargo` cache volumes separate from project source
 * - Zero host credentials or secret env vars
 */
export function buildDockerRunArgs(options: DockerRunOptions): string[] {
  const user = (options.user ?? "1000:1000").trim();
  if (user === "0" || user === "0:0" || user.toLowerCase() === "root") {
    throw new GatewayError(
      ERROR_CODES.INVALID_PARAMS,
      "Project containers must run as a non-root user."
    );
  }

  const jailedProjectDir = resolveJailedPath(options.workspaceRoot, options.projectDir, {
    allowRoot: true
  });
  const normalizedProjectMount = path.resolve(jailedProjectDir);
  assertMountSafe(normalizedProjectMount);

  const networkMode = options.resources.network_mode;
  const networkFlag =
    networkMode === "none"
      ? "none"
      : networkMode === "host"
        ? "host"
        : options.scopedNetworkName ?? "allincode-scoped";

  const args: string[] = [
    "run",
    "--rm",
    "--init",
    "--user",
    user,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    `--cpus=${options.resources.cpu_cores}`,
    `--memory=${options.resources.reserved_ram_mb}m`,
    `--memory-swap=${options.resources.reserved_ram_mb}m`,
    "--pids-limit=256",
    `--network=${networkFlag}`,
    "-v",
    `${normalizedProjectMount}:/workspace:rw`,
    "-v",
    `${UV_CACHE_VOLUME}:/cache/uv:rw`,
    "-v",
    `${CARGO_CACHE_VOLUME}:/cache/cargo:rw`,
    "-w",
    "/workspace",
    "-e",
    "UV_CACHE_DIR=/cache/uv",
    "-e",
    "CARGO_HOME=/cache/cargo"
  ];

  for (const extraMount of options.extraMounts ?? []) {
    assertMountSafe(extraMount);
    args.push("-v", extraMount);
  }

  // Strictly strip all secret/token/CF_ACCESS_* variables (Zero-Credential Container Policy)
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (isForbiddenContainerEnvKey(key)) {
      continue;
    }
    args.push("-e", `${key}=${value}`);
  }

  args.push(options.image ?? DEFAULT_DEVNODE_IMAGE);
  if (options.command && options.command.length > 0) {
    args.push(...options.command);
  }

  return args;
}

export class NativeRuntime implements RuntimeAdapter {
  public readonly mode = "native" as const;

  public async isAvailable(): Promise<boolean> {
    return true;
  }

  public planResources(
    requested?: {
      cpu_cores?: number;
      ram_gb_estimate?: number;
      safety_margin_pct?: number;
      network_mode?: "none" | "scoped" | "host";
    },
    ceilings?: HostResourceCeilings
  ): ContainerResourcePlan {
    return planContainerResources(requested, ceilings);
  }
}

export class DockerRuntime implements RuntimeAdapter {
  public readonly mode = "docker" as const;
  private readonly probeFn: () => Promise<boolean>;

  constructor(probeFn: () => Promise<boolean> = isDockerDaemonAvailable) {
    this.probeFn = probeFn;
  }

  public async isAvailable(): Promise<boolean> {
    return this.probeFn();
  }

  public planResources(
    requested?: {
      cpu_cores?: number;
      ram_gb_estimate?: number;
      safety_margin_pct?: number;
      network_mode?: "none" | "scoped" | "host";
    },
    ceilings?: HostResourceCeilings
  ): ContainerResourcePlan {
    return planContainerResources(requested, ceilings);
  }

  public buildRunArgs(options: DockerRunOptions): string[] {
    return buildDockerRunArgs(options);
  }
}
