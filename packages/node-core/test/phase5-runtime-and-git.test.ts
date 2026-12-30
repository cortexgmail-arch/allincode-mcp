import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LOCAL_TOOL_POLICIES, ERROR_CODES } from "@allincode/shared";
import {
  CARGO_CACHE_VOLUME,
  DockerRuntime,
  UV_CACHE_VOLUME,
  buildDockerRunArgs,
  createNodeCoreContext,
  gitPushSafe,
  planContainerResources,
  runSessionInit,
  sanitizeGitOutput
} from "../src/index.js";

describe("resource-planner (15% safety margin & ceilings)", () => {
  it("applies 15% RAM safety margin (2.0 GB -> 2356 MB) and Full-Capacity defaults", () => {
    const plan = planContainerResources(
      { ram_gb_estimate: 2.0, safety_margin_pct: 15, network_mode: "scoped" },
      {
        maxCpu: 8,
        maxRamGb: 16,
        maxDiskGb: 40,
        hostTotalCores: 12,
        hostTotalRamMb: 32768
      }
    );
    expect(plan.estimated_ram_mb).toBe(2048);
    expect(plan.safety_margin_pct).toBe(15);
    expect(plan.reserved_ram_mb).toBe(2356);
    expect(plan.cpu_cores).toBe(8);
    expect(plan.disk_quota_gb).toBe(40);
    expect(plan.clamped_by_ceiling).toBe(false);
    expect(plan.network_mode).toBe("scoped");
  });

  it("clamps cpu_cores and reserved_ram_mb against host ceilings while preserving OS buffer", () => {
    const plan = planContainerResources(
      { cpu_cores: 16, ram_gb_estimate: 10, safety_margin_pct: 20, network_mode: "none" },
      {
        maxCpu: 6,
        maxRamGb: 8,
        maxDiskGb: 25,
        hostTotalCores: 4, // safe host CPU = 3 (reserves 1 core)
        hostTotalRamMb: 8192 // safe host RAM = 6963 MB (~85%)
      }
    );
    expect(plan.cpu_cores).toBe(3);
    expect(plan.reserved_ram_mb).toBe(6963);
    expect(plan.clamped_by_ceiling).toBe(true);
    expect(plan.network_mode).toBe("none");
  });

  it("clamps safety_margin_pct to 10..25 range", () => {
    const low = planContainerResources(
      { ram_gb_estimate: 1, safety_margin_pct: 0 },
      { maxCpu: 4, maxRamGb: 8, maxDiskGb: 20, hostTotalCores: 4, hostTotalRamMb: 16384 }
    );
    expect(low.safety_margin_pct).toBe(10);
    expect(low.reserved_ram_mb).toBe(Math.ceil(1024 * 1.1));

    const high = planContainerResources(
      { ram_gb_estimate: 1, safety_margin_pct: 99 },
      { maxCpu: 4, maxRamGb: 8, maxDiskGb: 20, hostTotalCores: 4, hostTotalRamMb: 16384 }
    );
    expect(high.safety_margin_pct).toBe(25);
    expect(high.reserved_ram_mb).toBe(1280);
  });
});

