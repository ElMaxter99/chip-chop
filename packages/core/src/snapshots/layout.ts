import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { STORAGE_LAYOUT_VERSION, V2_GITIGNORE_LINES, storageLayout } from "../contracts/index.js";
import { readIfExists, replaceFile } from "./fs.js";

/** The version in layout.json, or undefined if the file is missing or was cut while being written. */
function layoutVersion(data: Buffer | undefined): { value: unknown } | undefined {
  if (!data) return undefined;
  try {
    return { value: (JSON.parse(data.toString("utf8")) as { storageLayoutVersion?: unknown } | null)?.storageLayoutVersion };
  } catch {
    return undefined;
  }
}

/**
 * Prepares `.chipchop/` for the v2 folders: `layout.json` and the ignore lines, so generated
 * files are never committed. Legacy files are left alone. Idempotent, and safe when several runs
 * prepare a new project at once.
 */
export async function ensureV2Layout(projectDir: string): Promise<void> {
  const { root, layoutFile } = storageLayout(projectDir);
  await mkdir(root, { recursive: true });

  const version = layoutVersion(await readIfExists(layoutFile));
  if (!version) {
    await replaceFile(layoutFile, `${JSON.stringify({ storageLayoutVersion: STORAGE_LAYOUT_VERSION })}\n`);
  } else if (version.value !== STORAGE_LAYOUT_VERSION) {
    throw new Error(`${layoutFile} uses storage layout ${String(version.value)}; this version reads ${STORAGE_LAYOUT_VERSION}`);
  }

  const ignoreFile = join(root, ".gitignore");
  const current = (await readIfExists(ignoreFile))?.toString("utf8") ?? "";
  const present = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  const missing = V2_GITIGNORE_LINES.filter((line) => !present.has(line));
  if (missing.length) await replaceFile(ignoreFile, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
}
