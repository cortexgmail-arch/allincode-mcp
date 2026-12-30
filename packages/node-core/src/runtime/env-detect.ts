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

export async function isDockerDaemonAvailable(): Promise<boolean> {
  try {
    await execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      timeout: 3000,
      windowsHide: true,
      maxBuffer: 64 * 1024
    });
    return true;
  } catch {
    return false;
  }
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
