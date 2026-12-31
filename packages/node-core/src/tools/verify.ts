import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ERROR_CODES, GatewayError } from "@allincode/shared";
import { resolveJailedPath, toWorkspaceRelativePosix } from "../security/workspace.js";

const execFileAsync = promisify(execFile);

export type VerifyStack = "auto" | "python" | "rust" | "node";

export interface VerifyErrorItem {
  file?: string;
  line?: number;
  rule?: string;
  message: string;
}

export interface VerifyGateResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  duration_ms: number;
  error_count: number;
  errors: VerifyErrorItem[];
  reason?: string;
}

export interface VerifyProjectResult {
  ok: boolean | null;
  status?: "completed" | "running";
  verify_id?: string;
  stack: "python" | "rust" | "node";
  project_dir: string;
  total_duration_ms: number;
  gates: VerifyGateResult[];
  truncated: boolean;
}

export interface VerifyProjectInput {
  project_dir?: string;
  stack?: VerifyStack;
  max_errors?: number;
  pytest_target?: string;
  wait_seconds?: number;
  verify_id?: string;
}

interface AsyncVerifyRecord {
  verifyId: string;
  stack: "python" | "rust" | "node";
  projectDir: string;
  startedAt: number;
  completedGates: VerifyGateResult[];
  result: VerifyProjectResult | null;
  error: Error | null;
  donePromise: Promise<void>;
}

const activeVerifyJobs = new Map<string, AsyncVerifyRecord>();
const MAX_VERIFY_HISTORY = 32;

interface ExecResult {
  exitCode: number | null;
  enoent: boolean;
  output: string;
  durationMs: number;
}

export function stripAnsi(text: string): string {
  // Strip CSI / OSC ANSI escape sequences so tool output parsers never match color codes.
  return text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
}

async function runGateCommand(
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs = 120_000
): Promise<ExecResult> {
  const start = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(executable, args, {
      cwd,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      shell: process.platform === "win32" && executable === "npm"
    });
    return {
      exitCode: 0,
      enoent: false,
      output: stripAnsi(`${stdout}\n${stderr}`).trim(),
      durationMs: Date.now() - start
    };
  } catch (err) {
    const e = err as {
      code?: string | number;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const isNotFound =
      e.code === "ENOENT" ||
      (typeof e.stderr === "string" && /is not recognized as an internal or external command/i.test(e.stderr));
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      enoent: isNotFound,
      output: stripAnsi(
        `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${isNotFound ? "" : (e.stdout || e.stderr ? "" : (e.message ?? ""))}`
      ).trim(),
      durationMs: Date.now() - start
    };
  }
}

function cleanMessage(line: string): string {
  return line.trim().slice(0, 240);
}

function parseRuffFormatErrors(output: string): VerifyErrorItem[] {
  const items: VerifyErrorItem[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    const match = /^Would reformat:\s+(.+)$/i.exec(line);
    if (match) {
      items.push({ file: match[1]!.replace(/\\/g, "/"), rule: "format", message: "Would reformat" });
    }
  }
  if (items.length === 0 && output.trim().length > 0) {
    items.push({ rule: "format", message: cleanMessage(output.split(/\r?\n/)[0]!) });
  }
  return items;
}

function looksLikeSourceFile(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || /\s{2,}/.test(trimmed)) return false;
  if (/^(Start at|Duration|Time|Date)\b/i.test(trimmed)) return false;
  // Require a path separator or file extension (e.g. .ts, .py, .rs, .js, .tsx)
  return /[\\/]/.test(trimmed) || /\.[a-z0-9]{1,8}$/i.test(trimmed);
}

