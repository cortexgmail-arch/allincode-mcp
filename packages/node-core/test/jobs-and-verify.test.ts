import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ERROR_CODES, GatewayError } from "@allincode/shared";
import {
  JobManager,
  MAX_JOB_LOG_BYTES,
  buildJobArgsHashInput,
  normalizeJobOutputChunk,
  parseNodeTestErrors,
  safeUtf8SliceLength,
  stripAnsi,
  verifyProject
} from "../src/index.js";

describe("JobManager (job_run, job_logs, job_stop)", () => {
  let tmpRoot = "";
  let manager: JobManager;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "allincode-jobs-test-"));
    manager = new JobManager(path.join(tmpRoot, ".job-logs"));
  });

  afterEach(() => {
    manager.disposeAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("completes fast commands within wait_seconds, supports replay, and rejects IDEMPOTENCY_CONFLICT", async () => {
    const cmd = process.platform === "win32" ? 'Write-Output "hello-job"' : 'echo "hello-job"';
    const res = await manager.runJob(tmpRoot, {
      command: cmd,
      project_dir: ".",
      wait_seconds: 5,
      request_id: "job-fast-1"
    });
    expect(res.status).toBe("completed");
    expect(res.exit_code).toBe(0);
    expect(res.eof).toBe(true);
    expect(res.output).toContain("hello-job");

    // Idempotent replay returns existing job state
    const replay = await manager.runJob(tmpRoot, {
      command: cmd,
      project_dir: ".",
      wait_seconds: 5,
      request_id: "job-fast-1"
    });
    expect(replay.job_id).toBe(res.job_id);
    expect(replay.replayed).toBe(true);

    // Mismatched command with same request_id -> IDEMPOTENCY_CONFLICT
    await expect(
      manager.runJob(tmpRoot, {
        command: process.platform === "win32" ? 'Write-Output "other"' : 'echo "other"',
        project_dir: ".",
        request_id: "job-fast-1"
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.IDEMPOTENCY_CONFLICT });

    // Workspace jail enforced on project_dir
    await expect(
      manager.runJob(tmpRoot, {
        command: cmd,
        project_dir: "../outside",
        request_id: "job-escape"
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.PATH_OUTSIDE_WORKSPACE });
  });

  it("streams async logs by byte offset and stops a sleeping subprocess cleanly", async () => {
    const sleepCmd =
      process.platform === "win32"
        ? 'Write-Output "tick-1"; Start-Sleep -Seconds 30; Write-Output "tick-2"'
        : 'echo "tick-1"; sleep 30; echo "tick-2"';

    const started = await manager.runJob(tmpRoot, {
      command: sleepCmd,
      wait_seconds: 1,
      timeout_seconds: 60,
      request_id: "job-sleep-1"
    });
    expect(started.status).toBe("running");
    expect(started.eof).toBe(false);

    // Poll briefly until tick-1 appears in logs
    let chunk1 = "";
    let nextOffset = 0;
    for (let i = 0; i < 20; i++) {
      const logs = await manager.readLogs({ job_id: started.job_id, offset: 0, limit_kb: 1 });
      if (logs.chunk.includes("tick-1")) {
        chunk1 = logs.chunk;
        nextOffset = logs.next_offset;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(chunk1).toContain("tick-1");
    expect(nextOffset).toBeGreaterThan(0);

    // Reading from nextOffset does not repeat tick-1
    const tail = await manager.readLogs({ job_id: started.job_id, offset: nextOffset, limit_kb: 1 });
    expect(tail.chunk).not.toContain("tick-1");

    // Stop kills process tree cleanly
    const stopped = await manager.stopJob(started.job_id);
    expect(stopped.status).toBe("stopped");
    expect(stopped.stopped).toBe(true);

    const afterStop = await manager.readLogs({ job_id: started.job_id, offset: 0, limit_kb: 1 });
    expect(afterStop.status).toBe("stopped");
    expect(afterStop.eof).toBe(true);
  }, 15_000);

  it("includes Docker runtime options in job_run idempotency hash and truncates 4 MB UTF-8 safely without split sequences", async () => {
    // 1. Docker runtime fields distinguish idempotency hashes
    const baseHashInput = buildJobArgsHashInput("pytest", ".", 120, {
      command: "pytest",
      request_id: "h1",
      runtime: "docker",
      image: "allincode-devnode:latest",
      cpu_cores: 2,
      memory_mb: 512,
      network_mode: "none"
    });
    const nativeHashInput = buildJobArgsHashInput("pytest", ".", 120, {
      command: "pytest",
      request_id: "h1",
      runtime: "native"
    });
    const otherImageHashInput = buildJobArgsHashInput("pytest", ".", 120, {
      command: "pytest",
      request_id: "h1",
      runtime: "docker",
      image: "python:3.12-slim",
      cpu_cores: 2,
      memory_mb: 512,
      network_mode: "none"
    });
    expect(baseHashInput).not.toEqual(nativeHashInput);
    expect(baseHashInput).not.toEqual(otherImageHashInput);

    // 2. safeUtf8SliceLength never splits a trailing 4-byte emoji (😀 = F0 9F 98 80)
    const emojiBuf = Buffer.from("abc😀", "utf8"); // 3 + 4 = 7 bytes
    expect(safeUtf8SliceLength(emojiBuf.subarray(0, 5), true)).toBe(3);
    expect(safeUtf8SliceLength(emojiBuf.subarray(0, 7), true)).toBe(7);

    // 3. Real JobManager truncation at MAX_JOB_LOG_BYTES with multi-byte UTF-8 input
    const nodeCmd = `node -e "process.stdout.write('é'.repeat(2300000))"`;
    const res = await manager.runJob(tmpRoot, {
      command: nodeCmd,
      project_dir: ".",
      wait_seconds: 10,
      request_id: "job-utf8-4mb"
    });
    expect(res.status).toBe("completed");
    expect(res.total_bytes).toBeLessThanOrEqual(MAX_JOB_LOG_BYTES);

    const head = await manager.readLogs({ job_id: res.job_id, offset: 0, limit_kb: 1 });
    expect(head.truncated).toBe(true);
    let offset = 0;
    let fullLog = "";
    for (let i = 0; i < 64; i++) {
      const part = await manager.readLogs({ job_id: res.job_id, offset, limit_kb: 128 });
      fullLog += part.chunk;
      offset = part.next_offset;
      if (part.eof) break;
    }
    expect(fullLog).toContain("[...LOG TRUNCATED AT 4 MB...]");
    expect(fullLog).not.toContain("\uFFFD");
  }, 20_000);

  it("applies smart wait_seconds backpressure when 2+ jobs are already running concurrently", async () => {
    const sleepCmd =
      process.platform === "win32"
        ? "Start-Sleep -Seconds 20"
        : "sleep 20";

    const j1 = await manager.runJob(tmpRoot, {
      command: sleepCmd,
      wait_seconds: 0,
      timeout_seconds: 30,
      request_id: "job-bp-1"
    });
    const j2 = await manager.runJob(tmpRoot, {
      command: sleepCmd,
      wait_seconds: 0,
      timeout_seconds: 30,
      request_id: "job-bp-2"
    });
    expect(j1.status).toBe("running");
    expect(j2.status).toBe("running");

    const startedAt = Date.now();
    const j3 = await manager.runJob(tmpRoot, {
      command: sleepCmd,
      wait_seconds: 10,
      timeout_seconds: 30,
      request_id: "job-bp-3"
    });
    const elapsedMs = Date.now() - startedAt;

    expect(j3.status).toBe("running");
    // Backpressure clamps wait_seconds from 10s down to <= 1s under concurrent load
    expect(elapsedMs).toBeLessThan(4000);

    await Promise.all([
      manager.stopJob(j1.job_id),
      manager.stopJob(j2.job_id),
      manager.stopJob(j3.job_id)
    ]);
  }, 15_000);

  it("normalizes UTF-16LE process output (e.g. wsl.exe) to clean UTF-8 without null bytes", async () => {
    // 1. BOM-less UTF-16LE (wsl.exe style)
    const wslRaw = Buffer.from("Usage: wsl.exe [Argument]\r\n", "utf16le");
    expect(wslRaw.includes(0x00)).toBe(true);
    const wslNormalized = normalizeJobOutputChunk(wslRaw).toString("utf8");
    expect(wslNormalized).toBe("Usage: wsl.exe [Argument]\r\n");
    expect(wslNormalized).not.toContain("\u0000");

    // 2. UTF-16LE with BOM (FF FE)
    const bomRaw = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("سلام WSL\n", "utf16le")]);
    expect(normalizeJobOutputChunk(bomRaw).toString("utf8")).toBe("سلام WSL\n");

    // 3. Mixed ASCII + embedded UTF-16LE fragments (e.g. PowerShell interpolating wsl.exe)
    const mixedRaw = Buffer.concat([
      Buffer.from("wsl -l -q -> [", "utf8"),
      Buffer.from("Ubuntu", "utf16le"),
      Buffer.from("]\r\n", "utf8")
    ]);
    const mixedNormalized = normalizeJobOutputChunk(mixedRaw).toString("utf8");
    expect(mixedNormalized).toBe("wsl -l -q -> [Ubuntu]\r\n");
    expect(mixedNormalized).not.toContain("\u0000");

    // 4. Regular UTF-8 (ASCII + emoji + Persian) is returned untouched
    const utf8Raw = Buffer.from("hello سلام 😀\n", "utf8");
    expect(normalizeJobOutputChunk(utf8Raw)).toBe(utf8Raw);

    // 5. End-to-end JobManager run emitting raw UTF-16LE stdout + stopJob on finished job
    const nodeCmd = `node -e "process.stdout.write(Buffer.from('Usage: wsl.exe --install\\r\\n', 'utf16le'))"`;
    const res = await manager.runJob(tmpRoot, {
      command: nodeCmd,
      project_dir: ".",
      wait_seconds: 10,
      request_id: "job-utf16le-1"
    });
    expect(res.status).toBe("completed");
    expect(res.output).toContain("Usage: wsl.exe --install");
    expect(res.output).not.toContain("\u0000");

    const logs = await manager.readLogs({ job_id: res.job_id, offset: 0, limit_kb: 4 });
    expect(logs.chunk).toContain("Usage: wsl.exe --install");
    expect(logs.chunk).not.toContain("\u0000");

    const stopFinished = await manager.stopJob(res.job_id);
    expect(stopFinished.stopped).toBe(false);
    expect(stopFinished.already_finished).toBe(true);
  }, 15_000);

  it("reports status='timed_out' on timeout and appends zero bytes after the timeout marker", async () => {
    const cmd =
      process.platform === "win32"
        ? 'Write-Output "before-timeout"; Start-Sleep -Seconds 15; Write-Output "after-timeout"'
        : 'echo "before-timeout"; sleep 15; echo "after-timeout"';

    const res = await manager.runJob(tmpRoot, {
      command: cmd,
      wait_seconds: 8,
      timeout_seconds: 2,
      request_id: "job-timeout-status-1"
    });
    expect(res.status).toBe("timed_out");
    expect(res.timed_out).toBe(true);
    expect(res.output ?? "").toContain("[job timed out after 2s]");
    const markerIdx = (res.output ?? "").indexOf("[job timed out after 2s]");
    const trailing = (res.output ?? "").slice(markerIdx + "[job timed out after 2s]".length).trim();
    expect(trailing).toBe("");

    const logs = await manager.readLogs({ job_id: res.job_id, offset: 0, limit_kb: 4 });
    expect(logs.status).toBe("timed_out");
    expect(logs.eof).toBe(true);
    expect(logs.chunk).not.toContain("after-timeout");
  }, 15_000);

  it("injects PYTHONUNBUFFERED=1 and NO_COLOR=1 into child env for live unbuffered streaming", async () => {
    const cmd = `node -e "console.log(process.env.PYTHONUNBUFFERED + ':' + process.env.NO_COLOR + ':' + process.env.FORCE_COLOR)"`;
    const res = await manager.runJob(tmpRoot, {
      command: cmd,
      wait_seconds: 8,
      request_id: "job-env-unbuffered-1"
    });
    expect(res.status).toBe("completed");
    expect(res.output ?? "").toContain("1:1:0");
  }, 15_000);

  it("strips ANSI escape codes by default in job_run and job_logs while preserving exact raw byte offsets", async () => {
    const cmd = `node -e "process.stdout.write('\\x1b[32mPASS\\x1b[39m\\n')"`;
    const res = await manager.runJob(tmpRoot, {
      command: cmd,
      wait_seconds: 8,
      request_id: "job-ansi-strip-1"
    });
    expect(res.status).toBe("completed");
    expect(res.output).toContain("PASS");
    expect(res.output).not.toContain("\u001b[");

    const stripped = await manager.readLogs({ job_id: res.job_id, offset: 0, limit_kb: 4 });
    expect(stripped.chunk).toContain("PASS");
    expect(stripped.chunk).not.toContain("\u001b[");

    const raw = await manager.readLogs({ job_id: res.job_id, offset: 0, limit_kb: 4, strip_ansi: false });
    expect(raw.chunk).toContain("\u001b[32mPASS\u001b[39m");
    // Raw byte offset tracking stays identical regardless of strip_ansi
    expect(stripped.next_offset).toBe(raw.next_offset);
    expect(stripped.total_bytes).toBe(raw.total_bytes);
  }, 15_000);

  it("supports ordered commands[] array with fail-fast stop_on_error (default true) preserving exact non-zero exit_code", async () => {
    const resFail = await manager.runJob(tmpRoot, {
      commands: [
        `node -e "console.log('step-1')"`,
        `node -e "console.log('step-2-fail'); process.exit(7)"`,
        `node -e "console.log('step-3-should-not-run')"`
      ],
      wait_seconds: 8,
      request_id: "job-commands-failfast-1"
    });
    expect(resFail.status).toBe("failed");
    expect(resFail.exit_code).toBe(7);
    expect(resFail.output ?? "").toContain("step-1");
    expect(resFail.output ?? "").toContain("step-2-fail");
    expect(resFail.output ?? "").not.toContain("step-3-should-not-run");

    const resContinue = await manager.runJob(tmpRoot, {
      commands: [
        `node -e "console.log('c-step-1'); process.exit(3)"`,
        `node -e "console.log('c-step-2-ran')"`
      ],
      stop_on_error: false,
      wait_seconds: 8,
      request_id: "job-commands-continue-1"
    });
    expect(resContinue.status).toBe("completed");
    expect(resContinue.exit_code).toBe(0);
    expect(resContinue.output ?? "").toContain("c-step-1");
    expect(resContinue.output ?? "").toContain("c-step-2-ran");
  }, 15_000);

  it("long-polls job_logs with wait_seconds and wakes immediately when delayed output arrives", async () => {
    const cmd = `node -e "setTimeout(() => console.log('delayed-hello'), 600)"`;
    const started = await manager.runJob(tmpRoot, {
      command: cmd,
      wait_seconds: 0,
      timeout_seconds: 30,
      request_id: "job-longpoll-1"
    });
    expect(started.status).toBe("running");

    const t0 = Date.now();
    const polled = await manager.readLogs({
      job_id: started.job_id,
      offset: 0,
      limit_kb: 4,
      wait_seconds: 10
    });
    const elapsedMs = Date.now() - t0;
    expect(polled.chunk).toContain("delayed-hello");
    // Must wake promptly on data rather than waiting the full 10s
    expect(elapsedMs).toBeLessThan(5000);
  }, 15_000);

  it("lists running and finished jobs newest-first via job_list with status filtering and limit", async () => {
    const done = await manager.runJob(tmpRoot, {
      command: `node -e "console.log('quick-done')"`,
      wait_seconds: 8,
      request_id: "job-list-done-1"
    });
    expect(done.status).toBe("completed");

    const sleepCmd = process.platform === "win32" ? "Start-Sleep -Seconds 20" : "sleep 20";
    const running = await manager.runJob(tmpRoot, {
      command: sleepCmd,
      wait_seconds: 0,
      timeout_seconds: 30,
      request_id: "job-list-run-1"
    });
    expect(running.status).toBe("running");

    const all = manager.listJobs();
    expect(all.total_count).toBe(2);
    expect(all.running_count).toBe(1);
    expect(all.jobs[0]!.job_id).toBe(running.job_id);
    expect(all.jobs[1]!.job_id).toBe(done.job_id);

    const onlyRunning = manager.listJobs({ status: "running" });
    expect(onlyRunning.jobs).toHaveLength(1);
    expect(onlyRunning.jobs[0]!.job_id).toBe(running.job_id);

    const onlyFinished = manager.listJobs({ status: "finished", limit: 1 });
    expect(onlyFinished.jobs).toHaveLength(1);
    expect(onlyFinished.jobs[0]!.job_id).toBe(done.job_id);

    await manager.stopJob(running.job_id);
  }, 15_000);
});

describe("verify_project", () => {
  let tmpRoot = "";

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "allincode-verify-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("verifies a real Python fixture (failing lint/test -> compact errors, then clean pass)", async () => {
    const pyDir = path.join(tmpRoot, "py-proj");
    fs.mkdirSync(pyDir, { recursive: true });
    fs.writeFileSync(
      path.join(pyDir, "pyproject.toml"),
      `[project]\nname = "sample"\nversion = "0.1.0"\nrequires-python = ">=3.11"\n`,
      "utf8"
    );

    // 1. Failing Python fixture (unused import, bad formatting, type error, failing test)
    fs.writeFileSync(
      path.join(pyDir, "app.py"),
      `import os\n\ndef add(a: int, b: int)->int:\n  return "bad"\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(pyDir, "test_app.py"),
      `from app import add\n\ndef test_add() -> None:\n    assert add(2, 3) == 5\n`,
      "utf8"
    );

    const failRes = await verifyProject(tmpRoot, { project_dir: "py-proj", max_errors: 25, wait_seconds: 20 });
    expect(failRes.stack).toBe("python");
    const ruffCheck = failRes.gates.find((g) => g.name === "ruff_check")!;
    const pytestGate = failRes.gates.find((g) => g.name === "pytest")!;
    if (ruffCheck.status === "skipped" || pytestGate.status === "skipped") {
      // On hosts without ruff/pytest on PATH, verify_project skips missing gates gracefully.
      expect(ruffCheck.reason ?? pytestGate.reason).toBeTruthy();
      return;
    }
    expect(failRes.ok).toBe(false);
    expect(ruffCheck.status).toBe("failed");
    expect(ruffCheck.error_count).toBeGreaterThan(0);
    expect(pytestGate.status).toBe("failed");

    // 2. Clean passing Python fixture
    fs.writeFileSync(
      path.join(pyDir, "app.py"),
      `def add(a: int, b: int) -> int:\n    return a + b\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(pyDir, "test_app.py"),
      `from app import add\n\n\ndef test_add() -> None:\n    assert add(2, 3) == 5\n`,
      "utf8"
    );

    const passRes = await verifyProject(tmpRoot, { project_dir: "py-proj", max_errors: 25, wait_seconds: 20 });
    expect(passRes.stack).toBe("python");
    expect(passRes.ok).toBe(true);
    expect(passRes.gates.every((g) => g.status === "passed")).toBe(true);
  }, 30_000);

  it("skips missing cargo gates gracefully instead of crashing", async () => {
    const rsDir = path.join(tmpRoot, "rs-proj");
    fs.mkdirSync(rsDir, { recursive: true });
    fs.writeFileSync(
      path.join(rsDir, "Cargo.toml"),
      `[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n`,
      "utf8"
    );
    const res = await verifyProject(tmpRoot, { project_dir: "rs-proj" });
    expect(res.stack).toBe("rust");
    // On hosts without cargo all gates are skipped (ok: true); if cargo IS installed this stays valid too.
    expect(res.gates.some((g) => g.name === "cargo_check")).toBe(true);
    for (const g of res.gates) {
      if (g.status === "skipped") {
        expect(g.reason).toBeTruthy();
      }
    }
  });

  it("rejects pytest_target path escapes outside WORKSPACE_ROOT", async () => {
    const pyDir = path.join(tmpRoot, "py-sec");
    fs.mkdirSync(pyDir, { recursive: true });
    fs.writeFileSync(path.join(pyDir, "pyproject.toml"), `[project]\nname = "sec"\nversion = "0.1.0"\n`, "utf8");
    await expect(
      verifyProject(tmpRoot, { project_dir: "py-sec", pytest_target: "../../outside.py" })
    ).rejects.toBeInstanceOf(GatewayError);
  });

  it("strips ANSI codes and parses Vitest FAIL blocks without matching timestamps", () => {
    const vitestOutput = [
      "\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m packages/node-core/test/node-core.test.ts > node-core tools > runs search_code",
      "\u001b[31mGatewayError: ripgrep search failed: ENOENT\u001b[39m",
      " \u001b[36m❯ packages/node-core/test/node-core.test.ts:309:12\u001b[39m",
      "\u001b[2m   Start at \u001b[22m 00:51:10"
    ].join("\n");

    expect(stripAnsi("\u001b[2m Start at \u001b[22m 00:51:10")).toBe(" Start at  00:51:10");
    const parsed = parseNodeTestErrors(vitestOutput);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      file: "packages/node-core/test/node-core.test.ts",
      line: 309,
      rule: "test"
    });
    expect(parsed[0]!.message).toContain("runs search_code");
    expect(parsed[0]!.message).toContain("ripgrep search failed");
  });
});
