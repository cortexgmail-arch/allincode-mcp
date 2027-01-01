import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ERROR_CODES,
  GatewayError,
  LocalToolPolicySchema,
  NetworkModeSchema,
  RuntimeModeSchema,
  type LocalToolPolicy
} from "@allincode/shared";
import { z } from "zod";
import { resolveWorkspaceRoot } from "./security/workspace.js";
import { editFileSafe, listFsTree, readFileSafe } from "./tools/fs-tools.js";
import { gitPushSafe } from "./tools/git-push.js";
import { JobManager } from "./tools/jobs.js";
import { searchCode } from "./tools/search.js";
import {
  getNodeStatus,
  loadLocalToolPolicies,
  runSessionInit,
  type NodeCoreContext
} from "./tools/session.js";
import { verifyProject } from "./tools/verify.js";

export const NODE_CORE_VERSION = "1.0.0";

export function createNodeCoreContext(options?: {
  workspaceRoot?: string;
  policiesJson?: string;
  dockerAvailableFn?: () => Promise<boolean>;
}): NodeCoreContext {
  return {
    workspaceRoot: resolveWorkspaceRoot(options?.workspaceRoot ?? process.env.WORKSPACE_ROOT),
    policies: loadLocalToolPolicies(options?.policiesJson ?? process.env.LOCAL_TOOL_POLICIES_JSON),
    activeSession: null,
    editIdempotency: new Map(),
    gitPushIdempotency: new Map(),
    ...(options?.dockerAvailableFn ? { dockerAvailableFn: options.dockerAvailableFn } : {})
  };
}

function okResult<T extends object>(payload: T) {
  const structured = payload as unknown as Record<string, unknown>;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(structured) }],
    structuredContent: structured
  };
}

function errorResult(err: unknown) {
  if (err instanceof GatewayError) {
    const payload = { ok: false, code: err.code, message: err.message };
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
      structuredContent: payload
    };
  }
  if (err instanceof z.ZodError) {
    const message = err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    const payload = { ok: false, code: ERROR_CODES.INVALID_PARAMS, message };
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
      structuredContent: payload
    };
  }
  const message = err instanceof Error ? err.message : "Unexpected local node error.";
  const payload = { ok: false, code: ERROR_CODES.INVALID_PARAMS, message };
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload
  };
}

const PoliciesSyncSchema = z.array(LocalToolPolicySchema);

