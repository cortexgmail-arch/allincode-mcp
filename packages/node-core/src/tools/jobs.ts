import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ERROR_CODES, GatewayError } from "@allincode/shared";
import { assertMountSafe } from "../runtime/docker-runtime.js";
import { detectDockerBackend, resolveDockerExecutable, type DockerBackend } from "../runtime/env-detect.js";
import { resolveJailedPath, toWorkspaceRelativePosix } from "../security/workspace.js";
import { sha256HexSync } from "./fs-tools.js";
import { stripAnsi } from "./verify.js";

export const MAX_JOB_LOG_BYTES = 4 * 1024 * 1024;
export const MAX_CONCURRENT_JOBS = 8;
export const MAX_JOB_HISTORY = 200;
export const MAX_JOB_TIMEOUT_SECONDS = 1800;
const TRUNCATION_MARKER = "\n[...LOG TRUNCATED AT 4 MB...]\n";

export type JobStatus = "running" | "completed" | "failed" | "stopped" | "timed_out";

interface InternalJobRecord {
  jobId: string;
  requestId: string;
  command: string;
  projectDir: string;
  status: JobStatus;
  pid: number | null;
  exitCode: number | null;
  logPath: string;
  totalBytes: number;
  truncated: boolean;
  timedOut: boolean;
  startedAt: number;
  endedAt: number | null;
  child: ChildProcess | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  exitPromise: Promise<void>;
  waiters: Set<() => void>;
  dockerBackend?: DockerBackend;
  containerName?: string;
}

export interface JobRunInput {
  command?: string | undefined;
  commands?: string[] | undefined;
  stop_on_error?: boolean | undefined;
  project_dir?: string | undefined;
  wait_seconds?: number | undefined;
  timeout_seconds?: number | undefined;
  request_id: string;
  queue_if_offline?: boolean | undefined;
  ttl_hours?: number | undefined;
  runtime?: "native" | "docker" | undefined;
  image?: string | undefined;
  cpu_cores?: number | undefined;
  memory_mb?: number | undefined;
  network_mode?: "none" | "bridge" | "host" | undefined;
  strip_ansi?: boolean | undefined;
}

export interface JobRunResult {
  job_id: string;
  status: JobStatus;
  pid?: number | null;
  exit_code?: number | null;
  output?: string;
  next_offset: number;
  total_bytes: number;
  eof: boolean;
  duration_ms: number;
  timed_out?: boolean;
  replayed?: boolean;
}

export interface JobLogsResult {
  job_id: string;
  status: JobStatus;
  exit_code: number | null;
  offset: number;
  next_offset: number;
  total_bytes: number;
  eof: boolean;
  truncated: boolean;
  chunk: string;
}

export interface JobStopResult {
  job_id: string;
  status: JobStatus;
  pid: number | null;
  exit_code: number | null;
  stopped: boolean;
  already_finished?: boolean;
}

export interface JobListEntry {
  job_id: string;
  status: JobStatus;
  pid: number | null;
  exit_code: number | null;
  project_dir: string;
  command_preview: string;
  started_at: number;
  duration_ms: number;
  total_bytes: number;
  timed_out?: boolean;
}