function parseFileLineRuleErrors(output: string): VerifyErrorItem[] {
  const cleanOutput = stripAnsi(output);
  const items: VerifyErrorItem[] = [];
  for (const raw of cleanOutput.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // Matches `path/file.py:12:5: F401 unused import` or `src/main.rs:10:5: error[E0425]: ...`
    const m = /^(.+?):(\d+)(?::\d+)?:\s*([A-Z]+\d+|error(?:\[[^\]]+\])?|warning(?:\[[^\]]+\])?)?:?\s*(.+)$/.exec(
      line
    );
    if (m && looksLikeSourceFile(m[1]!) && !/^\d+$/.test(m[4]!.trim())) {
      const rule = m[3]?.trim();
      items.push({
        file: m[1]!.replace(/\\/g, "/"),
        line: Number.parseInt(m[2]!, 10),
        ...(rule ? { rule } : {}),
        message: cleanMessage(m[4]!)
      });
    }
  }
  if (items.length === 0) {
    const fallbackLines = cleanOutput
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^Found \d+ error/i.test(l));
    if (fallbackLines.length > 0) {
      items.push({ message: cleanMessage(fallbackLines[0]!) });
    }
  }
  return items;
}

function parseTyOrMypyErrors(output: string): VerifyErrorItem[] {
  const items: VerifyErrorItem[] = [];
  const lines = output.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    // ty concise/default: `error[invalid-return-type]: ...` followed by `--> file.py:line:col`
    const tyHead = /^(error|warning)\[([^\]]+)\]:\s*(.+)$/.exec(line);
    if (tyHead) {
      let file: string | undefined;
      let lineNo: number | undefined;
      for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
        const loc = /-->\s+(.+?):(\d+)(?::\d+)?/.exec(lines[j]!);
        if (loc) {
          file = loc[1]!.replace(/\\/g, "/");
          lineNo = Number.parseInt(loc[2]!, 10);
          break;
        }
      }
      items.push({
        ...(file ? { file } : {}),
        ...(lineNo !== undefined ? { line: lineNo } : {}),
        rule: tyHead[2]!,
        message: cleanMessage(tyHead[3]!)
      });
      continue;
    }
    // mypy or concise `file:line:col: error: ...`
    const m = /^(.+?):(\d+)(?::\d+)?:\s*(error|warning)(?:\[([^\]]+)\])?:\s*(.+)$/.exec(line);
    if (m) {
      items.push({
        file: m[1]!.replace(/\\/g, "/"),
        line: Number.parseInt(m[2]!, 10),
        rule: m[4] ?? m[3]!,
        message: cleanMessage(m[5]!)
      });
    }
  }
  if (items.length === 0) {
    const fallback = lines.map((l) => l.trim()).find((l) => l.length > 0 && !/^Found \d+/i.test(l));
    if (fallback) {
      items.push({ message: cleanMessage(fallback) });
    }
  }
  return items;
}

function parsePytestErrors(output: string): VerifyErrorItem[] {
  const items: VerifyErrorItem[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^FAILED\s+/.test(line) || /^ERROR\s+/.test(line)) {
      const m = /^(?:FAILED|ERROR)\s+([^\s]+)(?:\s+-\s+(.+))?$/.exec(line);
      if (m) {
        items.push({
          file: m[1]!.replace(/\\/g, "/"),
          rule: "pytest",
          message: cleanMessage(m[2] ?? line)
        });
      }
    }
  }
  if (items.length === 0) {
    const fallback = output
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /AssertionError|SyntaxError|ModuleNotFoundError|ImportError|no tests ran/i.test(l));
    if (fallback) {
      items.push({ rule: "pytest", message: cleanMessage(fallback) });
    } else if (output.trim().length > 0) {
      items.push({ rule: "pytest", message: cleanMessage(output.split(/\r?\n/)[0]!) });
    }
  }
  return items;
}

