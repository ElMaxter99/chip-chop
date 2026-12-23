import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { stopChildTree } from "../process-tree.js";
import type { Launch } from "./sandbox.js";

export interface CommandResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface RunningCommand {
  closed: Promise<CommandResult>;
  /** Set as soon as the command has ended. */
  result(): CommandResult | undefined;
  /**
   * Stops the whole process tree, also what a finished command left in the background. On Windows
   * that last part needs the command to run in a job (windows-job.ts), which ends with it.
   */
  stop(): Promise<void>;
}

const maxLine = 4000;

function lines(emit: (line: string) => void): { write(chunk: Buffer): void; end(): void } {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  const flush = (line: string): void => { if (line.trim()) emit(line); };
  return {
    write(chunk) {
      const parts = (rest + decoder.write(chunk)).split(/\r?\n|\r/);
      rest = parts.pop()!;
      parts.forEach(flush);
      // Keep whole lines so a secret is never split in two and missed; cut only absurd ones.
      if (rest.length > 1_000_000) { flush(rest); rest = ""; }
    },
    end() { flush(rest + decoder.end()); rest = ""; },
  };
}

// Detached groups survive this process: kill them if it exits without disposing its sessions.
const running = new Set<ChildProcess>();
let exitHook = false;
function killAll(): void {
  for (const child of running) {
    try {
      if (process.platform === "win32") child.kill();
      else if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

export function startCommand(command: string | Launch, options: { cwd: string; env: NodeJS.ProcessEnv; redact: (text: string) => string; log: (line: string) => void }): RunningCommand {
  if (!exitHook) {
    exitHook = true;
    process.once("exit", killAll);
  }
  const common = { cwd: options.cwd, env: options.env, detached: process.platform !== "win32", windowsHide: true };
  const child = typeof command === "string"
    ? spawn(command, { ...common, shell: true, stdio: ["ignore", "pipe", "pipe"] })
    : spawn(command.file, command.args, { ...common, env: { ...options.env, ...command.env }, stdio: ["ignore", "pipe", "pipe"] });
  running.add(child);
  for (const stream of [child.stdout, child.stderr]) {
    const reader = lines((line) => options.log("  " + options.redact(line).slice(0, maxLine)));
    stream.on("data", reader.write);
    stream.once("end", reader.end);
  }
  let result: CommandResult | undefined;
  // `exit`, not `close`: a background process that inherited stdout would keep `close` waiting.
  const closed = new Promise<CommandResult>((done) => {
    child.once("error", (error) => done(result ??= { code: null, signal: null, error }));
    child.once("exit", (code, signal) => {
      result ??= { code, signal };
      void Promise.race([new Promise((drained) => child.once("close", drained)), delay(500)]).then(() => done(result!));
    });
  });
  let stopping: Promise<void> | undefined;
  return {
    closed,
    result: () => result,
    stop: () => stopping ??= (async () => {
      // On Windows the PID of a finished process may already belong to another one.
      if (process.platform !== "win32" || !result) await stopChildTree(child);
      if (child.pid !== undefined) await Promise.race([closed, delay(3000)]);
      child.stdout.destroy();
      child.stderr.destroy();
      running.delete(child);
    })(),
  };
}

/** Runs a command to its end. Rejects with `signal.reason` if cancelled. */
export async function runCommand(command: string | Launch, options: Parameters<typeof startCommand>[1] & { signal: AbortSignal; timeoutMs: number }): Promise<CommandResult | "timeout"> {
  options.signal.throwIfAborted();
  const child = startCommand(command, options);
  let wake!: (value: "timeout" | "aborted") => void;
  const interrupted = new Promise<"timeout" | "aborted">((done) => { wake = done; });
  const timer = setTimeout(() => wake("timeout"), options.timeoutMs);
  const abort = (): void => wake("aborted");
  options.signal.addEventListener("abort", abort, { once: true });
  try {
    const outcome = await Promise.race([child.closed, interrupted]);
    options.signal.throwIfAborted();
    return outcome as CommandResult | "timeout";
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", abort);
    await child.stop();
  }
}