export interface JobListResult {
  jobs: JobListEntry[];
  running_count: number;
  total_count: number;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const val = record[key];
    if (val === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(val)}`);
  }
  return `{${pairs.join(",")}}`;
}

function toWslMountPath(winOrPosixPath: string): string {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(winOrPosixPath);
  if (!m) return winOrPosixPath;
  const drive = m[1]!.toLowerCase();
  const rest = m[2]!.replace(/\\/g, "/");
  return `/mnt/${drive}/${rest}`;
}

function getDockerInvocation(
  backend: DockerBackend,
  jailedCwd: string,
  input: JobRunInput,
  command: string,
  containerName: string
): { file: string; args: string[]; detached: boolean } {
  assertMountSafe(path.resolve(jailedCwd));
  const mountPath = backend.mode === "wsl" ? toWslMountPath(jailedCwd) : path.resolve(jailedCwd);
  const cpuCores = Math.min(Math.max(0.25, input.cpu_cores ?? 1), 16);
  const memoryMb = Math.min(Math.max(64, Math.trunc(input.memory_mb ?? 256)), 16384);
  const networkMode = input.network_mode ?? "none";
  const image = (input.image ?? "python:3.12-slim").trim();

  const dockerArgs = [
    "run",
    "--rm",
    "--init",
    "--name",
    containerName,
    "--user",
    "1000:1000",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    `--cpus=${cpuCores}`,
    `--memory=${memoryMb}m`,
    `--memory-swap=${memoryMb}m`,
    "--pids-limit=128",
    `--network=${networkMode}`,
    "-e",
    "PYTHONUNBUFFERED=1",
    "-e",
    "PYTHONIOENCODING=utf-8",
    "-e",
    "NO_COLOR=1",
    "-e",
    "FORCE_COLOR=0",
    "-v",
    `${mountPath}:/workspace:rw`,
    "-w",
    "/workspace",
    image,
    "sh",
    "-lc",
    command
  ];

  if (backend.mode === "wsl") {
    const wslArgs: string[] = [];
    if (backend.wslDistro) {
      wslArgs.push("-d", backend.wslDistro);
    }
    // Use --exec (direct execvp) instead of -- so WSL2's host login shell NEVER
    // evaluates $?, $VAR, or $(...) before the command enters the container.
    wslArgs.push("--exec");
    if (backend.wslSudo) {
      wslArgs.push("sudo", "-n");
    }
    wslArgs.push("docker", ...dockerArgs);
    return { file: "wsl.exe", args: wslArgs, detached: false };
  }

  return { file: resolveDockerExecutable(), args: dockerArgs, detached: process.platform !== "win32" };
}

function removeDockerContainerSync(backend: DockerBackend | undefined, containerName: string | undefined): void {
  if (!backend || !containerName) {
    return;
  }
  try {
    if (backend.mode === "wsl") {
      const wslArgs: string[] = [];
      if (backend.wslDistro) wslArgs.push("-d", backend.wslDistro);
      wslArgs.push("--exec");
      if (backend.wslSudo) wslArgs.push("sudo", "-n");
      wslArgs.push("docker", "rm", "-f", containerName);
      spawnSync("wsl.exe", wslArgs, { windowsHide: true, stdio: "ignore", timeout: 5000 });
    } else {
      spawnSync(resolveDockerExecutable(), ["rm", "-f", containerName], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000
      });
    }
  } catch {
    // Best-effort cleanup (container may already have exited via --rm)
  }
}

export function buildJobArgsHashInput(
  command: string,
  relProjectDir: string,
  timeoutSeconds: number,
  input: JobRunInput
): Record<string, unknown> {
  return {
    command,
    ...(input.commands !== undefined ? { commands: input.commands } : {}),
    ...(input.stop_on_error !== undefined ? { stop_on_error: input.stop_on_error } : {}),
    project_dir: relProjectDir,
    timeout_seconds: timeoutSeconds,
    runtime: input.runtime ?? "native",
    image: input.runtime === "docker" ? (input.image ?? "python:3.12-slim").trim() : null,
    cpu_cores: input.runtime === "docker" ? (input.cpu_cores ?? 1) : null,
    memory_mb: input.runtime === "docker" ? Math.trunc(input.memory_mb ?? 256) : null,
    network_mode: input.runtime === "docker" ? (input.network_mode ?? "none") : null
  };
}

export interface DetectedWindowsShell {
  file: "pwsh.exe" | "powershell.exe";
  variant: "pwsh-7" | "windows-powershell-5.1";
  commandSeparator: "&&" | ";";
}

let cachedWindowsShell: DetectedWindowsShell | null = null;

export function detectWindowsShell(): DetectedWindowsShell {
  if (cachedWindowsShell) {
    return cachedWindowsShell;
  }
  try {
    const probe = spawnSync("pwsh.exe", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 2000
    });
    if (probe.status === 0 && !probe.error) {
      cachedWindowsShell = {
        file: "pwsh.exe",
        variant: "pwsh-7",
        commandSeparator: "&&"
      };
      return cachedWindowsShell;
    }
  } catch {
    // Fall back to Windows PowerShell 5.1
  }
  cachedWindowsShell = {
    file: "powershell.exe",
    variant: "windows-powershell-5.1",
    commandSeparator: ";"
  };
  return cachedWindowsShell;
}

export function composeJobCommand(
  input: Pick<JobRunInput, "command" | "commands" | "stop_on_error" | "runtime">
): { effectiveCommand: string; displayCommand: string } {
  const trimmedCommands = (input.commands ?? [])
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  const singleCommand = (input.command ?? "").trim();

  if (trimmedCommands.length === 0 && singleCommand.length === 0) {
    throw new GatewayError(
      ERROR_CODES.INVALID_PARAMS,
      "job_run requires a non-empty 'command' or 'commands' array."
    );
  }

  if (trimmedCommands.length === 0) {
    return { effectiveCommand: singleCommand, displayCommand: singleCommand };
  }

  const allSteps = singleCommand.length > 0 ? [singleCommand, ...trimmedCommands] : trimmedCommands;
  const stopOnError = input.stop_on_error !== false;
  const isPosixTarget = input.runtime === "docker" || process.platform !== "win32";

  if (isPosixTarget) {
    const effective = stopOnError ? `set -e\n${allSteps.join("\n")}` : allSteps.join("\n");
    return { effectiveCommand: effective, displayCommand: allSteps.join(" && ") };
  }

  if (!stopOnError) {
    return { effectiveCommand: allSteps.join("\n"), displayCommand: allSteps.join("; ") };
  }

  const winSteps = allSteps.map(
    (step) =>
      `$global:LASTEXITCODE = 0\n${step}\nif ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`
  );
  const effective = `$ErrorActionPreference = 'Stop'\n${winSteps.join("\n")}`;
  return { effectiveCommand: effective, displayCommand: allSteps.join(" && ") };
}

function getShellInvocation(command: string): { file: string; args: string[]; detached: boolean } {
  if (process.platform === "win32") {
    const winShell = detectWindowsShell();
    // Force UTF-8 output encoding in Windows PowerShell so non-ASCII text
    // (Persian, Arabic, CJK) and 4-byte emojis are never corrupted to '?'.
    const utf8Prefix =
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ";
    return {
      file: winShell.file,
      args: ["-NoProfile", "-NonInteractive", "-Command", `${utf8Prefix}${command}`],
      detached: false
    };
  }
  return {
    file: "bash",
    args: ["-lc", command],
    detached: true
  };
}

function killProcessTreeSync(child: ChildProcess | null, pid: number | null): void {
  if (pid === null) {
    return;
  }
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 5000
      });
    } catch {
      // Fallback below
    }
    try {
      child?.kill("SIGKILL");
    } catch {
      // Process already exited
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child?.kill("SIGKILL");
    } catch {
      // Process already exited
    }
  }
}

/**
 * Detects UTF-16LE encoded process output (common with native Windows CLI tools
 * such as `wsl.exe`) and converts it to UTF-8 so job logs never contain `\u0000`
 * null-byte artifacts. Pure UTF-8 chunks take an O(n) zero-copy fast path.
 */
function isLikelyUtf16Le(buf: Buffer): boolean {
  if (buf.byteLength < 2) {
    return false;
  }
  // Explicit UTF-16LE BOM (FF FE)
  if (buf[0] === 0xff && buf[1] === 0xfe) {
    return true;
  }
  // Single UTF-16LE ASCII/whitespace code unit flush (e.g. "\r\0" or "\n\0")
  if (buf.byteLength === 2) {
    const lo = buf[0]!;
    const hi = buf[1]!;
    return hi === 0x00 && (lo === 0x09 || lo === 0x0a || lo === 0x0d || (lo >= 0x20 && lo <= 0x7e));
  }
  if (buf.byteLength < 4) {
    return false;
  }
  // BOM-less UTF-16LE output from native Windows CLI tools (e.g. wsl.exe) starts
  // with a UTF-16LE code unit (non-zero low byte, zero high byte for ASCII/Latin).
  // Mixed buffers with an ASCII prefix followed by UTF-16LE fragments will fail this
  // check and fall through to stripNullBytes().
  if (buf[0] === 0x00 || buf[1] !== 0x00) {
    return false;
  }
  const sampleLen = Math.min(buf.byteLength, 512) & ~1;
  const pairs = sampleLen / 2;
  let oddZeros = 0;
  let evenZeros = 0;
  for (let i = 0; i < sampleLen; i += 2) {
    if (buf[i] === 0x00) evenZeros++;
    if (buf[i + 1] === 0x00) oddZeros++;
  }
  return oddZeros / pairs >= 0.75 && evenZeros / pairs <= 0.05;
}

function stripNullBytes(buf: Buffer): Buffer {
  if (buf.indexOf(0x00) === -1) {
    return buf;
  }
  const out = Buffer.allocUnsafe(buf.byteLength);
  let writeIdx = 0;
  for (let i = 0; i < buf.byteLength; i++) {
    const b = buf[i]!;
    if (b !== 0x00) {
      out[writeIdx++] = b;
    }
  }
  return out.subarray(0, writeIdx);
}

export function normalizeJobOutputChunk(chunk: Buffer): Buffer {
  if (chunk.byteLength === 0 || chunk.indexOf(0x00) === -1) {
    return chunk;
  }
  if (!isLikelyUtf16Le(chunk)) {
    // Mixed ASCII + embedded UTF-16LE fragments (e.g. PowerShell interpolating wsl.exe output):
    // strip stray 0x00 null bytes so job logs never contain \u0000 artifacts.
    return stripNullBytes(chunk);
  }
  const startOffset = chunk[0] === 0xff && chunk[1] === 0xfe ? 2 : 0;
  const usableLen = (chunk.byteLength - startOffset) & ~1;
  if (usableLen <= 0) {
    return Buffer.alloc(0);
  }
  const decoded = chunk
    .subarray(startOffset, startOffset + usableLen)
    .toString("utf16le")
    .replace(/^\uFEFF/, "")
    .replace(/\u0000/g, "");
  return Buffer.from(decoded, "utf8");
}

function createStreamChunkNormalizer(): (chunk: Buffer) => Buffer {
  let pendingByte: Buffer | null = null;
  return (raw: Buffer): Buffer => {
    const buf = pendingByte ? Buffer.concat([pendingByte, raw]) : raw;
    pendingByte = null;
    if (buf.byteLength === 0 || buf.indexOf(0x00) === -1) {
      return buf;
    }
    if (!isLikelyUtf16Le(buf)) {
      return stripNullBytes(buf);
    }
    const startOffset = buf[0] === 0xff && buf[1] === 0xfe ? 2 : 0;
    const bodyLen = buf.byteLength - startOffset;
    if (bodyLen % 2 === 1) {
      pendingByte = Buffer.from([buf[buf.byteLength - 1]!]);
    }
    const usableLen = bodyLen & ~1;
    if (usableLen <= 0) {
      return Buffer.alloc(0);
    }
    const decoded = buf
      .subarray(startOffset, startOffset + usableLen)
      .toString("utf16le")
      .replace(/^\uFEFF/, "")
      .replace(/\u0000/g, "");
    return Buffer.from(decoded, "utf8");
  };
}

/**
 * Slices a buffer without splitting a trailing multi-byte UTF-8 sequence
 * when more bytes remain to be read.
 */
export function safeUtf8SliceLength(buf: Buffer, hasMoreBytes: boolean): number {
  if (!hasMoreBytes || buf.byteLength === 0) {
    return buf.byteLength;
  }
  // Walk back over continuation bytes (10xxxxxx) at the end of the chunk
  let idx = buf.byteLength - 1;
  let contCount = 0;
  while (idx >= 0 && (buf[idx]! & 0xc0) === 0x80 && contCount < 3) {
    idx--;
    contCount++;
  }
  if (idx < 0) {
    return buf.byteLength;
  }
  const lead = buf[idx]!;
  let expectedLen = 1;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;

  const actualLen = buf.byteLength - idx;
  if (actualLen < expectedLen) {
    return idx;
  }
  return buf.byteLength;
}

function readLogChunk(
  logPath: string,
  offset: number,
  maxBytes: number,
  totalBytes: number
): { chunk: string; nextOffset: number; safeOffset: number } {
  const safeOffset = Math.min(Math.max(0, Math.trunc(offset)), totalBytes);
  if (safeOffset >= totalBytes || !fs.existsSync(logPath)) {
    return { chunk: "", nextOffset: safeOffset, safeOffset };
  }
  const toRead = Math.min(maxBytes, totalBytes - safeOffset);
  const fd = fs.openSync(logPath, "r");
  try {
    const buf = Buffer.alloc(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, safeOffset);
    const slice = buf.subarray(0, bytesRead);
    const hasMore = safeOffset + bytesRead < totalBytes;
    const safeLen = safeUtf8SliceLength(slice, hasMore);
    return {
      chunk: slice.subarray(0, safeLen).toString("utf8"),
      nextOffset: safeOffset + safeLen,
      safeOffset
    };
  } finally {
    fs.closeSync(fd);
  }
}

export class JobManager {
  private readonly jobs = new Map<string, InternalJobRecord>();
  private readonly idempotency = new Map<string, { argsSha256: string; jobId: string }>();
  private readonly logDir: string;

  constructor(logDir?: string) {
    this.logDir = logDir ?? path.join(os.tmpdir(), `allincode-node-core-jobs-${process.pid}`);
    fs.mkdirSync(this.logDir, { recursive: true });
  }

  public async runJob(workspaceRoot: string, input: JobRunInput): Promise<JobRunResult> {
    const { effectiveCommand: command, displayCommand } = composeJobCommand(input);
    if (!input.request_id || input.request_id.trim().length === 0) {
      throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "job_run requires a non-empty request_id.");
    }

    const jailedCwd = resolveJailedPath(workspaceRoot, input.project_dir ?? ".", { allowRoot: true });
    if (!fs.existsSync(jailedCwd) || !fs.statSync(jailedCwd).isDirectory()) {
      throw new GatewayError(
        ERROR_CODES.INVALID_PARAMS,
        `project_dir '${input.project_dir ?? "."}' is not an existing directory.`
      );
    }
    const relProjectDir = toWorkspaceRelativePosix(workspaceRoot, jailedCwd) || ".";

    const waitSeconds = Math.min(Math.max(0, input.wait_seconds ?? 5), 15);
    const timeoutSeconds = Math.min(
      Math.max(1, input.timeout_seconds ?? 120),
      MAX_JOB_TIMEOUT_SECONDS
    );
    const scopeKey = `job_run:${input.request_id}`;
    const argsSha256 = sha256HexSync(
      canonicalJson(buildJobArgsHashInput(command, relProjectDir, timeoutSeconds, input))
    );

    const existingIdem = this.idempotency.get(scopeKey);
    if (existingIdem) {
      if (existingIdem.argsSha256 !== argsSha256) {
        throw new GatewayError(
          ERROR_CODES.IDEMPOTENCY_CONFLICT,
          `request_id '${input.request_id}' was already used for job_run with different arguments.`
        );
      }
      const existingJob = this.jobs.get(existingIdem.jobId)!;
      return this.buildRunSnapshot(existingJob, true, input.strip_ansi !== false);
    }

    let runningCount = 0;
    for (const job of this.jobs.values()) {
      if (job.status === "running") {
        runningCount++;
      }
    }
    if (runningCount >= MAX_CONCURRENT_JOBS) {
      throw new GatewayError(
        ERROR_CODES.INVALID_PARAMS,
        `Concurrency limit reached (${MAX_CONCURRENT_JOBS} running jobs). Wait for a job to finish or call job_stop.`
      );
    }

    const jobId = `job_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const logPath = path.join(this.logDir, `${jobId}.log`);
    fs.writeFileSync(logPath, Buffer.alloc(0));

