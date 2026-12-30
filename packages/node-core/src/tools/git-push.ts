import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ERROR_CODES, GatewayError, type LocalToolPolicy } from "@allincode/shared";
import { resolveJailedPath, toWorkspaceRelativePosix } from "../security/workspace.js";
import { sha256HexSync } from "./fs-tools.js";

const execFileAsync = promisify(execFile);

const SAFE_REMOTE_REGEX = /^[a-zA-Z0-9._-]+$/;
const SAFE_BRANCH_REGEX = /^[a-zA-Z0-9._/-]+$/;

export interface GitPushInput {
  project_dir?: string;
  remote?: string;
  branch?: string;
  dry_run?: boolean;
  allow_force?: boolean;
  request_id: string;
}

export interface GitPushResult {
  ok: boolean;
  project_dir: string;
  remote: string;
  branch: string | null;
  dry_run: boolean;
  forced: boolean;
  exit_code: number;
  output: string;
  replayed: boolean;
}

export interface GitPushIdempotencyEntry {
  argsSha256: string;
  result: GitPushResult;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    const val = record[key];
    if (val === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${JSON.stringify(val)}`);
  }
  return `{${pairs.join(",")}}`;
}

/**
 * Redacts embedded credentials and common PAT/Bearer token patterns from git output
 * before returning anything across MCP.
 */
export function sanitizeGitOutput(raw: string): string {
  return raw
    .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1***@")
    .replace(/\b(ghp_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,})\b/g, "***REDACTED***")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***REDACTED***")
    .trim()
    .slice(0, 4000);
}

/**
 * Host-gated `git_push` supervisor tool.
 * Disabled by default (`local_tool_policies.git_push`: `enabled=false, ai_locked=true`).
 * Never runs inside project containers (Zero-Credential Container Policy).
 */
export async function gitPushSafe(options: {
  workspaceRoot: string;
  policies: readonly LocalToolPolicy[];
  input: GitPushInput;
  idempotencyCache: Map<string, GitPushIdempotencyEntry>;
}): Promise<GitPushResult> {
  const { workspaceRoot, policies, input, idempotencyCache } = options;

  // 1. Strict policy gate: must be explicitly enabled by the user
  const gitPushPolicy = policies.find((p) => p.tool_key === "git_push");
  if (!gitPushPolicy || !gitPushPolicy.enabled) {
    throw new GatewayError(
      ERROR_CODES.TOOL_DISABLED_BY_POLICY,
      "git_push is disabled by local_tool_policies. Explicitly enable it in /admin -> Local Tools before pushing."
    );
  }

  if (!input.request_id || input.request_id.trim().length === 0) {
    throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "git_push requires a non-empty request_id.");
  }

  // 2. Jail project_dir and confirm it is a git repository
  const targetDir = resolveJailedPath(workspaceRoot, input.project_dir ?? ".", { allowRoot: true });
  if (!fs.existsSync(path.join(targetDir, ".git"))) {
    throw new GatewayError(
      ERROR_CODES.INVALID_PARAMS,
      `Directory '${input.project_dir ?? "."}' is not a git repository (.git not found).`
    );
  }
  const relProjectDir = toWorkspaceRelativePosix(workspaceRoot, targetDir) || ".";

  // 3. Validate remote and branch names (block flag injection)
  const remote = (input.remote ?? "origin").trim();
  if (!SAFE_REMOTE_REGEX.test(remote) || remote.startsWith("-")) {
    throw new GatewayError(ERROR_CODES.INVALID_PARAMS, `Invalid git remote name '${remote}'.`);
  }

  const branch = input.branch?.trim() ? input.branch.trim() : null;
  if (branch !== null && (!SAFE_BRANCH_REGEX.test(branch) || branch.startsWith("-") || branch.includes(".."))) {
    throw new GatewayError(ERROR_CODES.INVALID_PARAMS, `Invalid git branch name '${branch}'.`);
  }

  const dryRun = input.dry_run === true;
  const allowForce = input.allow_force === true;

  // 4. Request-ID idempotency enforcement
  const scopeKey = `git_push:${input.request_id}`;
  const argsSha256 = sha256HexSync(
    canonicalJson({
      project_dir: relProjectDir,
      remote,
      branch,
      dry_run: dryRun,
      allow_force: allowForce
    })
  );

  const existing = idempotencyCache.get(scopeKey);
  if (existing) {
    if (existing.argsSha256 !== argsSha256) {
      throw new GatewayError(
        ERROR_CODES.IDEMPOTENCY_CONFLICT,
        `request_id '${input.request_id}' was already used for git_push with different arguments.`
      );
    }
    return { ...existing.result, replayed: true };
  }

  const args = ["push"];
  if (dryRun) {
    args.push("--dry-run");
  }
  if (allowForce) {
    args.push("--force");
  }
  args.push(remote);
  if (branch !== null) {
    args.push(branch);
  }

  let exitCode = 0;
  let combinedOutput = "";
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd: targetDir,
      timeout: 60_000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024
    });
    combinedOutput = sanitizeGitOutput(`${stdout}\n${stderr}`);
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    exitCode = typeof e.code === "number" ? e.code : 1;
    combinedOutput = sanitizeGitOutput(`${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.stdout || e.stderr ? "" : (e.message ?? "")}`);
  }

  const result: GitPushResult = {
    ok: exitCode === 0,
    project_dir: relProjectDir,
    remote,
    branch,
    dry_run: dryRun,
    forced: allowForce,
    exit_code: exitCode,
    output: combinedOutput,
    replayed: false
  };

  idempotencyCache.set(scopeKey, { argsSha256, result });
  return result;
}
