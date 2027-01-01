import path from "node:path";
import { pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  DEFAULT_LOCAL_TOOL_POLICIES,
  ERROR_CODES,
  SessionInitPayloadSchema,
  type SessionInitPayload
} from "@allincode/shared";
import {
  NODE_CORE_VERSION,
  createNodeCoreContext,
  createNodeCoreServer
} from "./server.js";
import { detectDockerBackend } from "./runtime/env-detect.js";
import { JobManager } from "./tools/jobs.js";

export { NODE_CORE_VERSION, createNodeCoreContext, createNodeCoreServer };
export { resolveWorkspaceRoot, resolveJailedPath, toWorkspaceRelativePosix } from "./security/workspace.js";
export { listFsTree, readFileSafe, editFileSafe, sha256HexSync } from "./tools/fs-tools.js";
export { searchCode } from "./tools/search.js";
export { getNodeStatus, runSessionInit, loadLocalToolPolicies } from "./tools/session.js";
export {
  JobManager,
  MAX_JOB_LOG_BYTES,
  MAX_JOB_TIMEOUT_SECONDS,
  buildJobArgsHashInput,
  composeJobCommand,
  detectWindowsShell,
  normalizeJobOutputChunk,
  safeUtf8SliceLength
} from "./tools/jobs.js";
export { parseNodeTestErrors, stripAnsi, verifyProject } from "./tools/verify.js";
export { gitPushSafe, sanitizeGitOutput } from "./tools/git-push.js";
export {
  planContainerResources,
  readHostResourceCeilings
} from "./runtime/resource-planner.js";
export {
  DockerRuntime,
  NativeRuntime,
  buildDockerRunArgs,
  isForbiddenContainerEnvKey,
  DEFAULT_DEVNODE_IMAGE,
  UV_CACHE_VOLUME,
  CARGO_CACHE_VOLUME
} from "./runtime/docker-runtime.js";

export function verifySharedContractSanity(): {
  version: string;
  defaultPolicyCount: number;
  errorCodeCount: number;
  sampleSessionValid: boolean;
} {
  const sample: SessionInitPayload = SessionInitPayloadSchema.parse({
    project_dir: "sanity-check",
    languages: ["typescript"],
    runtime: "docker"
  });
  return {
    version: NODE_CORE_VERSION,
    defaultPolicyCount: DEFAULT_LOCAL_TOOL_POLICIES.length,
    errorCodeCount: Object.keys(ERROR_CODES).length,
    sampleSessionValid: sample.runtime === "docker"
  };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return pathToFileURL(path.resolve(entry)).href === import.meta.url;
}

async function startStdioServer(): Promise<void> {
  const ctx = createNodeCoreContext();
  const jobManager = new JobManager();
  const cleanup = () => {
    jobManager.disposeAll();
  };
  process.once("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  process.stdin.once("end", cleanup);

  const server = createNodeCoreServer(ctx, jobManager);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Non-blocking background Docker/WSL2 warm-up so cold WSL2 boots before the first
  // node_status or job_run(runtime="docker") arrives.
  void detectDockerBackend({ wslTimeoutMs: 25_000 }).catch(() => {});
}

if (isMainModule()) {
  startStdioServer().catch((err: unknown) => {
    const message = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`[node-core] Fatal startup error: ${message}\n`);
    process.exit(1);
  });
}