    let shell: { file: string; args: string[]; detached: boolean };
    let dockerBackend: DockerBackend | undefined;
    let containerName: string | undefined;
    if (input.runtime === "docker") {
      dockerBackend = await detectDockerBackend({ forceRefreshIfFailed: true, wslTimeoutMs: 15_000 });
      if (!dockerBackend.available && dockerBackend.wslTimedOut) {
        // First probe wakes a cold/idle WSL2 VM; retry once immediately so the warm VM responds.
        dockerBackend = await detectDockerBackend({ forceRefreshIfFailed: true, wslTimeoutMs: 15_000 });
      }
      if (!dockerBackend.available) {
        throw new GatewayError(
          ERROR_CODES.INVALID_PARAMS,
          "Docker daemon is not available on host or WSL2. Use runtime='native' or start Docker."
        );
      }
      containerName = `allincode-job-${jobId.replace(/[^a-zA-Z0-9_.-]/g, "")}`;
      shell = getDockerInvocation(dockerBackend, jailedCwd, input, command, containerName);
    } else {
      shell = getShellInvocation(command);
    }
    const startedAt = Date.now();

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONUNBUFFERED: "1",
      PYTHONIOENCODING: "utf-8",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      TERM: "dumb"
    };

    const child = spawn(shell.file, shell.args, {
      cwd: jailedCwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: shell.detached
    });

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const record: InternalJobRecord = {
      jobId,
      requestId: input.request_id,
      command: displayCommand,
      projectDir: relProjectDir,
      status: "running",
      pid: child.pid ?? null,
      exitCode: null,
      logPath,
      totalBytes: 0,
      truncated: false,
      timedOut: false,
      startedAt,
      endedAt: null,
      child,
      timeoutTimer: null,
      exitPromise,
      waiters: new Set(),
      ...(dockerBackend ? { dockerBackend } : {}),
      ...(containerName ? { containerName } : {})
    };

    const notifyWaiters = (): void => {
      if (record.waiters.size === 0) return;
      const callbacks = Array.from(record.waiters);
      record.waiters.clear();
      for (const wake of callbacks) {
        wake();
      }
    };

    const markerBuf = Buffer.from(TRUNCATION_MARKER, "utf8");
    const maxBodyBytes = MAX_JOB_LOG_BYTES - markerBuf.byteLength;
    const appendChunk = (chunk: Buffer, allowAfterTermination = false): void => {
      if (record.truncated || chunk.byteLength === 0) {
        return;
      }
      if (!allowAfterTermination && (record.timedOut || record.status === "stopped")) {
        return;
      }
      const remainingBody = maxBodyBytes - record.totalBytes;
      if (chunk.byteLength <= remainingBody) {
        fs.appendFileSync(record.logPath, chunk);
        record.totalBytes += chunk.byteLength;
      } else {
        const keep = Math.max(0, remainingBody);
        if (keep > 0) {
          const safeLen = safeUtf8SliceLength(chunk.subarray(0, keep), true);
          if (safeLen > 0) {
            fs.appendFileSync(record.logPath, chunk.subarray(0, safeLen));
            record.totalBytes += safeLen;
          }
        }
        fs.appendFileSync(record.logPath, markerBuf);
        record.totalBytes += markerBuf.byteLength;
        record.truncated = true;
      }
      notifyWaiters();
    };

    const normalizeStdout = createStreamChunkNormalizer();
    const normalizeStderr = createStreamChunkNormalizer();
    child.stdout?.on("data", (data: Buffer | string) => {
      if (record.timedOut || record.status === "stopped") return;
      const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
      appendChunk(normalizeStdout(raw));
    });
    child.stderr?.on("data", (data: Buffer | string) => {
      if (record.timedOut || record.status === "stopped") return;
      const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
      appendChunk(normalizeStderr(raw));
    });

    const finalize = (exitCode: number | null): void => {
      if (record.timeoutTimer) {
        clearTimeout(record.timeoutTimer);
        record.timeoutTimer = null;
      }
      if (record.endedAt === null) {
        record.endedAt = Date.now();
        record.exitCode = exitCode;
        if (record.status === "running") {
          record.status = record.timedOut
            ? "timed_out"
            : exitCode === 0
              ? "completed"
              : "failed";
        }
      }
      record.child = null;
      notifyWaiters();
      resolveExit();
    };

    child.once("error", (err) => {
      appendChunk(Buffer.from(`\n[spawn error] ${err.message}\n`, "utf8"), true);
      finalize(-1);
    });
    child.once("close", (code) => {
      finalize(code);
    });

    record.timeoutTimer = setTimeout(() => {
      if (record.status === "running") {
        record.timedOut = true;
        record.status = "timed_out";
        child.stdout?.removeAllListeners("data");
        child.stderr?.removeAllListeners("data");
        appendChunk(Buffer.from(`\n[job timed out after ${timeoutSeconds}s]\n`, "utf8"), true);
        killProcessTreeSync(record.child, record.pid);
        removeDockerContainerSync(record.dockerBackend, record.containerName);
      }
    }, timeoutSeconds * 1000);

    this.pruneHistory();
    this.jobs.set(jobId, record);
    this.idempotency.set(scopeKey, { argsSha256, jobId });

    const effectiveWaitSeconds = runningCount >= 2 ? Math.min(waitSeconds, 1) : waitSeconds;
    if (effectiveWaitSeconds > 0) {
      let waitTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        record.exitPromise,
        new Promise<void>((resolve) => {
          waitTimer = setTimeout(resolve, effectiveWaitSeconds * 1000);
        })
      ]);
      if (waitTimer) {
        clearTimeout(waitTimer);
      }
    }

    return this.buildRunSnapshot(record, false, input.strip_ansi !== false);
  }

  private buildRunSnapshot(
    record: InternalJobRecord,
    replayed: boolean,
    shouldStripAnsi = true
  ): JobRunResult {
    const durationMs = (record.endedAt ?? Date.now()) - record.startedAt;
    if (record.status === "running") {
      return {
        job_id: record.jobId,
        status: "running",
        pid: record.pid,
        next_offset: 0,
        total_bytes: record.totalBytes,
        eof: false,
        duration_ms: durationMs,
        ...(replayed ? { replayed: true } : {})
      };
    }

    const previewLimit = 32 * 1024;
    const { chunk, nextOffset } = readLogChunk(record.logPath, 0, previewLimit, record.totalBytes);
    const output = shouldStripAnsi ? stripAnsi(chunk) : chunk;
    return {
      job_id: record.jobId,
      status: record.status,
      exit_code: record.exitCode,
      output,
      next_offset: nextOffset,
      total_bytes: record.totalBytes,
      eof: nextOffset >= record.totalBytes,
      duration_ms: durationMs,
      ...(record.timedOut ? { timed_out: true } : {}),
      ...(replayed ? { replayed: true } : {})
    };
  }

  public async readLogs(input: {
    job_id: string;
    offset?: number;
    limit_kb?: number;
    strip_ansi?: boolean;
    wait_seconds?: number;
  }): Promise<JobLogsResult> {
    const record = this.jobs.get(input.job_id);
    if (!record) {
      throw new GatewayError(ERROR_CODES.INVALID_PARAMS, `Unknown job_id '${input.job_id}'.`);
    }
    const waitSeconds = Math.min(Math.max(0, input.wait_seconds ?? 0), 15);
    const requestedOffset = Math.max(0, Math.trunc(input.offset ?? 0));
    if (waitSeconds > 0 && record.status === "running" && requestedOffset >= record.totalBytes) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          record.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, waitSeconds * 1000);
        record.waiters.add(wake);
      });
    }

    const limitKb = Math.min(Math.max(1, Math.trunc(input.limit_kb ?? 32)), 128);
    const maxBytes = limitKb * 1024;
    const { chunk: rawChunk, nextOffset, safeOffset } = readLogChunk(
      record.logPath,
      requestedOffset,
      maxBytes,
      record.totalBytes
    );
    const chunk = input.strip_ansi === false ? rawChunk : stripAnsi(rawChunk);
    const eof = record.status !== "running" && nextOffset >= record.totalBytes;

    return {
      job_id: record.jobId,
      status: record.status,
      exit_code: record.exitCode,
      offset: safeOffset,
      next_offset: nextOffset,
      total_bytes: record.totalBytes,
      eof,
      truncated: record.truncated,
      chunk
    };
  }

  public async stopJob(jobId: string): Promise<JobStopResult> {
    const record = this.jobs.get(jobId);
    if (!record) {
      throw new GatewayError(ERROR_CODES.INVALID_PARAMS, `Unknown job_id '${jobId}'.`);
    }
    const wasRunning = record.status === "running";
    if (wasRunning) {
      record.status = "stopped";
      if (record.timeoutTimer) {
        clearTimeout(record.timeoutTimer);
        record.timeoutTimer = null;
      }
      killProcessTreeSync(record.child, record.pid);
      removeDockerContainerSync(record.dockerBackend, record.containerName);
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        record.exitPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3000);
        })
      ]);
      if (timer) {
        clearTimeout(timer);
      }
      if (record.endedAt === null) {
        record.endedAt = Date.now();
      }
      if (record.waiters.size > 0) {
        const callbacks = Array.from(record.waiters);
        record.waiters.clear();
        for (const wake of callbacks) wake();
      }
    }

    return {
      job_id: record.jobId,
      status: record.status,
      pid: record.pid,
      exit_code: record.exitCode,
      stopped: wasRunning,
      ...(wasRunning ? {} : { already_finished: true })
    };
  }

  public listJobs(input?: {
    status?: "all" | "running" | "finished" | undefined;
    limit?: number | undefined;
  }): JobListResult {
    const filter = input?.status ?? "all";
    const limit = Math.min(Math.max(1, Math.trunc(input?.limit ?? 50)), MAX_JOB_HISTORY);
    const now = Date.now();
    let runningCount = 0;
    const matched: JobListEntry[] = [];

    for (const rec of this.jobs.values()) {
      const isRunning = rec.status === "running";
      if (isRunning) {
        runningCount++;
      }
      if (filter === "running" && !isRunning) continue;
      if (filter === "finished" && isRunning) continue;
      const preview =
        rec.command.length > 120 ? `${rec.command.slice(0, 117)}...` : rec.command;
      matched.push({
        job_id: rec.jobId,
        status: rec.status,
        pid: rec.pid,
        exit_code: rec.exitCode,
        project_dir: rec.projectDir,
        command_preview: preview,
        started_at: rec.startedAt,
        duration_ms: (rec.endedAt ?? now) - rec.startedAt,
        total_bytes: rec.totalBytes,
        ...(rec.timedOut ? { timed_out: true } : {})
      });
    }

    matched.sort((a, b) => b.started_at - a.started_at);
    return {
      jobs: matched.slice(0, limit),
      running_count: runningCount,
      total_count: this.jobs.size
    };
  }

  public disposeAll(): void {
    for (const record of this.jobs.values()) {
      if (record.timeoutTimer) {
        clearTimeout(record.timeoutTimer);
        record.timeoutTimer = null;
      }
      if (record.status === "running") {
        record.status = "stopped";
        killProcessTreeSync(record.child, record.pid);
        removeDockerContainerSync(record.dockerBackend, record.containerName);
      }
    }
    try {
      fs.rmSync(this.logDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }

  private pruneHistory(): void {
    if (this.jobs.size < MAX_JOB_HISTORY) {
      return;
    }
    for (const [id, rec] of this.jobs.entries()) {
      if (this.jobs.size < MAX_JOB_HISTORY) {
        break;
      }
      if (rec.status === "running") {
        continue;
      }
      this.jobs.delete(id);
      this.idempotency.delete(`job_run:${rec.requestId}`);
      try {
        if (fs.existsSync(rec.logPath)) {
          fs.unlinkSync(rec.logPath);
        }
      } catch {
        // Best-effort log cleanup
      }
    }
  }
}