describe("DockerRuntime hardened args & Zero-Credential Container Policy", () => {
  let tmpRoot = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "allincode-docker-test-"));
    fs.mkdirSync(path.join(tmpRoot, "proj"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("emits hardened flags, persistent cache volumes, and strips all secret env vars", () => {
    const runtime = new DockerRuntime(async () => false);
    const resources = runtime.planResources(
      { cpu_cores: 2, ram_gb_estimate: 2.0, safety_margin_pct: 15, network_mode: "scoped" },
      { maxCpu: 4, maxRamGb: 8, maxDiskGb: 20, hostTotalCores: 4, hostTotalRamMb: 16384 }
    );

    const args = buildDockerRunArgs({
      workspaceRoot: tmpRoot,
      projectDir: "proj",
      resources,
      env: {
        NODE_ENV: "development",
        GITHUB_TOKEN: "ghp_secret",
        GH_TOKEN: "ghp_secret2",
        GITHUB_PAT: "github_pat_secret",
        GITLAB_TOKEN: "glpat_secret",
        OPENAI_API_KEY: "sk-openai-secret",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        MASTER_KEY: "super-master-key",
        MCP_CLIENT_TOKEN: "client-secret",
        ADMIN_PASSWORD: "admin-secret",
        CF_ACCESS_CLIENT_ID: "id.access",
        CF_ACCESS_CLIENT_SECRET: "cf-secret"
      },
      command: ["pytest", "-q"]
    });

    expect(args).toContain("--rm");
    expect(args).toContain("--init");
    expect(args).toContain("--user");
    expect(args).toContain("1000:1000");
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("--security-opt=no-new-privileges:true");
    expect(args).toContain("--cpus=2");
    expect(args).toContain("--memory=2356m");
    expect(args).toContain("--memory-swap=2356m");
    expect(args).toContain("--pids-limit=256");
    expect(args).toContain(`${UV_CACHE_VOLUME}:/cache/uv:rw`);
    expect(args).toContain(`${CARGO_CACHE_VOLUME}:/cache/cargo:rw`);
    expect(args).toContain("NODE_ENV=development");

    const joined = args.join(" ");
    for (const forbidden of [
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "GITHUB_PAT",
      "GITLAB_TOKEN",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "MASTER_KEY",
      "MCP_CLIENT_TOKEN",
      "ADMIN_PASSWORD",
      "CF_ACCESS_CLIENT_ID",
      "CF_ACCESS_CLIENT_SECRET"
    ]) {
      expect(joined).not.toContain(forbidden);
    }
  });

  it("refuses root user and forbidden credential host mounts", () => {
    const resources = planContainerResources({ ram_gb_estimate: 1 });
    expect(() =>
      buildDockerRunArgs({ workspaceRoot: tmpRoot, projectDir: "proj", resources, user: "0:0" })
    ).toThrow(/non-root/i);

    expect(() =>
      buildDockerRunArgs({
        workspaceRoot: tmpRoot,
        projectDir: "proj",
        resources,
        extraMounts: ["/home/user/.ssh:/root/.ssh:ro"]
      })
    ).toThrow(/Zero-Credential/i);

    expect(() =>
      buildDockerRunArgs({
        workspaceRoot: tmpRoot,
        projectDir: "proj",
        resources,
        extraMounts: ["/var/run/docker.sock:/var/run/docker.sock:rw"]
      })
    ).toThrow(/Zero-Credential/i);

    expect(() =>
      buildDockerRunArgs({
        workspaceRoot: tmpRoot,
        projectDir: "proj",
        resources,
        extraMounts: ["/home/user/id_rsa:/tmp/id_rsa:ro"]
      })
    ).toThrow(/Zero-Credential/i);
  });

  it("populates resource_plan during session_init with docker->native fallback", async () => {
    const ctx = createNodeCoreContext({
      workspaceRoot: tmpRoot,
      dockerAvailableFn: async () => false
    });
    const session = await runSessionInit(ctx, {
      project_dir: "proj",
      languages: ["python"],
      runtime: "docker",
      resources: { ram_gb_estimate: 2.0, safety_margin_pct: 15, network_mode: "scoped" }
    });
    expect(session.effective_runtime).toBe("native");
    expect(session.runtime_fallback_warning).toBeTruthy();
    expect(session.resource_plan.estimated_ram_mb).toBe(2048);
    expect(session.resource_plan.safety_margin_pct).toBe(15);
    expect(session.resource_plan.reserved_ram_mb).toBeGreaterThanOrEqual(256);
    expect(session.resource_plan.reserved_ram_mb).toBeLessThanOrEqual(2356);
  });
});

