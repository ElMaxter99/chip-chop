// Turns the log of the legacy `prepareTarget` into measured phases (checkout, install, build, boot).
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { hasCatalog, loadCatalog } from "../catalog.js";
import type { MetricsRecorder } from "../metrics/recorder.js";
import type { PhaseName } from "../contracts/index.js";
import { readConfigOnly } from "../runner.js";
import { projectRuntime } from "../runtime.js";

/**
 * The install command that `prepareTarget` (catalog "auto") will run for one ref. Its catalog, the branch overrides and the
 * automatic mode can all change it, so it is read from a checkout of that ref. Undefined if it has none or cannot be read.
 */
export function effectiveInstall(hostAppDir: string, ref: string): string | undefined {
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: hostAppDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const root = realpathSync.native(git("rev-parse", "--show-toplevel"));
  const worktree = mkdtempSync(join(tmpdir(), "chip-chop-bench-"));
  try {
    git("worktree", "add", "--detach", "--force", worktree, git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`));
    const appDir = join(worktree, relative(root, realpathSync.native(hostAppDir)));
    const fromRef = hasCatalog(appDir);
    const shared = loadCatalog(fromRef ? appDir : hostAppDir).config;
    const own = (overrides: typeof shared.branchOverrides) => (overrides && Object.hasOwn(overrides, ref) ? overrides[ref] : undefined);
    const override = (fromRef ? own(readConfigOnly(hostAppDir)?.branchOverrides) : undefined) ?? own(shared.branchOverrides);
    const effective = override ? { ...shared, build: { ...shared.build, ...override.build }, serve: override.serve ?? shared.serve } : shared;
    return projectRuntime(appDir, effective, override).config.build?.install || undefined;
  } catch {
    return undefined; // the same error makes `prepareTarget` fail, and that is what gets recorded
  } finally {
    try { git("worktree", "remove", "--force", worktree); } catch { rmSync(worktree, { recursive: true, force: true }); }
  }
}

export interface PhaseTracker {
  /** Pass every log line of `prepareTarget`. */
  line(text: string): void;
  current(): PhaseName | undefined;
  /** Closes the open phase. `error` marks it as failed, or cancelled for an AbortError. */
  end(error?: unknown): Promise<void>;
}

export function trackPreparation(rec: MetricsRecorder, installCommand?: string): PhaseTracker {
  let open: { name: PhaseName; settle: (error?: unknown) => void; closed: Promise<void> } | undefined;
  const pending: Promise<void>[] = [];
  const close = (error?: unknown): void => {
    open?.settle(error);
    open = undefined;
  };
  const enter = (name: PhaseName): void => {
    if (open?.name === name) return;
    close();
    let settle!: (error?: unknown) => void;
    const work = new Promise<void>((resolve, reject) => { settle = (error) => (error === undefined ? resolve() : reject(error)); });
    const closed = rec.phase(name, () => work).catch(() => {});
    pending.push(closed);
    open = { name, settle, closed };
  };
  // `prepareTarget` retries a failed `npm ci` with `npm install`: that is still installing.
  const isInstall = (command: string): boolean => !!installCommand
    && (command === installCommand || (open?.name === "install" && command === installCommand.replace(/\bnpm\s+ci\b/, "npm install")));
  return {
    line(text) {
      if (text.startsWith("checking out ")) enter("checkout");
      else if (text.startsWith("$ ")) enter(isInstall(text.slice(2)) ? "install" : "build");
      else if (/^(Sirviendo |serving: )/.test(text)) enter("boot");
      else if (text.startsWith("ready at ")) close();
    },
    current: () => open?.name,
    async end(error) {
      close(error);
      await Promise.all(pending);
    },
  };
}
