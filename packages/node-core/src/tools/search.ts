import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { ERROR_CODES, GatewayError } from "@allincode/shared";
import { resolveAstGrepExecutable, resolveRipgrepExecutable } from "../runtime/env-detect.js";
import { resolveJailedPath, toWorkspaceRelativePosix } from "../security/workspace.js";

const execFileAsync = promisify(execFile);

const MAX_SNIPPET_CHARS = 400;

export interface TextSearchMatch {
  file: string;
  line: number;
  column: number;
  text: string;
}

export interface AstSearchMatch {
  file: string;
  start_line: number;
  end_line: number;
  text: string;
}

export interface SearchCodeInput {
  mode?: "text" | "ast";
  query?: string;
  pattern?: string;
  lang?: string;
  project_dir?: string;
  glob?: string;
  literal?: boolean;
  max_results?: number;
}

const SECURITY_EXCLUDE_GLOBS = [
  "!.git/**",
  "!node_modules/**",
  "!dist/**",
  "!.wrangler/**",
  "!logs/**",
  "!.serena/**",
  "!*.local.json",
  "!**/*.local.json"
] as const;

function isProtectedSecretPath(relPosixPath: string): boolean {
  const normalized = relPosixPath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  const base = path.posix.basename(normalized);
  if (base.endsWith(".local.json")) {
    return true;
  }
  if (
    normalized === "logs" ||
    normalized.startsWith("logs/") ||
    normalized === ".serena" ||
    normalized.startsWith(".serena/")
  ) {
    return true;
  }
  return false;
}

function assertSafeSearchGlob(rawGlob?: string): string | null {
  if (!rawGlob || rawGlob.trim().length === 0) {
    return null;
  }
  const trimmed = rawGlob.trim();
  if (trimmed.toLowerCase().includes(".local.json")) {
    throw new GatewayError(
      ERROR_CODES.ACCESS_DENIED,
      `Search glob '${trimmed}' targets protected *.local.json secret configs and is blocked for security.`
    );
  }
  return trimmed;
}

export type SearchCodeResult =
  | {
      mode: "text";
      query: string;
      matches: TextSearchMatch[];
      truncated: boolean;
    }
  | {
      mode: "ast";
      pattern: string;
      lang: string;
      matches: AstSearchMatch[];
      truncated: boolean;
    };

