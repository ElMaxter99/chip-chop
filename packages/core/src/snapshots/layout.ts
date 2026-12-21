import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { STORAGE_LAYOUT_VERSION, V2_GITIGNORE_LINES, storageLayout } from "../contracts/index.js";
import { readIfExists, writeDurable } from "./fs.js";

/**
 * Prepares `.chipchop/` for the v2 folders: `layout.json` and the ignore lines, so generated
 * files are never committed. Legacy files are left alone. Idempotent.
 */
export async function ensureV2Layout(projectDir: string): Promise<void> {
  const { root, layoutFile } = storageLayout(projectDir);
  await mkdir(root, { recursive: true });

  const layout = await readIfExists(layoutFile);
  if (!layout) {
    await writeDurable(layoutFile, `${JSON.stringify({ storageLayoutVersion: STORAGE_LAYOUT_VERSION })}\n`);
  } else {
    const version = (JSON.parse(layout.toString("utf8")) as { storageLayoutVersion?: unknown } | null)?.storageLayoutVersion;
    if (version !== STORAGE_LAYOUT_VERSION) {
      throw new Error(`${layoutFile} uses storage layout ${String(version)}; this version reads ${STORAGE_LAYOUT_VERSION}`);
    }
  }

  const ignoreFile = join(root, ".gitignore");
  const current = (await readIfExists(ignoreFile))?.toString("utf8") ?? "";
  const present = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  const missing = V2_GITIGNORE_LINES.filter((line) => !present.has(line));
  if (missing.length) await writeDurable(ignoreFile, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
}
