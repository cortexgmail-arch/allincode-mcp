import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ERROR_CODES, GatewayError } from "@allincode/shared";
import {
  createNodeCoreContext,
  editFileSafe,
  getNodeStatus,
  listFsTree,
  readFileSafe,
  resolveJailedPath,
  runSessionInit,
  searchCode,
  sha256HexSync
} from "../src/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

function expectGatewayError(fn: () => unknown, code: string): void {
  try {
    fn();
    expect.unreachable(`Expected GatewayError(${code}) but function succeeded.`);
  } catch (err) {
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).code).toBe(code);
  }
}

describe("node-core workspace jail security", () => {
  let tmpRoot = "";
  let outsideDir = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "allincode-node-core-jail-"));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "allincode-node-core-outside-"));
    fs.mkdirSync(path.join(tmpRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "src", "hello.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret\n", "utf8");
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it("allows paths strictly inside WORKSPACE_ROOT and blocks traversal, absolute, UNC, and null-byte escapes", () => {
    const inside = resolveJailedPath(tmpRoot, "src/hello.ts");
    expect(inside.toLowerCase()).toContain("hello.ts");

    expectGatewayError(
      () => resolveJailedPath(tmpRoot, "../outside.txt"),
      ERROR_CODES.PATH_OUTSIDE_WORKSPACE
    );
    expectGatewayError(
      () => resolveJailedPath(tmpRoot, path.join(outsideDir, "secret.txt")),
      ERROR_CODES.PATH_OUTSIDE_WORKSPACE
    );
    expectGatewayError(
      () => resolveJailedPath(tmpRoot, "\\\\server\\share\\file.txt"),
      ERROR_CODES.PATH_OUTSIDE_WORKSPACE
    );
    expectGatewayError(
      () => resolveJailedPath(tmpRoot, "src/bad\0.ts"),
      ERROR_CODES.PATH_OUTSIDE_WORKSPACE
    );
  });

  it("blocks symlink escapes pointing outside WORKSPACE_ROOT when supported by OS", () => {
    const linkPath = path.join(tmpRoot, "escape-link");
    try {
      fs.symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    } catch {
      // Skip if host policy disallows creating symlinks/junctions
      return;
    }
    expectGatewayError(
      () => resolveJailedPath(tmpRoot, "escape-link/secret.txt"),
      ERROR_CODES.PATH_OUTSIDE_WORKSPACE
    );
  });
});