describe("host-gated git_push", () => {
  let tmpRoot = "";
  let bareRepo = "";
  let workRepo = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "allincode-gitpush-test-"));
    bareRepo = path.join(tmpRoot, "remote.git");
    workRepo = path.join(tmpRoot, "repo");
    fs.mkdirSync(bareRepo, { recursive: true });
    fs.mkdirSync(workRepo, { recursive: true });

    execFileSync("git", ["init", "--bare", bareRepo], { stdio: "ignore" });
    execFileSync("git", ["init", workRepo], { stdio: "ignore" });
    execFileSync("git", ["-C", workRepo, "config", "user.email", "test@example.com"], { stdio: "ignore" });
    execFileSync("git", ["-C", workRepo, "config", "user.name", "AllInCode Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", workRepo, "remote", "add", "origin", bareRepo], { stdio: "ignore" });
    fs.writeFileSync(path.join(workRepo, "hello.txt"), "hello\n", "utf8");
    execFileSync("git", ["-C", workRepo, "add", "hello.txt"], { stdio: "ignore" });
    execFileSync("git", ["-C", workRepo, "commit", "-m", "initial"], { stdio: "ignore" });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("blocks git_push by default with TOOL_DISABLED_BY_POLICY", async () => {
    const defaultPolicies = DEFAULT_LOCAL_TOOL_POLICIES.map((p) => ({ ...p, updated_at: 1 }));
    await expect(
      gitPushSafe({
        workspaceRoot: tmpRoot,
        policies: defaultPolicies,
        input: { project_dir: "repo", dry_run: true, request_id: "gp-blocked" },
        idempotencyCache: new Map()
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.TOOL_DISABLED_BY_POLICY });
  });

  it("supports dry_run push when explicitly enabled, enforces request_id idempotency, and redacts credentials", async () => {
    const enabledPolicies = DEFAULT_LOCAL_TOOL_POLICIES.map((p) =>
      p.tool_key === "git_push"
        ? { ...p, enabled: true, ai_locked: true, updated_at: 1 }
        : { ...p, updated_at: 1 }
    );
    const branch = execFileSync("git", ["-C", workRepo, "branch", "--show-current"], {
      encoding: "utf8"
    }).trim();
    const idem = new Map();

    const res = await gitPushSafe({
      workspaceRoot: tmpRoot,
      policies: enabledPolicies,
      input: {
        project_dir: "repo",
        remote: "origin",
        branch,
        dry_run: true,
        request_id: "gp-dry-1"
      },
      idempotencyCache: idem
    });
    expect(res.ok).toBe(true);
    expect(res.dry_run).toBe(true);
    expect(res.forced).toBe(false);
    expect(res.replayed).toBe(false);

    // Idempotent replay
    const replay = await gitPushSafe({
      workspaceRoot: tmpRoot,
      policies: enabledPolicies,
      input: {
        project_dir: "repo",
        remote: "origin",
        branch,
        dry_run: true,
        request_id: "gp-dry-1"
      },
      idempotencyCache: idem
    });
    expect(replay.replayed).toBe(true);

    // Mismatched args with same request_id -> IDEMPOTENCY_CONFLICT
    await expect(
      gitPushSafe({
        workspaceRoot: tmpRoot,
        policies: enabledPolicies,
        input: {
          project_dir: "repo",
          remote: "origin",
          branch,
          dry_run: false,
          request_id: "gp-dry-1"
        },
        idempotencyCache: idem
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.IDEMPOTENCY_CONFLICT });

    // Embedded PAT/URL/Basic/query-token credential redaction
    const redacted = sanitizeGitOutput(
      "fatal: unable to access 'https://user:ghp_1234567890abcdef@github.com/org/repo.git/?token=tok_secret&access_token=act_secret': Authorization: Bearer abcdef1234567890 Authorization: Basic dXNlcjpwYXNz"
    );
    expect(redacted).not.toContain("ghp_1234567890abcdef");
    expect(redacted).not.toContain("abcdef1234567890");
    expect(redacted).not.toContain("dXNlcjpwYXNz");
    expect(redacted).not.toContain("tok_secret");
    expect(redacted).not.toContain("act_secret");
    expect(redacted).toContain("https://***@github.com");
  });
});