export function parseNodeTestErrors(output: string): VerifyErrorItem[] {
  const cleanOutput = stripAnsi(output);
  const lines = cleanOutput.split(/\r?\n/);
  const items: VerifyErrorItem[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    // Vitest / Jest failure header: `FAIL packages/foo/bar.test.ts > suite > test name`
    const failMatch = /^FAIL\s+([^\s>]+)(?:\s*>\s*(.+))?$/.exec(line);
    if (failMatch) {
      const file = failMatch[1]!.replace(/\\/g, "/");
      const testName = failMatch[2]?.trim();
      let detail = "";
      let lineNo: number | undefined;
      for (let j = i + 1; j < Math.min(i + 15, lines.length); j++) {
        const next = lines[j]!.trim();
        if (!next) continue;
        if (/^FAIL\s+/.test(next) || /^⎯+/.test(next)) break;
        if (!detail && /^(AssertionError|Error|TypeError|RangeError|ReferenceError|GatewayError|SyntaxError|Expected|FAIL):?/i.test(next)) {
          detail = next;
        }
        const loc = /^[❯>]\s+(.+?):(\d+)(?::\d+)?/.exec(next);
        if (loc && lineNo === undefined) {
          lineNo = Number.parseInt(loc[2]!, 10);
        }
      }
      const combinedMsg = [testName, detail].filter(Boolean).join(" — ") || line;
      items.push({
        file,
        ...(lineNo !== undefined ? { line: lineNo } : {}),
        rule: "test",
        message: cleanMessage(combinedMsg)
      });
    }
  }

  if (items.length > 0) {
    return items;
  }
  return parseGenericErrors(cleanOutput, "test");
}

function parseGenericErrors(output: string, rule: string): VerifyErrorItem[] {
  const cleanOutput = stripAnsi(output);
  const lines = cleanOutput
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const tsMatched = parseFileLineRuleErrors(cleanOutput);
  if (tsMatched.length > 0 && tsMatched[0]?.file) {
    return tsMatched;
  }
  return lines.slice(0, 10).map((l) => ({ rule, message: cleanMessage(l) }));
}

function detectStack(targetDir: string, requested: VerifyStack): "python" | "rust" | "node" {
  if (requested !== "auto") {
    return requested;
  }
  if (
    fs.existsSync(path.join(targetDir, "pyproject.toml")) ||
    fs.existsSync(path.join(targetDir, "requirements.txt")) ||
    fs.existsSync(path.join(targetDir, "setup.py"))
  ) {
    return "python";
  }
  if (fs.existsSync(path.join(targetDir, "Cargo.toml"))) {
    return "rust";
  }
  if (fs.existsSync(path.join(targetDir, "package.json"))) {
    return "node";
  }
  try {
    const entries = fs.readdirSync(targetDir);
    if (entries.some((name) => name.endsWith(".py"))) {
      return "python";
    }
  } catch {
    // Ignore read errors and fall through to error below
  }
  throw new GatewayError(
    ERROR_CODES.INVALID_PARAMS,
    "Could not auto-detect project stack (no pyproject.toml, *.py, Cargo.toml, or package.json found)."
  );
}