describe("node-core tools", () => {
  let tmpRoot = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "allincode-node-core-tools-"));
    fs.mkdirSync(path.join(tmpRoot, "src", "nested"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, ".git"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "dist"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "tools"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, ".git", "config"), "ignored", "utf8");
    fs.writeFileSync(path.join(tmpRoot, "node_modules", "pkg", "index.js"), "ignored", "utf8");
    fs.writeFileSync(path.join(tmpRoot, "dist", "out.js"), "ignored", "utf8");
    fs.writeFileSync(path.join(tmpRoot, "tools", "bin.txt"), "ignored", "utf8");
    fs.writeFileSync(
      path.join(tmpRoot, "src", "sample.ts"),
      "line1\nexport const greeting = 'hello';\nline3\nline4\n",
      "utf8"
    );
    fs.writeFileSync(path.join(tmpRoot, "src", "nested", "deep.ts"), "export const deep = true;\n", "utf8");
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("reports node_status accurately", async () => {
    const ctx = createNodeCoreContext({
      workspaceRoot: tmpRoot,
      dockerAvailableFn: async () => false
    });
    const status = await getNodeStatus(ctx);
    expect(status.runtimes.native).toBe(true);
    expect(typeof status.runtimes.docker).toBe("boolean");
    expect(["ready", "daemon_stopped", "not_installed"]).toContain(status.runtimes.docker_status);
    expect(typeof status.runtimes.docker_detail).toBe("string");
    expect(status.runtimes.docker_detail.length).toBeGreaterThan(0);
    expect(status.shell.command_separator).toBe(process.platform === "win32" ? ";" : "&&");
    expect(status.workspace_root.toLowerCase()).toBe(fs.realpathSync(tmpRoot).toLowerCase());
    expect(typeof status.binaries.rg.available).toBe("boolean");
    expect(status.active_session).toBeNull();
  }, 25_000);

  it("handles session_init docker->native fallback and enforces ai_locked policies", async () => {
    const customPolicies = JSON.stringify([
      { tool_key: "cbm", enabled: true, auto_ai_detect: true, ai_locked: true, updated_at: 1 },
      { tool_key: "playwright", enabled: false, auto_ai_detect: true, ai_locked: false, updated_at: 1 },
      { tool_key: "git_push", enabled: false, auto_ai_detect: false, ai_locked: true, updated_at: 1 }
    ]);
    const ctx = createNodeCoreContext({
      workspaceRoot: tmpRoot,
      policiesJson: customPolicies,
      dockerAvailableFn: async () => false
    });

    const session = await runSessionInit(ctx, {
      project_dir: "src",
      languages: ["typescript"],
      runtime: "docker",
      enable: ["playwright", "git_push"],
      disable: ["cbm"]
    });

    expect(session.requested_runtime).toBe("docker");
    expect(session.effective_runtime).toBe("native");
    expect(session.runtime_fallback_warning).toMatch(/native/i);
    expect(session.active).toContain("cbm");
    expect(session.active).toContain("playwright");
    expect(session.disabled).toContain("git_push");
    expect(session.locked_overrides_ignored).toEqual([
      { tool_key: "git_push", requested: "enable", current_enabled: false, reason: "ai_locked" },
      { tool_key: "cbm", requested: "disable", current_enabled: true, reason: "ai_locked" }
    ]);

    await expect(
      runSessionInit(ctx, { project_dir: "../outside", languages: [], runtime: "native" })
    ).rejects.toMatchObject({ code: ERROR_CODES.PATH_OUTSIDE_WORKSPACE });
  });

  it("lists clean fs_tree ignoring .git, node_modules, tools, and dist and respects depth/entry caps", () => {
    const tree = listFsTree(tmpRoot, { max_depth: 3, max_entries: 50 });
    const paths = tree.entries.map((e) => e.path);
    expect(paths).toContain("src");
    expect(paths).toContain("src/sample.ts");
    expect(paths).toContain("src/nested/deep.ts");
    expect(paths.some((p) => p.startsWith(".git") || p.startsWith("node_modules") || p.startsWith("dist") || p.startsWith("tools"))).toBe(false);

    const capped = listFsTree(tmpRoot, { max_depth: 3, max_entries: 2 });
    expect(capped.entries).toHaveLength(2);
    expect(capped.truncated).toBe(true);
  });

  it("reads files with full-file SHA-256 and 1-indexed line slicing", () => {
    const full = readFileSafe(tmpRoot, { path: "src/sample.ts" });
    const expectedSha = sha256HexSync(fs.readFileSync(path.join(tmpRoot, "src", "sample.ts")));
    expect(full.sha256).toBe(expectedSha);
    expect(full.total_lines).toBe(5);

    const sliced = readFileSafe(tmpRoot, { path: "src/sample.ts", start_line: 2, end_line: 3 });
    expect(sliced.content).toBe("export const greeting = 'hello';\nline3");
    expect(sliced.sha256).toBe(expectedSha);
    expect(sliced.start_line).toBe(2);
    expect(sliced.end_line).toBe(3);
  });

  it("performs atomic fs_edit_safe write/replace with SHA-256 checks and request_id idempotency", () => {
    const idem = new Map();

    // 1. Write new nested file
    const w1 = editFileSafe(
      tmpRoot,
      {
        path: "out/new-file.txt",
        mode: "write",
        content: "alpha\nbeta\ngamma\n",
        request_id: "req-1"
      },
      idem
    );
    expect(w1.ok).toBe(true);
    expect(w1.previous_sha256).toBeNull();
    expect(w1.replayed).toBe(false);

    // 2. Idempotent replay returns cached result with replayed: true
    const w1Replay = editFileSafe(
      tmpRoot,
      {
        path: "out/new-file.txt",
        mode: "write",
        content: "alpha\nbeta\ngamma\n",
        request_id: "req-1"
      },
      idem
    );
    expect(w1Replay.replayed).toBe(true);
    expect(w1Replay.sha256).toBe(w1.sha256);

    // 3. Mismatched args with same request_id -> IDEMPOTENCY_CONFLICT
    expectGatewayError(
      () =>
        editFileSafe(
          tmpRoot,
          {
            path: "out/new-file.txt",
            mode: "write",
            content: "different",
            request_id: "req-1"
          },
          idem
        ),
      ERROR_CODES.IDEMPOTENCY_CONFLICT
    );

    // 4. Stale expected_sha256 -> SHA256_MISMATCH
    expectGatewayError(
      () =>
        editFileSafe(
          tmpRoot,
          {
            path: "out/new-file.txt",
            mode: "replace",
            search: "beta",
            replace: "BETA",
            expected_sha256: "0".repeat(64),
            request_id: "req-2"
          },
          idem
        ),
      ERROR_CODES.SHA256_MISMATCH
    );

    // 5. Valid unique replace with matching expected_sha256
    const r1 = editFileSafe(
      tmpRoot,
      {
        path: "out/new-file.txt",
        mode: "replace",
        search: "beta",
        replace: "BETA",
        expected_sha256: w1.sha256,
        request_id: "req-3"
      },
      idem
    );
    expect(r1.previous_sha256).toBe(w1.sha256);
    expect(fs.readFileSync(path.join(tmpRoot, "out", "new-file.txt"), "utf8")).toBe(
      "alpha\nBETA\ngamma\n"
    );

    // 6. Missing or duplicate search snippet fails cleanly
    expectGatewayError(
      () =>
        editFileSafe(
          tmpRoot,
          {
            path: "out/new-file.txt",
            mode: "replace",
            search: "not-present",
            replace: "x",
            request_id: "req-4"
          },
          idem
        ),
      ERROR_CODES.INVALID_PARAMS
    );

    fs.writeFileSync(path.join(tmpRoot, "dup.txt"), "dup dup\n", "utf8");
    expectGatewayError(
      () =>
        editFileSafe(
          tmpRoot,
          {
            path: "dup.txt",
            mode: "replace",
            search: "dup",
            replace: "single",
            request_id: "req-5"
          },
          idem
        ),
      ERROR_CODES.INVALID_PARAMS
    );

    // Zero leftover temp files
    const outFiles = fs.readdirSync(path.join(tmpRoot, "out"));
    expect(outFiles).toEqual(["new-file.txt"]);
  });

  it("runs search_code in text (rg) and ast (ast-grep) modes", async () => {
    const textRes = await searchCode(tmpRoot, {
      mode: "text",
      query: "greeting",
      project_dir: "src"
    });
    expect(textRes.mode).toBe("text");
    if (textRes.mode === "text") {
      expect(textRes.matches).toHaveLength(1);
      expect(textRes.matches[0]).toMatchObject({
        file: "src/sample.ts",
        line: 2,
        column: 14
      });
    }

    const noMatch = await searchCode(tmpRoot, {
      mode: "text",
      query: "definitely_absent_xyz_999",
      project_dir: "src"
    });
    expect(noMatch.matches).toEqual([]);

    const astRes = await searchCode(REPO_ROOT, {
      mode: "ast",
      pattern: "function $NAME($$$ARGS): $RET { $$$BODY }",
      lang: "ts",
      project_dir: "packages/shared/src"
    });
    expect(astRes.mode).toBe("ast");
    if (astRes.mode === "ast") {
      expect(astRes.matches.length).toBeGreaterThan(0);
      expect(astRes.matches.some((m) => m.file === "packages/shared/src/policies.ts")).toBe(true);
      expect(astRes.matches[0]!.start_line).toBeGreaterThanOrEqual(1);
    }
  }, 20_000);

  it("handles CRLF files in fs_read + fs_edit_safe while preserving CRLF line endings", () => {
    const idem = new Map();
    fs.writeFileSync(path.join(tmpRoot, "crlf.txt"), "alpha\r\nbeta\r\ngamma\r\n", "utf8");
    const read = readFileSafe(tmpRoot, { path: "crlf.txt" });
    expect(read.eol).toBe("crlf");
    expect(read.content).toBe("alpha\nbeta\ngamma\n");

    const edited = editFileSafe(
      tmpRoot,
      {
        path: "crlf.txt",
        mode: "replace",
        search: "alpha\nbeta",
        replace: "ALPHA\nBETA",
        expected_sha256: read.sha256,
        request_id: "crlf-req-1"
      },
      idem
    );
    expect(edited.ok).toBe(true);
    expect(fs.readFileSync(path.join(tmpRoot, "crlf.txt"), "utf8")).toBe("ALPHA\r\nBETA\r\ngamma\r\n");
  });

  it("ignores tools/ strictly at workspace root without hiding nested src/tools/ directories", async () => {
    fs.writeFileSync(path.join(tmpRoot, "tools", "root-secret.ts"), "export const markerToken = 1;\n", "utf8");
    const nestedTools = path.join(tmpRoot, "packages", "sub", "src", "tools");
    fs.mkdirSync(nestedTools, { recursive: true });
    fs.writeFileSync(path.join(nestedTools, "helper.ts"), "export const markerToken = 2;\n", "utf8");

    const tree = listFsTree(tmpRoot, { max_depth: 6, max_entries: 100 });
    const treePaths = tree.entries.map((e) => e.path);
    expect(treePaths.some((p) => p.startsWith("tools/"))).toBe(false);
    expect(treePaths).toContain("packages/sub/src/tools/helper.ts");

    const searchRes = await searchCode(tmpRoot, { mode: "text", query: "markerToken" });
    expect(searchRes.mode).toBe("text");
    if (searchRes.mode === "text") {
      const files = searchRes.matches.map((m) => m.file);
      expect(files).not.toContain("tools/root-secret.ts");
      expect(files).toContain("packages/sub/src/tools/helper.ts");
    }
  }, 15_000);

  it("hides logs/, .serena/, and *.local.json files from fs_tree and text search", async () => {
    fs.mkdirSync(path.join(tmpRoot, "logs"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, ".serena"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "configs"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "logs", "bridge.log"), "secretLeakMarker=1\n", "utf8");
    fs.writeFileSync(path.join(tmpRoot, ".serena", "project.yml"), "secretLeakMarker=2\n", "utf8");
    fs.writeFileSync(path.join(tmpRoot, "configs", "tray.local.json"), "{\"token\":\"secretLeakMarker\"}\n", "utf8");
    fs.writeFileSync(path.join(tmpRoot, "configs", "example.json"), "{\"ok\":true}\n", "utf8");

    const tree = listFsTree(tmpRoot, { max_depth: 4, max_entries: 100 });
    const paths = tree.entries.map((e) => e.path);
    expect(paths).toContain("configs/example.json");
    expect(paths.some((p) => p.startsWith("logs") || p.startsWith(".serena") || p.endsWith(".local.json"))).toBe(false);

    const searchRes = await searchCode(tmpRoot, { mode: "text", query: "secretLeakMarker" });
    expect(searchRes.mode).toBe("text");
    if (searchRes.mode === "text") {
      expect(searchRes.matches).toEqual([]);
    }

    // Passing glob: "*.local.json" must be rejected with ACCESS_DENIED (never bypass exclusion)
    await expect(
      searchCode(tmpRoot, {
        mode: "text",
        project_dir: "configs",
        glob: "*.local.json",
        query: "secretLeakMarker"
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.ACCESS_DENIED });

    // Passing a broader glob like "*.json" must still never leak *.local.json
    const broadJsonSearch = await searchCode(tmpRoot, {
      mode: "text",
      project_dir: "configs",
      glob: "*.json",
      query: "secretLeakMarker"
    });
    expect(broadJsonSearch.mode).toBe("text");
    if (broadJsonSearch.mode === "text") {
      expect(broadJsonSearch.matches).toEqual([]);
    }

    // literal=true searches regex metacharacters like "{" cleanly without regex parse errors
    const literalSearch = await searchCode(tmpRoot, {
      mode: "text",
      project_dir: "configs",
      query: "{",
      literal: true
    });
    expect(literalSearch.mode).toBe("text");
    if (literalSearch.mode === "text") {
      expect(literalSearch.matches.some((m) => m.file === "configs/example.json")).toBe(true);
      expect(literalSearch.matches.some((m) => m.file.endsWith(".local.json"))).toBe(false);
    }

    // Direct fs_read and fs_edit_safe must also block *.local.json secret configs
    expectGatewayError(
      () => readFileSafe(tmpRoot, { path: "configs/tray.local.json" }),
      ERROR_CODES.ACCESS_DENIED
    );
    expectGatewayError(
      () =>
        editFileSafe(
          tmpRoot,
          {
            path: "configs/tray.local.json",
            mode: "write",
            content: "{}",
            request_id: "deny-local-json-1"
          },
          new Map()
        ),
      ERROR_CODES.ACCESS_DENIED
    );
  }, 15_000);
});
