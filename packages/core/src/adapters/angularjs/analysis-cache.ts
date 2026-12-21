import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { STORAGE_LAYOUT_VERSION, V2_GITIGNORE_LINES, assertContract, contentHash, storageLayout, type AnalyzeInput, type AnalyzeOutput, type CommitSha, type ContentHash, type RelPath } from "../../contracts/index.js";
import { ANGULARJS_ADAPTER_ID, ANGULARJS_ADAPTER_VERSION, type FactStore } from "./angularjs-adapter.js";
import type { FileFacts } from "./facts.js";

/** Content of `.chipchop/cache/inventory/<commit>/angularjs@<version>.json`. */
interface StoredAnalysis {
  output: AnalyzeOutput;
  /** Facts of the files of this commit, so that the next one only parses what changed. */
  facts: Record<RelPath, FileFacts>;
  /** contentHash of the rest: facts have no schema, so a file that was cut or edited is discarded whole. */
  checksum: ContentHash;
}

const checksumOf = ({ output, facts }: Pick<StoredAnalysis, "output" | "facts">): ContentHash => contentHash(JSON.stringify({ output, facts }));

const pathOf = (projectDir: string, commit: CommitSha): string => storageLayout(projectDir).cache.inventory(commit, ANGULARJS_ADAPTER_ID, ANGULARJS_ADAPTER_VERSION);

/**
 * Writes the analysis of a commit. The file appears complete or not at all, and only its owner can
 * read it: it holds text of the code (see `literal` in symbols.ts). On Windows the mode has no
 * effect and the permissions of the folder apply.
 */
export async function saveAnalysis(projectDir: string, output: AnalyzeOutput, store: FactStore): Promise<void> {
  const facts: StoredAnalysis["facts"] = {};
  for (const [path, hash] of Object.entries(output.fileHashes)) {
    const known = store.get(path, hash);
    if (known) facts[path] = known;
  }
  const path = pathOf(projectDir, output.inventory.commit);
  const staging = `${path}.${randomUUID()}.tmp`;
  await prepareStorage(projectDir);
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(staging, JSON.stringify({ output, facts, checksum: checksumOf({ output, facts }) } satisfies StoredAnalysis), { mode: 0o600, flag: "wx" });
    await rename(staging, path);
  } catch (error) {
    await rm(staging, { force: true });
    throw error;
  }
}

/** The first v2 module that writes marks the layout version and keeps the generated folders out of git. */
async function prepareStorage(projectDir: string): Promise<void> {
  const layout = storageLayout(projectDir);
  await mkdir(layout.root, { recursive: true });
  // `wx`: a file that already exists is left as it is.
  await writeFile(layout.layoutFile, JSON.stringify({ storageLayoutVersion: STORAGE_LAYOUT_VERSION }) + "\n", { flag: "wx" }).catch(ignoreExisting);
  const path = join(layout.root, ".gitignore");
  const current = await readFile(path, "utf8").catch(() => "");
  const lines = new Set(current.split(/\r?\n/).map((l) => l.trim()));
  const missing = V2_GITIGNORE_LINES.filter((l) => !lines.has(l));
  if (missing.length) await writeFile(path, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
}

function ignoreExisting(error: NodeJS.ErrnoException): void {
  if (error.code !== "EEXIST") throw error;
}

export interface LoadedAnalysis {
  output: AnalyzeOutput;
  /** Ready for `AnalyzeInput.previous` of another commit. */
  previous: NonNullable<AnalyzeInput["previous"]>;
}

/**
 * Analysis stored for a commit, or undefined when there is none or it cannot be trusted (another
 * version, damaged file). Its facts are added to `store` for the adapter that will use `previous`.
 */
export async function loadAnalysis(projectDir: string, commit: CommitSha, store?: FactStore): Promise<LoadedAnalysis | undefined> {
  let data: StoredAnalysis;
  try {
    data = JSON.parse(await readFile(pathOf(projectDir, commit), "utf8")) as StoredAnalysis;
    if (data.checksum !== checksumOf(data)) return undefined;
    assertContract("inventory", data.output.inventory);
    for (const u of data.output.unknowns) assertContract("unknown", u);
    if (data.output.inventory.commit !== commit || data.output.inventory.adapter.version !== ANGULARJS_ADAPTER_VERSION) return undefined;
  } catch {
    return undefined;
  }
  const { output, facts } = data;
  for (const [path, fact] of Object.entries(facts)) {
    const hash: ContentHash | undefined = output.fileHashes[path];
    if (hash) store?.set(path, hash, fact);
  }
  return { output, previous: { inventory: output.inventory, fileHashes: output.fileHashes } };
}
