import fs from "node:fs";
import path from "node:path";
import { ERROR_CODES, GatewayError } from "@allincode/shared";

const IS_WINDOWS = process.platform === "win32";

function normalizeForComparison(filePath: string): string {
  const normalized = path.normalize(filePath);
  return IS_WINDOWS ? normalized.toLowerCase() : normalized;
}

function isUncOrDevicePath(rawPath: string): boolean {
  // Block UNC paths (\\server\share, //server/share) and Windows extended/device prefixes (\\?\, \\.\)
  if (/^\\\\/.test(rawPath) || /^\/\//.test(rawPath)) {
    return true;
  }
  return false;
}

export function resolveWorkspaceRoot(envRoot?: string): string {
  const candidate = envRoot && envRoot.trim().length > 0 ? envRoot.trim() : process.cwd();
  const resolved = path.resolve(candidate);
  return fs.realpathSync(resolved);
}

/**
 * Finds the deepest existing ancestor of `targetPath` and resolves its canonical realpath,
 * then re-appends the non-existent suffix segments. Prevents symlink escapes even when
 * creating new files or nested directories.
 */
function canonicalizeWithAncestors(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let current = resolved;

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    missingSegments.unshift(path.basename(current));
    current = parent;
  }

  let baseReal = current;
  try {
    baseReal = fs.realpathSync(current);
  } catch {
    baseReal = current;
  }

  return missingSegments.length > 0 ? path.join(baseReal, ...missingSegments) : baseReal;
}

function isContainedWithin(candidate: string, root: string): boolean {
  const candCmp = normalizeForComparison(candidate);
  const rootCmp = normalizeForComparison(root);
  if (candCmp === rootCmp) {
    return true;
  }
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`;
  return candCmp.startsWith(prefix);
}

export function resolveJailedPath(
  workspaceRoot: string,
  targetPath: string,
  options?: { allowRoot?: boolean }
): string {
  if (typeof targetPath !== "string" || targetPath.includes("\0")) {
    throw new GatewayError(ERROR_CODES.PATH_OUTSIDE_WORKSPACE, "Invalid path containing null byte.");
  }

  const trimmed = targetPath.trim();
  if (trimmed.length === 0) {
    if (options?.allowRoot) {
      return workspaceRoot;
    }
    throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "Path must be non-empty.");
  }

  if (isUncOrDevicePath(trimmed)) {
    throw new GatewayError(
      ERROR_CODES.PATH_OUTSIDE_WORKSPACE,
      `UNC/device path is not permitted: '${trimmed}'.`
    );
  }

  const rootReal = fs.realpathSync(path.resolve(workspaceRoot));
  const preliminary = path.resolve(rootReal, trimmed);

  // Fast check before filesystem traversal (catches cross-drive Windows paths and .. escapes)
  if (!isContainedWithin(preliminary, rootReal)) {
    throw new GatewayError(
      ERROR_CODES.PATH_OUTSIDE_WORKSPACE,
      `Path '${trimmed}' resolves outside WORKSPACE_ROOT.`
    );
  }

  // Canonicalize deepest existing ancestor to defeat symlink escapes
  const canonical = canonicalizeWithAncestors(preliminary);
  if (!isContainedWithin(canonical, rootReal)) {
    throw new GatewayError(
      ERROR_CODES.PATH_OUTSIDE_WORKSPACE,
      `Path '${trimmed}' escapes WORKSPACE_ROOT via symlink.`
    );
  }

  if (!options?.allowRoot && normalizeForComparison(canonical) === normalizeForComparison(rootReal)) {
    throw new GatewayError(
      ERROR_CODES.INVALID_PARAMS,
      "Expected a file or subdirectory path inside WORKSPACE_ROOT."
    );
  }

  return canonical;
}

export function toWorkspaceRelativePosix(workspaceRoot: string, absolutePath: string): string {
  const rel = path.relative(workspaceRoot, absolutePath);
  return rel.split(path.sep).join("/");
}
