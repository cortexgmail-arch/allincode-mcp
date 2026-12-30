import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ERROR_CODES, GatewayError } from "@allincode/shared";
import { resolveJailedPath, toWorkspaceRelativePosix } from "../security/workspace.js";

const IGNORED_DIRS = new Set<string>([".git", "node_modules", "dist", ".wrangler", "logs", ".serena"]);
const MAX_READ_FILE_BYTES = 5 * 1024 * 1024;
const MAX_READ_LINES_CAP = 2000;
const MAX_IDEMPOTENCY_ENTRIES = 500;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export interface TreeEntry {
  path: string;
  type: "file" | "dir";
  size_bytes?: number;
}

export interface FsTreeResult {
  root: string;
  entries: TreeEntry[];
  total_entries: number;
  truncated: boolean;
}

export interface FsReadResult {
  path: string;
  content: string;
  eol: "crlf" | "lf";
  sha256: string;
  total_lines: number;
  start_line: number;
  end_line: number;
  size_bytes: number;
  truncated: boolean;
}

export interface FsEditResult {
  ok: true;
  path: string;
  previous_sha256: string | null;
  sha256: string;
  bytes_written: number;
  replayed: boolean;
}

export interface IdempotencyEntry {
  argsSha256: string;
  result: FsEditResult;
  createdAt?: number;
}

function pruneIdempotencyMap<T extends { createdAt?: number }>(
  cache: Map<string, T>,
  now: number = Date.now()
): void {
  for (const [k, v] of cache.entries()) {
    if (v.createdAt !== undefined && now - v.createdAt > IDEMPOTENCY_TTL_MS) {
      cache.delete(k);
    }
  }
  while (cache.size >= MAX_IDEMPOTENCY_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function buildNormalizedLineMap(raw: string): { normalized: string; origOffsets: number[] } {
  let normalized = "";
  const origOffsets: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\r" && raw[i + 1] === "\n") {
      origOffsets.push(i);
      normalized += "\n";
      i++;
    } else {
      origOffsets.push(i);
      normalized += raw[i]!;
    }
  }
  origOffsets.push(raw.length);
  return { normalized, origOffsets };
}

