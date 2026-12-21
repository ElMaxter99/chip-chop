import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopChildTree } from "../process-tree.js";
import { needsShell, quoteForCmd } from "../tools.js";

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface CliRequest {
  /** Absolute path, already located with `resolveCommand`. */
  path: string;
  args: string[];
  /** The prompt always travels by stdin: arguments are visible in the process list. */
  stdin?: string;
  env?: Record<string, string>;
  timeoutMs: number;
}

export interface CliResult {
  end: "exited" | "not-started" | "timeout" | "cancelled" | "output-too-large";
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs a CLI in an empty temporary folder, so neither the repository nor its instruction files are
 * around. Never rejects and never logs: prompts and answers may carry source code.
 */
export async function runCli(request: CliRequest, signal?: AbortSignal): Promise<CliResult> {
  if (signal?.aborted) return { end: "cancelled", code: null, stdout: "", stderr: "" };
  const cwd = mkdtempSync(join(tmpdir(), "chipchop-resolver-"));
  try {
    return await run(request, cwd, signal);
  } finally {
    try {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* Windows may still hold the folder; the system cleans its temp dir */
    }
  }
}

function run(request: CliRequest, cwd: string, signal?: AbortSignal): Promise<CliResult> {
  return new Promise((resolve) => {
    const shell = needsShell(request.path);
    const child = spawn(shell ? quoteForCmd(request.path) : request.path, shell ? request.args.map(quoteForCmd) : request.args, {
      cwd, detached: process.platform !== "win32", env: { ...process.env, ...request.env }, stdio: ["pipe", "pipe", "pipe"], shell, windowsHide: true,
    });
    const out: Buffer[] = [];
    let bytes = 0;
    let stderr = "";
    let end: CliResult["end"] = "exited";
    let stopping: Promise<void> | undefined;
    const stop = (why: CliResult["end"]): void => {
      if (stopping) return;
      end = why;
      stopping = stopChildTree(child);
    };
    const onAbort = (): void => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), request.timeoutMs);
    const finish = async (code: number | null): Promise<void> => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      await stopping;
      resolve({ end, code, stdout: Buffer.concat(out).toString("utf8"), stderr });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d: Buffer) => {
      bytes += d.length;
      if (bytes > MAX_OUTPUT_BYTES) return stop("output-too-large");
      out.push(d);
    });
    child.stderr.on("data", (d: Buffer) => { stderr = (stderr + d.toString()).slice(-4000); });
    child.once("error", () => {
      if (child.pid === undefined) end = "not-started";
      void finish(null);
    });
    child.once("close", (code) => void finish(code));
    // A CLI that exits without reading its input closes the pipe; the exit code tells the story.
    child.stdin.on("error", () => {});
    child.stdin.end(request.stdin ?? "");
  });
}