function truncateSnippet(text: string): string {
  const cleaned = text.replace(/\r?\n$/, "");
  if (cleaned.length <= MAX_SNIPPET_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_SNIPPET_CHARS - 3)}...`;
}

function normalizeMatchPath(workspaceRoot: string, rawFile: string): string {
  const abs = path.isAbsolute(rawFile) ? rawFile : path.resolve(workspaceRoot, rawFile);
  return toWorkspaceRelativePosix(workspaceRoot, abs);
}

interface ExecErrorLike {
  code?: number | string;
  stdout?: string;
  stderr?: string;
  message?: string;
}

export async function searchCode(
  workspaceRoot: string,
  input: SearchCodeInput
): Promise<SearchCodeResult> {
  const mode = input.mode ?? "text";
  const maxResults = Math.min(Math.max(1, Math.trunc(input.max_results ?? 50)), 200);
  const targetDir = resolveJailedPath(workspaceRoot, input.project_dir ?? ".", { allowRoot: true });
  const resolvedTarget = path.resolve(targetDir);
  const resolvedRoot = path.resolve(workspaceRoot);
  const isSearchingRoot =
    process.platform === "win32"
      ? resolvedTarget.toLowerCase() === resolvedRoot.toLowerCase()
      : resolvedTarget === resolvedRoot;

  const safeUserGlob = assertSafeSearchGlob(input.glob);

  if (mode === "text") {
    const query = input.query ?? input.pattern ?? "";
    if (query.trim().length === 0) {
      throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "mode 'text' requires a non-empty 'query'.");
    }

    // Place user glob BEFORE security exclusion globs so ripgrep always enforces
    // secret/system exclusions last (later --glob rules override earlier ones in rg).
    const args = ["--json", "--no-heading"];
    if (input.literal) {
      args.push("--fixed-strings");
    }
    if (safeUserGlob) {
      args.push("--glob", safeUserGlob);
    }
    for (const excl of SECURITY_EXCLUDE_GLOBS) {
      args.push("--glob", excl);
    }
    if (isSearchingRoot) {
      args.push("--glob", "!/tools/**");
    }
    args.push("--", query, targetDir);

    let stdout = "";
    try {
      const out = await execFileAsync(resolveRipgrepExecutable(workspaceRoot), args, {
        cwd: workspaceRoot,
        timeout: 15_000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024
      });
      stdout = out.stdout;
    } catch (err) {
      const execErr = err as ExecErrorLike;
      // rg exits 1 when there are zero matches (not an error)
      if (execErr.code === 1) {
        return { mode: "text", query, matches: [], truncated: false };
      }
      const detail =
        execErr.stderr?.trim() ||
        execErr.message?.trim() ||
        `exit code ${execErr.code ?? "unknown"}`;
      const hint = /regex parse error/i.test(detail)
        ? " (Tip: pass literal=true for plain substring search or escape regex metacharacters.)"
        : "";
      throw new GatewayError(
        ERROR_CODES.INVALID_PARAMS,
        `ripgrep search failed: ${detail}${hint}`
      );
    }

    const matches: TextSearchMatch[] = [];
    let truncated = false;
    for (const line of stdout.split(/\r?\n/)) {
      if (line.length === 0) continue;
      let parsed: {
        type?: string;
        data?: {
          path?: { text?: string };
          line_number?: number;
          lines?: { text?: string };
          submatches?: Array<{ start?: number }>;
        };
      };
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed.type !== "match" || !parsed.data?.path?.text) {
        continue;
      }
      const relFile = normalizeMatchPath(workspaceRoot, parsed.data.path.text);
      if (isProtectedSecretPath(relFile)) {
        continue;
      }
      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
      const startCol = parsed.data.submatches?.[0]?.start ?? 0;
      matches.push({
        file: relFile,
        line: parsed.data.line_number ?? 1,
        column: startCol + 1,
        text: truncateSnippet(parsed.data.lines?.text ?? "")
      });
    }

    return { mode: "text", query, matches, truncated };
  }

  // AST search via ast-grep
  const pattern = input.pattern ?? input.query ?? "";
  const lang = input.lang?.trim() ?? "";
  if (pattern.trim().length === 0) {
    throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "mode 'ast' requires a non-empty 'pattern'.");
  }
  if (lang.length === 0) {
    throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "mode 'ast' requires 'lang' (e.g. 'ts', 'py', 'rs').");
  }

  const exe = resolveAstGrepExecutable(workspaceRoot);
  const args = ["run", "--pattern", pattern, "--lang", lang, "--json=compact"];
  if (safeUserGlob) {
    args.push("--globs", safeUserGlob);
  }
  for (const excl of SECURITY_EXCLUDE_GLOBS) {
    args.push("--globs", excl);
  }
  if (isSearchingRoot) {
    args.push("--globs", "!tools/**");
  }
  args.push(targetDir);

  let stdout = "";
  try {
    const out = await execFileAsync(exe, args, {
      cwd: workspaceRoot,
      timeout: 20_000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024
    });
    stdout = out.stdout;
  } catch (err) {
    const execErr = err as ExecErrorLike;
    // ast-grep exits 1 when no AST matches are found
    if (execErr.code === 1 && (execErr.stdout ?? "").trim().startsWith("[")) {
      stdout = execErr.stdout ?? "[]";
    } else if (execErr.code === 1 && !(execErr.stderr ?? "").trim()) {
      return { mode: "ast", pattern, lang, matches: [], truncated: false };
    } else {
      const detail =
        execErr.stderr?.trim() ||
        execErr.message?.trim() ||
        `exit code ${execErr.code ?? "unknown"}`;
      throw new GatewayError(
        ERROR_CODES.INVALID_PARAMS,
        `ast-grep search failed: ${detail}`
      );
    }
  }

  let parsedItems: Array<{
    file?: string;
    text?: string;
    range?: {
      start?: { line?: number };
      end?: { line?: number };
    };
  }> = [];

  try {
    const parsed = JSON.parse(stdout || "[]");
    if (Array.isArray(parsed)) {
      parsedItems = parsed;
    }
  } catch {
    throw new GatewayError(ERROR_CODES.INVALID_PARAMS, "Failed to parse ast-grep JSON output.");
  }

  const matches: AstSearchMatch[] = [];
  let truncated = false;
  for (const item of parsedItems) {
    if (!item.file) continue;
    // When searching root, filter out matches strictly inside root /tools/ without hiding nested src/tools/
    const rel = normalizeMatchPath(workspaceRoot, item.file);
    if (isProtectedSecretPath(rel)) {
      continue;
    }
    if (isSearchingRoot && (rel === "tools" || rel.startsWith("tools/"))) {
      continue;
    }
    if (matches.length >= maxResults) {
      truncated = true;
      break;
    }
    // ast-grep reports 0-indexed lines; expose 1-indexed line numbers consistently.
    const startLine = (item.range?.start?.line ?? 0) + 1;
    const endLine = (item.range?.end?.line ?? item.range?.start?.line ?? 0) + 1;
    matches.push({
      file: rel,
      start_line: startLine,
      end_line: endLine,
      text: truncateSnippet(item.text ?? "")
    });
  }

  return { mode: "ast", pattern, lang, matches, truncated };
}