export function sha256HexSync(data: string | Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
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
    const v = record[key];
    if (v === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${pairs.join(",")}}`;
}

export function listFsTree(
  workspaceRoot: string,
  input: { project_dir?: string; max_depth?: number; max_entries?: number } = {}
): FsTreeResult {
  const maxDepth = Math.min(Math.max(1, Math.trunc(input.max_depth ?? 3)), 8);
  const maxEntries = Math.min(Math.max(1, Math.trunc(input.max_entries ?? 200)), 500);
  const targetDir = resolveJailedPath(workspaceRoot, input.project_dir ?? ".", { allowRoot: true });

  const stat = fs.statSync(targetDir);
  if (!stat.isDirectory()) {
    throw new GatewayError(
      ERROR_CODES.INVALID_PARAMS,
      `project_dir '${input.project_dir ?? "."}' is not a directory.`
    );
  }

  const entries: TreeEntry[] = [];
  let truncated = false;

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || truncated) {
      return;
    }

    const dirents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });

    for (const dirent of dirents) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      const resolvedDir = path.resolve(dir);
      const resolvedRoot = path.resolve(workspaceRoot);
      const isWorkspaceRootChild =
        process.platform === "win32"
          ? resolvedDir.toLowerCase() === resolvedRoot.toLowerCase()
          : resolvedDir === resolvedRoot;
      if (dirent.isDirectory() && (IGNORED_DIRS.has(dirent.name) || (isWorkspaceRootChild && dirent.name === "tools"))) {
        continue;
      }
      if (dirent.isFile() && dirent.name.toLowerCase().endsWith(".local.json")) {
        continue;
      }

      const fullPath = path.join(dir, dirent.name);

      // Defend against symlinks pointing outside WORKSPACE_ROOT
      if (dirent.isSymbolicLink()) {
        try {
          resolveJailedPath(workspaceRoot, fullPath, { allowRoot: false });
        } catch {
          continue;
        }
      }

      const relPath = toWorkspaceRelativePosix(workspaceRoot, fullPath);
      if (dirent.isDirectory()) {
        entries.push({ path: relPath, type: "dir" });
        if (depth < maxDepth) {
          walk(fullPath, depth + 1);
        }
      } else if (dirent.isFile()) {
        let sizeBytes: number | undefined;
        try {
          sizeBytes = fs.statSync(fullPath).size;
        } catch {
          sizeBytes = undefined;
        }
        entries.push({
          path: relPath,
          type: "file",
          ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {})
        });
      }
    }
  };

  walk(targetDir, 1);

  return {
    root: toWorkspaceRelativePosix(workspaceRoot, targetDir) || ".",
    entries,
    total_entries: entries.length,
    truncated
  };
}

function assertNotSecretConfigFile(fullPath: string, displayPath: string): void {
  const base = path.basename(fullPath).toLowerCase();
  if (base.endsWith(".local.json")) {
    throw new GatewayError(
      ERROR_CODES.INVALID_PARAMS,
      `Access to local secret config '${displayPath}' (*.local.json) is blocked for security.`
    );
  }
}

export function readFileSafe(
  workspaceRoot: string,
  input: { path: string; start_line?: number; end_line?: number }
): FsReadResult {
  const fullPath = resolveJailedPath(workspaceRoot, input.path, { allowRoot: false });
  assertNotSecretConfigFile(fullPath, input.path);
  if (!fs.existsSync(fullPath)) {
    throw new GatewayError(ERROR_CODES.INVALID_PARAMS, `File not found: '${input.path}'.`);
  }

  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) {
    throw new GatewayError(ERROR_CODES.INVALID_PARAMS, `Path is not a regular file: '${input.path}'.`);
  }
  if (stat.size > MAX_READ_FILE_BYTES) {
    throw new GatewayError(
      ERROR_CODES.INVALID_PARAMS,
      `File exceeds ${MAX_READ_FILE_BYTES} bytes limit (${stat.size} bytes).`
    );
  }

  const rawBuffer = fs.readFileSync(fullPath);
  const sha256 = sha256HexSync(rawBuffer);
  const fullText = rawBuffer.toString("utf8");
  const eol: "crlf" | "lf" = fullText.includes("\r\n") ? "crlf" : "lf";
  const lines = fullText.split(/\r?\n/);
  const totalLines = lines.length;

  const startLine = Math.max(1, Math.trunc(input.start_line ?? 1));
  const requestedEnd =
    input.end_line !== undefined ? Math.trunc(input.end_line) : Math.min(totalLines, startLine + MAX_READ_LINES_CAP - 1);
  if (requestedEnd < startLine) {
    throw new GatewayError(
      ERROR_CODES.INVALID_PARAMS,
      `end_line (${requestedEnd}) cannot be less than start_line (${startLine}).`
    );
  }

  const cappedEnd = Math.min(totalLines, requestedEnd, startLine + MAX_READ_LINES_CAP - 1);
  const truncated = cappedEnd < totalLines && input.end_line === undefined;
  const slice = startLine <= totalLines ? lines.slice(startLine - 1, cappedEnd) : [];

  return {
    path: toWorkspaceRelativePosix(workspaceRoot, fullPath),
    content: slice.join("\n"),
    eol,
    sha256,
    total_lines: totalLines,
    start_line: startLine,
    end_line: Math.min(cappedEnd, totalLines),
    size_bytes: rawBuffer.byteLength,
    truncated
  };
}

export interface FsEditSafeInput {
  path: string;
  mode: "write" | "replace";
  request_id: string;
  content?: string;
  search?: string;
  replace?: string;
  expected_sha256?: string;
}

export function editFileSafe(
  workspaceRoot: string,
  input: FsEditSafeInput,
  idempotencyCache: Map<string, IdempotencyEntry>
): FsEditResult {
  if (!input.request_id || input.request_id.trim().length === 0) {
    throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "fs_edit_safe requires a non-empty request_id.");
  }

  const fullPath = resolveJailedPath(workspaceRoot, input.path, { allowRoot: false });
  assertNotSecretConfigFile(fullPath, input.path);
  const relPath = toWorkspaceRelativePosix(workspaceRoot, fullPath);

  const scopeKey = `fs_edit_safe:${input.request_id}`;
  const argsSha256 = sha256HexSync(
    canonicalJson({
      path: relPath,
      mode: input.mode,
      content: input.content,
      search: input.search,
      replace: input.replace,
      expected_sha256: input.expected_sha256?.toLowerCase()
    })
  );

  const existingIdem = idempotencyCache.get(scopeKey);
  if (existingIdem) {
    if (existingIdem.createdAt !== undefined && Date.now() - existingIdem.createdAt > IDEMPOTENCY_TTL_MS) {
      idempotencyCache.delete(scopeKey);
    } else {
      if (existingIdem.argsSha256 !== argsSha256) {
        throw new GatewayError(
          ERROR_CODES.IDEMPOTENCY_CONFLICT,
          `request_id '${input.request_id}' was already used for fs_edit_safe with different arguments.`
        );
      }
      return {
        ...existingIdem.result,
        replayed: true
      };
    }
  }

  const fileExists = fs.existsSync(fullPath);
  const previousBuffer = fileExists ? fs.readFileSync(fullPath) : null;
  const previousSha256 = previousBuffer ? sha256HexSync(previousBuffer) : null;

  if (input.expected_sha256 !== undefined) {
    const expectedNormalized = input.expected_sha256.trim().toLowerCase();
    if (previousSha256 === null || previousSha256 !== expectedNormalized) {
      throw new GatewayError(
        ERROR_CODES.SHA256_MISMATCH,
        `SHA-256 mismatch for '${relPath}': expected '${expectedNormalized}', found '${previousSha256 ?? "missing"}'.`
      );
    }
  }

  let nextContent: string;
  if (input.mode === "write") {
    if (input.content === undefined) {
      throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "mode 'write' requires 'content'.");
    }
    nextContent = input.content;
  } else {
    if (!previousBuffer) {
      throw new GatewayError(
        ERROR_CODES.INVALID_PARAMS,
        `mode 'replace' requires an existing file at '${relPath}'.`
      );
    }
    if (!input.search || input.search.length === 0) {
      throw new GatewayError(
        ERROR_CODES.INVALID_PARAMS,
        "mode 'replace' requires a non-empty 'search' string."
      );
    }
    if (input.replace === undefined) {
      throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "mode 'replace' requires 'replace'.");
    }

    const currentText = previousBuffer.toString("utf8");
    const fileUsesCrlf = currentText.includes("\r\n");
    const { normalized, origOffsets } = buildNormalizedLineMap(currentText);
    const normalizedSearch = input.search.replace(/\r\n/g, "\n");

    const firstNorm = normalized.indexOf(normalizedSearch);
    if (firstNorm === -1) {
      throw new GatewayError(
        ERROR_CODES.INVALID_PARAMS,
        `Search snippet was not found in '${relPath}'.`
      );
    }
    const secondNorm = normalized.indexOf(normalizedSearch, firstNorm + 1);
    if (secondNorm !== -1) {
      throw new GatewayError(
        ERROR_CODES.INVALID_PARAMS,
        `Search snippet appears multiple times in '${relPath}'; provide a unique snippet.`
      );
    }

    const startIdx = origOffsets[firstNorm]!;
    const endIdx = origOffsets[firstNorm + normalizedSearch.length]!;
    const preparedReplace = fileUsesCrlf
      ? input.replace.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n")
      : input.replace;

    nextContent = currentText.slice(0, startIdx) + preparedReplace + currentText.slice(endIdx);
  }

  const nextBuffer = Buffer.from(nextContent, "utf8");
  const nextSha256 = sha256HexSync(nextBuffer);

  // Ensure parent directory exists (still safely inside WORKSPACE_ROOT jail)
  const parentDir = path.dirname(fullPath);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  // Atomic temp-file + rename write in the same directory
  const tmpName = `.${path.basename(fullPath)}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const tmpPath = path.join(parentDir, tmpName);
  try {
    fs.writeFileSync(tmpPath, nextBuffer);
    fs.renameSync(tmpPath, fullPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }

  const result: FsEditResult = {
    ok: true,
    path: relPath,
    previous_sha256: previousSha256,
    sha256: nextSha256,
    bytes_written: nextBuffer.byteLength,
    replayed: false
  };

  pruneIdempotencyMap(idempotencyCache);
  idempotencyCache.set(scopeKey, { argsSha256, result, createdAt: Date.now() });
  return result;
}
