import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface BinaryProbeResult {
  available: boolean;
  path: string | null;
  version: string | null;
}

export interface HostCapabilities {
  runtimes: {
    native: true;
    docker: boolean;
  };
  binaries: {
    rg: BinaryProbeResult;
    ast_grep: BinaryProbeResult;
    codebase_memory_mcp: BinaryProbeResult;
    uv: BinaryProbeResult;
    serena: BinaryProbeResult;
  };
}

async function probeExecutable(
  executable: string,
  args: string[],
  timeoutMs = 3000
): Promise<BinaryProbeResult> {
  try {
    const { stdout, stderr } = await execFileAsync(executable, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 256 * 1024
    });
    const firstLine = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return {
      available: true,
      path: executable,
      version: firstLine ?? null
    };
  } catch {
    return {
      available: false,
      path: null,
      version: null
    };
  }
}

export function resolveAstGrepExecutable(workspaceRoot: string): string {
  const localBin = path.join(
    workspaceRoot,
    "tools",
    "bin",
    process.platform === "win32" ? "ast-grep.exe" : "ast-grep"
  );
  if (fs.existsSync(localBin)) {
    return localBin;
  }
  return "ast-grep";
}

export function resolveCbmExecutable(workspaceRoot: string): string {
  const localBin = path.join(
    workspaceRoot,
    "tools",
    "bin",
    process.platform === "win32" ? "codebase-memory-mcp.exe" : "codebase-memory-mcp"
  );
  if (fs.existsSync(localBin)) {
    return localBin;
  }
  return "codebase-memory-mcp";
}

export function resolveRipgrepExecutable(): string {
  return "rg";
}

export interface DockerBackend {
  available: boolean;
  mode: "native" | "wsl" | "none";
  wslDistro?: string;
  wslSudo?: boolean;
}

export async function detectDockerBackend(): Promise<DockerBackend> {
  const probes: Array<Promise<DockerBackend>> = [
    execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      timeout: 2500,
      windowsHide: true,
      maxBuffer: 64 * 1024
    }).then(() => ({ available: true, mode: "native" as const }))
  ];

  // On Windows, probe WSL2 Docker in parallel (direct user + non-interactive `sudo -n`).
  // Avoid `wsl -u root` because systemd-enabled WSL2 distros can stall 15s+ starting user@0.service.
  if (process.platform === "win32") {
    const candidates: Array<{ distro: string; sudo: boolean }> = [
      { distro: "Ubuntu", sudo: false },
      { distro: "Ubuntu", sudo: true }
    ];
    for (const candidate of candidates) {
      const dockerCmd = candidate.sudo
        ? ["sudo", "-n", "docker", "info", "--format", "{{.ServerVersion}}"]
        : ["docker", "info", "--format", "{{.ServerVersion}}"];
      probes.push(
        execFileAsync("wsl.exe", ["-d", candidate.distro, "--", ...dockerCmd], {
          timeout: 3500,
          windowsHide: true,
          maxBuffer: 64 * 1024
        }).then(() => ({
          available: true,
          mode: "wsl" as const,
          wslDistro: candidate.distro,
          ...(candidate.sudo ? { wslSudo: true } : {})
        }))
      );
    }
  }

  try {
    return await Promise.any(probes);
  } catch {
    return { available: false, mode: "none" };
  }
}

export async function isDockerDaemonAvailable(): Promise<boolean> {
  const backend = await detectDockerBackend();
  return backend.available;
}

export async function detectHostCapabilities(workspaceRoot: string): Promise<HostCapabilities> {
  const astGrepExe = resolveAstGrepExecutable(workspaceRoot);
  const cbmExe = resolveCbmExecutable(workspaceRoot);

  const [docker, rg, ast_grep, codebase_memory_mcp, uv, serena] = await Promise.all([
    isDockerDaemonAvailable(),
    probeExecutable(resolveRipgrepExecutable(), ["--version"]),
    probeExecutable(astGrepExe, ["--version"]),
    probeExecutable(cbmExe, ["--version"]),
    probeExecutable("uv", ["--version"]),
    probeExecutable("serena", ["--version"])
  ]);

  return {
    runtimes: {
      native: true,
      docker
    },
    binaries: {
      rg,
      ast_grep,
      codebase_memory_mcp,
      uv,
      serena
    }
  };
}
