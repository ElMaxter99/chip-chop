import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

export const CHIPCHOP_DIR = ".chipchop";

/** Folder that ships inside the package: schemas, AI guides, UI. */
const here = dirname(fileURLToPath(import.meta.url));
export const packageRoot = join(here, "..");
export const assetsDir = join(packageRoot, "assets");
export const schemasDir = join(assetsDir, "schemas");
export const skillsDir = join(assetsDir, "skills");
export const uiDir = join(packageRoot, "ui");

export function chipDir(appDir: string): string {
  return join(appDir, CHIPCHOP_DIR);
}

export function globalDir(): string {
  return join(process.env.CHIPCHOP_HOME ?? join(homedir(), CHIPCHOP_DIR));
}

export function canonicalProjectPath(appDir: string): string {
  try { return realpathSync.native(appDir); }
  catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return resolve(appDir);
    throw error;
  }
}

export function projectDataDir(appDir: string): string {
  const key = createHash("sha256").update(canonicalProjectPath(appDir)).digest("hex");
  return join(globalDir(), "project-branches", key);
}

export async function removeProjectData(appDir: string): Promise<void> {
  const project = canonicalProjectPath(appDir);
  const projectFiles = chipDir(project);
  const data = projectDataDir(project);
  const global = relative(projectFiles, canonicalProjectPath(globalDir()));
  if (!isAbsolute(global) && global !== ".." && !global.startsWith(".." + sep)) {
    throw new Error("La carpeta de datos de este proyecto contiene los ajustes globales de Chip Chop.");
  }
  await rm(projectFiles, { recursive: true, force: true });
  await rm(data, { recursive: true, force: true });
}

export function hasHtmlReport(appDir: string, dir: string): boolean {
  if (!dir || dir === "." || dir === ".." || /[/\\]/.test(dir)) return false;
  try { return statSync(join(chipDir(appDir), "reports", dir, "report.html")).isFile(); }
  catch { return false; }
}