async function executeVerifyGates(
  workspaceRoot: string,
  targetDir: string,
  relProjectDir: string,
  stack: "python" | "rust" | "node",
  input: VerifyProjectInput,
  gates: VerifyGateResult[],
  totalStart: number,
  verifyId: string
): Promise<VerifyProjectResult> {
  const maxErrors = Math.min(Math.max(1, Math.trunc(input.max_errors ?? 25)), 100);
  let remainingBudget = maxErrors;
  let truncated = false;

  const pushGate = (
    name: string,
    res: ExecResult,
    missingToolReason: string,
    parseErrors: (out: string) => VerifyErrorItem[]
  ): void => {
    if (res.enoent) {
      gates.push({
        name,
        status: "skipped",
        duration_ms: res.durationMs,
        error_count: 0,
        errors: [],
        reason: missingToolReason
      });
      return;
    }
    if (res.exitCode === 0) {
      gates.push({
        name,
        status: "passed",
        duration_ms: res.durationMs,
        error_count: 0,
        errors: []
      });
      return;
    }
    const parsed = parseErrors(res.output);
    const keep = Math.max(0, Math.min(parsed.length, remainingBudget));
    if (keep < parsed.length) {
      truncated = true;
    }
    remainingBudget -= keep;
    gates.push({
      name,
      status: "failed",
      duration_ms: res.durationMs,
      error_count: parsed.length,
      errors: parsed.slice(0, keep)
    });
  };

  if (stack === "python") {
    const fmt = await runGateCommand("ruff", ["format", "--check", "."], targetDir);
    pushGate("ruff_format", fmt, "ruff is not installed on this host.", parseRuffFormatErrors);

    const lint = await runGateCommand("ruff", ["check", "--output-format=concise", "."], targetDir);
    pushGate("ruff_check", lint, "ruff is not installed on this host.", parseFileLineRuleErrors);

    let typeRes = await runGateCommand("ty", ["check"], targetDir);
    let typeGateName = "ty_check";
    if (typeRes.enoent) {
      const mypyRes = await runGateCommand("mypy", ["."], targetDir);
      if (!mypyRes.enoent) {
        typeRes = mypyRes;
        typeGateName = "mypy";
      }
    }
    pushGate(typeGateName, typeRes, "Neither ty nor mypy is installed on this host.", parseTyOrMypyErrors);

    const pytestArgs = ["-q", "--tb=short"];
    if (input.pytest_target && input.pytest_target.trim().length > 0) {
      // Jail pytest_target inside WORKSPACE_ROOT before execution
      const safeTarget = resolveJailedPath(workspaceRoot, path.resolve(targetDir, input.pytest_target.trim()), {
        allowRoot: false
      });
      pytestArgs.push(path.relative(targetDir, safeTarget));
    }
    const testRes = await runGateCommand("pytest", pytestArgs, targetDir);
    // pytest exit code 5 means "no tests collected" — report passed with note or failed? Keep skipped if none
    if (!testRes.enoent && testRes.exitCode === 5) {
      gates.push({
        name: "pytest",
        status: "skipped",
        duration_ms: testRes.durationMs,
        error_count: 0,
        errors: [],
        reason: "No pytest tests were collected (exit code 5)."
      });
    } else {
      pushGate("pytest", testRes, "pytest is not installed on this host.", parsePytestErrors);
    }
  } else if (stack === "rust") {
    const fmt = await runGateCommand("cargo", ["fmt", "--check"], targetDir);
    pushGate("cargo_fmt", fmt, "cargo is not installed on this host.", (out) =>
      parseGenericErrors(out, "cargo_fmt")
    );

    const clippy = await runGateCommand("cargo", ["clippy", "--message-format=short"], targetDir);
    pushGate("cargo_clippy", clippy, "cargo is not installed on this host.", parseFileLineRuleErrors);

    const check = await runGateCommand("cargo", ["check", "--message-format=short"], targetDir);
    pushGate("cargo_check", check, "cargo is not installed on this host.", parseFileLineRuleErrors);

    const testRes = await runGateCommand("cargo", ["test", "--quiet"], targetDir);
    pushGate("cargo_test", testRes, "cargo is not installed on this host.", (out) =>
      parseGenericErrors(out, "cargo_test")
    );
  } else {
    const pkgPath = path.join(targetDir, "package.json");
    let scripts: Record<string, string> = {};
    if (fs.existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
          scripts?: Record<string, string>;
        };
        scripts = parsed.scripts ?? {};
      } catch {
        scripts = {};
      }
    }

    if (scripts.typecheck) {
      const tc = await runGateCommand("npm", ["run", "typecheck"], targetDir);
      pushGate("npm_typecheck", tc, "npm is not installed on this host.", (out) =>
        parseGenericErrors(out, "typecheck")
      );
    } else {
      gates.push({
        name: "npm_typecheck",
        status: "skipped",
        duration_ms: 0,
        error_count: 0,
        errors: [],
        reason: "No 'typecheck' script defined in package.json."
      });
    }

    if (scripts.test) {
      const t = await runGateCommand("npm", ["test"], targetDir);
      pushGate("npm_test", t, "npm is not installed on this host.", parseNodeTestErrors);
    } else {
      gates.push({
        name: "npm_test",
        status: "skipped",
        duration_ms: 0,
        error_count: 0,
        errors: [],
        reason: "No 'test' script defined in package.json."
      });
    }
  }

  const ok = gates.every((g) => g.status !== "failed");
  return {
    ok,
    status: "completed",
    verify_id: verifyId,
    stack,
    project_dir: relProjectDir,
    total_duration_ms: Date.now() - totalStart,
    gates,
    truncated
  };
}

