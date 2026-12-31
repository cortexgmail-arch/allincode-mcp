import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PACKAGE_TOOLS_BIN_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "tools",
  "bin"
);

function resolveToolBinary(binName: string, workspaceRoot?: string): string | null {
  if (workspaceRoot) {
    const wsBin = path.join(workspaceRoot, "tools", "bin", binName);
    if (fs.existsSync(wsBin)) {
      return wsBin;
    }
  }
  const bundledBin = path.join(PACKAGE_TOOLS_BIN_DIR, binName);
  if (fs.existsSync(bundledBin)) {
    return bundledBin;
  }
  return null;
}

export interface BinaryProbeResult {
  available: boolean;
  path: string | null;
  version: string | null;
}

export type DockerStatus = "ready" | "daemon_stopped" | "not_installed";

export interface HostCapabilities {
  runtimes: {
    native: true;
    docker: boolean;
    docker_status: DockerStatus;
    docker_detail: string;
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
  const binName = process.platform === "win32" ? "ast-grep.exe" : "ast-grep";
  return resolveToolBinary(binName, workspaceRoot) ?? "ast-grep";
}

export function resolveCbmExecutable(workspaceRoot: string): string {
  const binName =
    process.platform === "win32" ? "codebase-memory-mcp.exe" : "codebase-memory-mcp";
  return resolveToolBinary(binName, workspaceRoot) ?? "codebase-memory-mcp";
}

export function resolveRipgrepExecutable(workspaceRoot?: string): string {
  const binName = process.platform === "win32" ? "rg.exe" : "rg";
  return resolveToolBinary(binName, workspaceRoot) ?? "rg";
}

export function resolveUvExecutable(workspaceRoot?: string): string {
  const binName = process.platform === "win32" ? "uv.exe" : "uv";
  return resolveToolBinary(binName, workspaceRoot) ?? "uv";
}

export function resolveSerenaExecutable(workspaceRoot?: string): string {
  const binName = process.platform === "win32" ? "serena.exe" : "serena";
  const bundled = resolveToolBinary(binName, workspaceRoot);
  if (bundled) {
    return bundled;
  }
  const localBin = path.join(os.homedir(), ".local", "bin", binName);
  if (fs.existsSync(localBin)) {
    return localBin;
  }
  return "serena";
}

const serenaProbeCache = new Map<string, BinaryProbeResult>();

function readSerenaUvVersion(): string | null {
  try {
    const candidateSiteDirs: string[] = [];
    if (process.platform === "win32") {
      const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
      candidateSiteDirs.push(path.join(appData, "uv", "tools", "serena-agent", "Lib", "site-packages"));
    } else {
      const xdgData = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share");
      const libDir = path.join(xdgData, "uv", "tools", "serena-agent", "lib");
      if (fs.existsSync(libDir)) {
        for (const entry of fs.readdirSync(libDir)) {
          if (entry.startsWith("python")) {
            candidateSiteDirs.push(path.join(libDir, entry, "site-packages"));
          }
        }
      }
    }
    for (const siteDir of candidateSiteDirs) {
      if (!fs.existsSync(siteDir)) continue;
      for (const entry of fs.readdirSync(siteDir)) {
        const m = /^serena_agent-(.+)\.dist-info$/i.exec(entry);
        if (m?.[1]) {
          return `Serena ${m[1]}`;
        }
      }
    }
  } catch {
    // Fall back to subprocess probe
  }
  return null;
}

/**
 * Probes Serena without stalling `node_status` on slow Python/uv cold starts:
 * 1. If the resolved binary exists on disk and `uv` tool metadata is present, reads
 *    the exact version from `.dist-info` in <1ms.
 * 2. Otherwise falls back to `serena --version` (8s timeout) and caches the result.
 * 3. If `--version` times out under heavy load but the absolute binary exists on disk,
 *    reports `available: true` with `version: null` and caches it to avoid repeated stalls.
 */
async function probeSerenaExecutable(serenaExe: string): Promise<BinaryProbeResult> {
  const cached = serenaProbeCache.get(serenaExe);
  if (cached) {
    return cached;
  }

  const existsOnDisk = path.isAbsolute(serenaExe) && fs.existsSync(serenaExe);
  if (existsOnDisk) {
    const uvVersion = readSerenaUvVersion();
    if (uvVersion) {
      const result: BinaryProbeResult = {
        available: true,
        path: serenaExe,
        version: uvVersion
      };
      serenaProbeCache.set(serenaExe, result);
      return result;
    }
  }

  const probed = await probeExecutable(serenaExe, ["--version"], 8_000);
  if (probed.available) {
    serenaProbeCache.set(serenaExe, probed);
    return probed;
  }
  if (existsOnDisk) {
    const fallback: BinaryProbeResult = {
      available: true,
      path: serenaExe,
      version: null
    };
    serenaProbeCache.set(serenaExe, fallback);
    return fallback;
  }
  return probed;
}

export interface DockerBackend {
  available: boolean;
  mode: "native" | "wsl" | "none";
  wslDistro?: string;
  wslSudo?: boolean;
  wslTimedOut?: boolean;
}

async function discoverWslDistros(): Promise<string[]> {
  const explicit = process.env.WSL_DOCKER_DISTRO?.trim();
  if (explicit) {
    return [explicit];
  }
  try {
    const { stdout } = await execFileAsync("wsl.exe", ["-l", "-q"], {
      timeout: 2500,
      windowsHide: true,
      maxBuffer: 64 * 1024,
      encoding: "utf8"
    });
    const distros = stdout
      .replace(/\0/g, "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.length > 0 &&
          line.toLowerCase() !== "docker-desktop" &&
          line.toLowerCase() !== "docker-desktop-data"
      );
    return distros.length > 0 ? distros : ["Ubuntu"];
  } catch {
    return ["Ubuntu"];
  }
}

export function resolveDockerExecutable(): string {
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    const stdDocker = path.join(programFiles, "Docker", "Docker", "resources", "bin", "docker.exe");
    if (fs.existsSync(stdDocker)) {
      return stdDocker;
    }
  }
  return "docker";
}

