// The Angular and React demos as git repositories: `main` = base/, `feature` = base/ with feature/ on top. Test support only.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { RelPath } from "../contracts/index.js";

export type SpaDemo = "angular-demo" | "react-demo";
const examples = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../examples");
/** What an install or a build leaves in the example, and nobody commits. */
const GENERATED = new Set(["node_modules", "dist", ".angular", "out-tsc", "cache", "snapshots", "comparisons", "metrics", "layout.json"]);

function read(root: string, dir = root): Record<RelPath, string> {
  return Object.assign({}, ...readdirSync(dir, { withFileTypes: true }).filter((e) => !GENERATED.has(e.name)).map((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? read(root, path) : { [relative(root, path).split(sep).join("/")]: readFileSync(path, "utf8").replace(/\r\n/g, "\n") };
  }));
}

export function spaFiles(demo: SpaDemo, revision: "main" | "feature" = "main"): Record<RelPath, string> {
  const base = read(join(examples, demo, "base"));
  return revision === "main" ? base : { ...base, ...read(join(examples, demo, "feature")) };
}

export function makeSpaRepo(demo: SpaDemo): { dir: string; remove(): void } {
  const dir = mkdtempSync(join(tmpdir(), `chipchop-${demo}-`));
  const git = (...args: string[]): void => void execFileSync("git", ["-c", "user.name=QA", "-c", "user.email=qa@example.com", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  for (const revision of ["main", "feature"] as const) {
    if (revision !== "main") git("checkout", "-q", "-b", revision);
    for (const [file, text] of Object.entries(spaFiles(demo, revision))) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    git("add", "-A");
    git("commit", "-qm", revision);
  }
  git("checkout", "-q", "main");
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) };
}