function extractSyncedPolicies(extra: unknown): LocalToolPolicy[] | null {
  if (typeof extra !== "object" || extra === null) return null;
  const meta = (extra as { _meta?: unknown })._meta;
  if (typeof meta !== "object" || meta === null) return null;
  const raw = (meta as { allincode_policies?: unknown }).allincode_policies;
  if (!Array.isArray(raw)) return null;
  const parsed = PoliciesSyncSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function createNodeCoreServer(
  ctx: NodeCoreContext,
  jobManager: JobManager = new JobManager()
): McpServer {
  const server = new McpServer({
    name: "allincode-node-core",
    version: NODE_CORE_VERSION
  });

  server.registerTool(
    "node_status",
    {
      title: "Node Status",
      description:
        "Return local coding node hostname, OS/platform, default shell (and command separator), workspace_root, detected runtimes (native/docker), tool binary availability (rg, ast-grep, codebase-memory-mcp, uv, serena), and active session state.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async () => {
      try {
        return okResult(await getNodeStatus(ctx));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "session_init",
    {
      title: "Session Init",
      description:
        "Initialize a project session inside WORKSPACE_ROOT. Validates project_dir, falls back cleanly from docker to native when Docker is absent, and enforces local_tool_policies (including ai_locked).",
      inputSchema: {
        node_id: z.string().min(1).max(128).optional(),
        project_dir: z.string().min(1).max(512),
        languages: z.array(z.string().min(1).max(64)).default([]),
        runtime: RuntimeModeSchema.default("docker"),
        enable: z.array(z.string().min(1).max(64)).optional(),
        disable: z.array(z.string().min(1).max(64)).optional(),
        resources: z
          .object({
            cpu_cores: z.number().int().min(1).max(128).optional(),
            ram_gb_estimate: z.number().positive().max(1024).optional(),
            safety_margin_pct: z.number().min(0).max(100).default(15),
            network_mode: NetworkModeSchema.default("scoped")
          })
          .optional()
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args, extra) => {
      try {
        const synced = extractSyncedPolicies(extra);
        if (synced) {
          ctx.policies = synced;
        }
        return okResult(await runSessionInit(ctx, args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "fs_tree",
    {
      title: "Directory Tree",
      description:
        "List a clean directory tree inside WORKSPACE_ROOT (ignores .git, node_modules, tools, dist, .wrangler, logs, .serena, and *.local.json).",
      inputSchema: {
        project_dir: z.string().max(512).optional(),
        max_depth: z.number().int().min(1).max(8).optional(),
        max_entries: z.number().int().min(1).max(500).optional()
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        return okResult(listFsTree(ctx.workspaceRoot, args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "fs_read",
    {
      title: "Read File",
      description:
        "Read a UTF-8 text file inside WORKSPACE_ROOT with optional 1-indexed line range, returning content, full-file SHA-256, total_lines, and size_bytes. Blocks *.local.json secret config files.",
      inputSchema: {
        path: z.string().min(1).max(512),
        start_line: z.number().int().min(1).optional(),
        end_line: z.number().int().min(1).optional()
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        return okResult(readFileSafe(ctx.workspaceRoot, args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "fs_edit_safe",
    {
      title: "Safe File Edit",
      description:
        "Atomically write or perform an exact unique snippet replacement inside WORKSPACE_ROOT with required request_id idempotency and optional expected_sha256 concurrency check.",
      inputSchema: {
        path: z.string().min(1).max(512),
        mode: z.enum(["write", "replace"]),
        request_id: z.string().min(1).max(128),
        content: z.string().optional(),
        search: z.string().optional(),
        replace: z.string().optional(),
        expected_sha256: z.string().min(1).max(128).optional()
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        return okResult(editFileSafe(ctx.workspaceRoot, args, ctx.editIdempotency));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "search_code",
    {
      title: "Search Code",
      description:
        "Search live workspace files inside WORKSPACE_ROOT using ripgrep ('text' mode, default; pass literal=true for fixed-string non-regex search) or ast-grep ('ast' mode with pattern + lang). AST patterns must match a complete AST node (e.g. 'export function $NAME($$$) { $$$ }'). Blocks *.local.json secret configs and returns compact structured matches with 1-based line numbers.",
      inputSchema: {
        mode: z.enum(["text", "ast"]).default("text"),
        query: z.string().max(1024).optional(),
        pattern: z.string().max(1024).optional(),
        lang: z.string().max(64).optional(),
        project_dir: z.string().max(512).optional(),
        glob: z.string().max(256).optional(),
        literal: z.boolean().optional(),
        max_results: z.number().int().min(1).max(200).optional()
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        return okResult(await searchCode(ctx.workspaceRoot, args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "job_run",
    {
      title: "Run Async Job",
      description:
        "Run a shell command (or ordered `commands` array with fail-fast `stop_on_error`, default true) inside a jailed project_dir with request_id idempotency and bounded 4 MB log capture. Auto-prefers pwsh (PowerShell 7) on win32 when available, falling back to Windows PowerShell 5.1, and uses bash -lc on POSIX. Injects PYTHONUNBUFFERED=1 and NO_COLOR=1 for live unbuffered streaming. Waits up to wait_seconds (default 5s; prefer <= 8s for long commands) before returning a running job_id for streaming via job_logs. Supports queue_if_offline when called through the gateway.",
      inputSchema: {
        command: z.string().min(1).max(4096).optional(),
        commands: z.array(z.string().min(1).max(4096)).min(1).max(50).optional(),
        stop_on_error: z.boolean().optional(),
        project_dir: z.string().max(512).optional(),
        wait_seconds: z.number().min(0).max(15).optional(),
        timeout_seconds: z.number().int().min(1).max(1800).optional(),
        request_id: z.string().min(1).max(128),
        queue_if_offline: z.boolean().optional(),
        ttl_hours: z.number().positive().finite().max(24 * 30).optional(),
        runtime: z.enum(["native", "docker"]).optional(),
        image: z.string().min(1).max(256).optional(),
        cpu_cores: z.number().min(0.25).max(16).optional(),
        memory_mb: z.number().int().min(64).max(16384).optional(),
        network_mode: z.enum(["none", "bridge", "host"]).optional(),
        strip_ansi: z.boolean().optional()
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        return okResult(await jobManager.runJob(ctx.workspaceRoot, args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "job_logs",
    {
      title: "Read Job Logs",
      description:
        "Read UTF-8 safe resumable byte-offset log chunks for a job started by job_run. Strips ANSI escape codes by default (pass strip_ansi=false for raw output) while preserving exact raw byte offsets. Pass wait_seconds (0-15) to long-poll for new output or job completion without busy-looping.",
      inputSchema: {
        job_id: z.string().min(1).max(64),
        offset: z.number().int().min(0).optional(),
        limit_kb: z.number().int().min(1).max(128).optional(),
        strip_ansi: z.boolean().optional(),
        wait_seconds: z.number().min(0).max(15).optional()
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        return okResult(await jobManager.readLogs(args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "job_stop",
    {
      title: "Stop Job",
      description:
        "Stop a running job and cleanly terminate its entire child process tree.",
      inputSchema: {
        job_id: z.string().min(1).max(64)
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        return okResult(await jobManager.stopJob(args.job_id));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "job_list",
    {
      title: "List Jobs",
      description:
        "List running and recent background jobs on the local node (newest first), including status, pid, exit_code, duration_ms, and command_preview.",
      inputSchema: {
        status: z.enum(["all", "running", "finished"]).optional(),
        limit: z.number().int().min(1).max(200).optional()
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        return okResult(jobManager.listJobs(args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "verify_project",
    {
      title: "Verify Project",
      description:
        "Unified project verification gate. Auto-detects Python (ruff format, ruff check, ty/mypy, pytest), Rust (cargo fmt/clippy/check/test), or Node/TS (npm run typecheck/test) and returns compact structured errors capped by max_errors. Waits up to wait_seconds (default 8s) before returning status='running', ok=null, and verify_id for non-blocking polling.",
      inputSchema: {
        project_dir: z.string().max(512).optional(),
        stack: z.enum(["auto", "python", "rust", "node"]).default("auto"),
        max_errors: z.number().int().min(1).max(100).optional(),
        pytest_target: z.string().max(512).optional(),
        wait_seconds: z.number().min(0).max(20).optional(),
        verify_id: z.string().min(1).max(64).optional()
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        return okResult(await verifyProject(ctx.workspaceRoot, args));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "git_push",
    {
      title: "Host-Gated Git Push",
      description:
        "Host-supervisor-only git push tool (disabled and ai_locked by default). Never executes inside project containers. Requires explicit user enablement, request_id idempotency, and redacts any credentials in output.",
      inputSchema: {
        project_dir: z.string().max(512).optional(),
        remote: z.string().min(1).max(128).optional(),
        branch: z.string().min(1).max(256).optional(),
        dry_run: z.boolean().optional(),
        allow_force: z.boolean().optional(),
        request_id: z.string().min(1).max(128)
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (args, extra) => {
      try {
        const synced = extractSyncedPolicies(extra);
        if (synced) {
          ctx.policies = synced;
        }
        return okResult(
          await gitPushSafe({
            workspaceRoot: ctx.workspaceRoot,
            policies: ctx.policies,
            input: args,
            idempotencyCache: ctx.gitPushIdempotency
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}