const DOCKER_CACHE_OK_TTL_MS = 300_000;
const DOCKER_CACHE_FAIL_TTL_MS = 5_000;
const WSL_DOCKER_PROBE_TIMEOUT_MS = 15_000;

let dockerBackendCache: { backend: DockerBackend; expiresAt: number } | null = null;
let dockerBackendInFlight: Promise<DockerBackend> | null = null;

export interface DetectDockerOptions {
  forceRefreshIfFailed?: boolean;
  wslTimeoutMs?: number;
}

export function clearDockerBackendCache(): void {
  dockerBackendCache = null;
}

async function probeWslDistroDocker(
  distro: string,
  signal: AbortSignal,
  timeoutMs: number
): Promise<DockerBackend> {
  try {
    await execFileAsync(
      "wsl.exe",
      ["-d", distro, "--exec", "docker", "info", "--format", "{{.ServerVersion}}"],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 64 * 1024,
        signal
      }
    );
    return { available: true, mode: "wsl", wslDistro: distro };
  } catch (err) {
    if (signal.aborted) {
      throw err;
    }
    const errText = `${(err as { stderr?: string })?.stderr ?? ""} ${(err as Error)?.message ?? ""}`;
    if (!/permission denied|got permission denied|cannot connect/i.test(errText)) {
      throw err;
    }
    // Fall back to non-interactive sudo -n only when direct docker hit a permission/socket error
    await execFileAsync(
      "wsl.exe",
      ["-d", distro, "--exec", "sudo", "-n", "docker", "info", "--format", "{{.ServerVersion}}"],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 64 * 1024,
        signal
      }
    );
    return { available: true, mode: "wsl", wslDistro: distro, wslSudo: true };
  }
}