export async function verifyProject(
  workspaceRoot: string,
  input: VerifyProjectInput = {}
): Promise<VerifyProjectResult> {
  const waitSeconds = Math.min(Math.max(0, input.wait_seconds ?? 8), 20);

  if (input.verify_id) {
    const existing = activeVerifyJobs.get(input.verify_id);
    if (!existing) {
      throw new GatewayError(ERROR_CODES.INVALID_PARAMS, `Unknown verify_id '${input.verify_id}'.`);
    }
    if (!existing.result && !existing.error && waitSeconds > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        existing.donePromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitSeconds * 1000);
        })
      ]);
      if (timer) clearTimeout(timer);
    }
    if (existing.error) throw existing.error;
    if (existing.result) return existing.result;
    return {
      ok: null,
      status: "running",
      verify_id: existing.verifyId,
      stack: existing.stack,
      project_dir: existing.projectDir,
      total_duration_ms: Date.now() - existing.startedAt,
      gates: [...existing.completedGates],
      truncated: false
    };
  }

  const totalStart = Date.now();
  const targetDir = resolveJailedPath(workspaceRoot, input.project_dir ?? ".", { allowRoot: true });
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    throw new GatewayError(
      ERROR_CODES.INVALID_PARAMS,
      `project_dir '${input.project_dir ?? "."}' is not an existing directory.`
    );
  }
  const relProjectDir = toWorkspaceRelativePosix(workspaceRoot, targetDir) || ".";
  const stack = detectStack(targetDir, input.stack ?? "auto");

  if (activeVerifyJobs.size >= MAX_VERIFY_HISTORY) {
    for (const [k, rec] of activeVerifyJobs.entries()) {
      if (rec.result !== null || rec.error !== null) {
        activeVerifyJobs.delete(k);
        if (activeVerifyJobs.size < MAX_VERIFY_HISTORY) break;
      }
    }
  }

  const verifyId = `ver_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const completedGates: VerifyGateResult[] = [];
  const record: AsyncVerifyRecord = {
    verifyId,
    stack,
    projectDir: relProjectDir,
    startedAt: totalStart,
    completedGates,
    result: null,
    error: null,
    donePromise: Promise.resolve()
  };

  record.donePromise = executeVerifyGates(
    workspaceRoot,
    targetDir,
    relProjectDir,
    stack,
    input,
    completedGates,
    totalStart,
    verifyId
  )
    .then((res) => {
      record.result = res;
    })
    .catch((err: unknown) => {
      record.error = err instanceof Error ? err : new Error(String(err));
    });

  let runningVerifyCount = 0;
  for (const rec of activeVerifyJobs.values()) {
    if (rec.result === null && rec.error === null) {
      runningVerifyCount++;
    }
  }

  activeVerifyJobs.set(verifyId, record);

  const effectiveWaitSeconds = runningVerifyCount >= 1 ? Math.min(waitSeconds, 2) : waitSeconds;
  if (effectiveWaitSeconds > 0) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      record.donePromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, effectiveWaitSeconds * 1000);
      })
    ]);
    if (timer) clearTimeout(timer);
  }

  if (record.error) throw record.error;
  if (record.result) return record.result;
  return {
    ok: null,
    status: "running",
    verify_id: verifyId,
    stack,
    project_dir: relProjectDir,
    total_duration_ms: Date.now() - totalStart,
    gates: [...completedGates],
    truncated: false
  };
}