async function isDockerInstalledInWsl(distros: string[]): Promise<boolean> {
  if (process.platform !== "win32" || distros.length === 0) {
    return false;
  }
  const primary = distros[0]!;
  try {
    const { stdout } = await execFileAsync(
      "wsl.exe",
      ["-d", primary, "--exec", "which", "docker"],
      {
        timeout: 3_000,
        windowsHide: true,
        maxBuffer: 16 * 1024
      }
    );
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function isDockerInstalledOnHost(wslDistros: string[] = []): Promise<boolean> {
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    const desktopCandidates = [
      path.join(programFiles, "Docker", "Docker", "Docker Desktop.exe"),
      path.join(programFiles, "Docker", "Docker", "resources", "bin", "docker.exe"),
      path.join(localAppData, "Programs", "Docker", "Docker", "Docker Desktop.exe")
    ];
    if (desktopCandidates.some((p) => fs.existsSync(p))) {
      return true;
    }
  }
  const probe = await probeExecutable(resolveDockerExecutable(), ["--version"], 2000);
  if (probe.available) {
    return true;
  }
  return isDockerInstalledInWsl(wslDistros);
}

async function detectDockerBackendUncached(wslTimeoutMs = WSL_DOCKER_PROBE_TIMEOUT_MS): Promise<DockerBackend> {
  // Discover WSL distros BEFORE spawning the native docker probe so Promise.any()
  // attaches rejection handlers synchronously (avoids unhandled ENOENT rejections).
  const distros = process.platform === "win32" ? await discoverWslDistros() : [];
  const dockerExe = resolveDockerExecutable();
  const controller = new AbortController();
  const probes: Array<Promise<DockerBackend>> = [
    execFileAsync(dockerExe, ["info", "--format", "{{.ServerVersion}}"], {
      timeout: 3000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
      signal: controller.signal
    }).then(() => ({ available: true, mode: "native" as const }))
  ];

  let wslTimedOut = false;
  // On Windows, probe discovered WSL2 distros sequentially (direct first, sudo -n only on
  // permission error) to handle cold WSL2 startup without doubling load.
  for (const distro of distros.slice(0, 3)) {
    probes.push(
      probeWslDistroDocker(distro, controller.signal, wslTimeoutMs).catch((err) => {
        const e = err as { killed?: boolean; code?: string | number; signal?: string };
        if (e?.killed || e?.signal === "SIGTERM" || e?.code === "ETIMEDOUT") {
          wslTimedOut = true;
        }
        throw err;
      })
    );
  }

  try {
    return await Promise.any(probes);
  } catch {
    return { available: false, mode: "none", ...(wslTimedOut ? { wslTimedOut: true } : {}) };
  } finally {
    controller.abort();
  }
}

export async function detectDockerBackend(options?: DetectDockerOptions): Promise<DockerBackend> {
  const now = Date.now();
  if (dockerBackendCache && now < dockerBackendCache.expiresAt) {
    if (dockerBackendCache.backend.available || !options?.forceRefreshIfFailed) {
      return dockerBackendCache.backend;
    }
  }
  if (dockerBackendInFlight && !options?.forceRefreshIfFailed) {
    return dockerBackendInFlight;
  }
  const wslTimeoutMs = options?.wslTimeoutMs ?? WSL_DOCKER_PROBE_TIMEOUT_MS;
  const promise = detectDockerBackendUncached(wslTimeoutMs).then((backend) => {
    // Never negatively cache transient WSL2 timeouts so subsequent calls can immediately succeed
    if (backend.available) {
      dockerBackendCache = {
        backend,
        expiresAt: Date.now() + DOCKER_CACHE_OK_TTL_MS
      };
    } else if (!backend.wslTimedOut) {
      dockerBackendCache = {
        backend,
        expiresAt: Date.now() + DOCKER_CACHE_FAIL_TTL_MS
      };
    } else {
      dockerBackendCache = null;
    }
    return backend;
  });
  dockerBackendInFlight = promise;
  try {
    return await promise;
  } finally {
    if (dockerBackendInFlight === promise) {
      dockerBackendInFlight = null;
    }
  }
}

export async function isDockerDaemonAvailable(): Promise<boolean> {
  let backend = await detectDockerBackend({ forceRefreshIfFailed: true, wslTimeoutMs: 15_000 });
  if (!backend.available && backend.wslTimedOut) {
    backend = await detectDockerBackend({ forceRefreshIfFailed: true, wslTimeoutMs: 15_000 });
  }
  return backend.available;
}

export async function detectHostCapabilities(workspaceRoot: string): Promise<HostCapabilities> {
  const astGrepExe = resolveAstGrepExecutable(workspaceRoot);
  const cbmExe = resolveCbmExecutable(workspaceRoot);
  const rgExe = resolveRipgrepExecutable(workspaceRoot);
  const uvExe = resolveUvExecutable(workspaceRoot);
  const serenaExe = resolveSerenaExecutable(workspaceRoot);

  const [dockerBackend, rg, ast_grep, codebase_memory_mcp, uv, serena] = await Promise.all([
    detectDockerBackend(),
    probeExecutable(rgExe, ["--version"]),
    probeExecutable(astGrepExe, ["--version"]),
    probeExecutable(cbmExe, ["--version"]),
    probeExecutable(uvExe, ["--version"]),
    probeSerenaExecutable(serenaExe)
  ]);

  let dockerStatus: DockerStatus;
  let dockerDetail: string;
  if (dockerBackend.available) {
    dockerStatus = "ready";
    dockerDetail =
      dockerBackend.mode === "wsl"
        ? `Docker Engine ready via WSL2 (${dockerBackend.wslDistro ?? "default"})`
        : "Docker Engine ready";
  } else if (dockerBackend.wslTimedOut) {
    dockerStatus = "daemon_stopped";
    dockerDetail =
      "WSL2 Docker probe timed out (WSL2 may be warming up or the docker service is stopped). Retry in a few seconds or start the WSL2 docker service.";
  } else {
    const wslDistros = process.platform === "win32" ? await discoverWslDistros() : [];
    if (await isDockerInstalledOnHost(wslDistros)) {
      dockerStatus = "daemon_stopped";
      dockerDetail =
        "Docker CLI / Docker Desktop (or WSL2 Docker) is installed, but the Docker daemon is stopped or timed out. Start Docker Desktop or the WSL2 docker service to enable Linux containers.";
    } else {
      dockerStatus = "not_installed";
      dockerDetail = "Docker is not installed on this host (native runtime is active).";
    }
  }

  return {
    runtimes: {
      native: true,
      docker: dockerBackend.available,
      docker_status: dockerStatus,
      docker_detail: dockerDetail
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
