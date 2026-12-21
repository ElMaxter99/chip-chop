import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { STORAGE_LAYOUT_VERSION, V2_GITIGNORE_LINES, assertContract, storageLayout, validateRef } from "../contracts/index.js";
import type { ContentHash, StorageLayout, Unknown, UnknownId } from "../contracts/index.js";

export interface AnswerKey {
  /** `resolutionCacheKey` of the contracts. */
  key: ContentHash;
  /** Hash of the exact question (prompt.ts `taskHash`): the key does not cover instructions or text. */
  task: ContentHash;
  schema: string;
}

interface StoredAnswer extends AnswerKey {
  cacheVersion: 1;
  output: unknown;
}

/**
 * Answers already paid for and what was attempted for each unknown. With a project folder it
 * persists in `.chipchop/cache` (never the fragments or the prompt); without one it lives in memory.
 */
export class ResolutionStore {
  /** Disk problems. They never discard an answer that was already paid for. */
  readonly warnings: string[] = [];
  private readonly layout: StorageLayout | undefined;
  private readonly answers = new Map<ContentHash, StoredAnswer>();
  private unknowns: Map<UnknownId, Unknown> | undefined;
  private prepared = false;

  constructor(projectDir?: string) {
    this.layout = projectDir === undefined ? undefined : storageLayout(projectDir);
  }

  /** undefined = not there. What comes from disk is validated again before being trusted. */
  answer(id: AnswerKey): { output: unknown } | undefined {
    let found = this.answers.get(id.key);
    if (!found && this.layout) {
      try {
        found = JSON.parse(readFileSync(this.layout.cache.resolution(id.key), "utf8")) as StoredAnswer;
      } catch {
        return undefined;
      }
    }
    if (!found || found.cacheVersion !== 1 || found.key !== id.key || found.task !== id.task || found.schema !== id.schema) return undefined;
    return validateRef(id.schema, found.output).length ? undefined : { output: structuredClone(found.output) };
  }

  saveAnswer(id: AnswerKey, output: unknown): void {
    const entry: StoredAnswer = { cacheVersion: 1, ...id, output: structuredClone(output) };
    this.answers.set(id.key, entry);
    this.write((layout) => {
      const file = layout.cache.resolution(id.key);
      mkdirSync(dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(entry), { mode: 0o600 });
      renameSync(temporary, file);
    });
  }

  dropAnswer(key: ContentHash): void {
    this.answers.delete(key);
    this.write((layout) => rmSync(layout.cache.resolution(key), { force: true }));
  }

  unknown(id: UnknownId): Unknown | undefined {
    return structuredClone(this.load().get(id));
  }

  saveUnknown(unknown: Unknown): void {
    this.load().set(unknown.id, structuredClone(unknown));
    this.write((layout) => {
      mkdirSync(dirname(layout.cache.unknowns), { recursive: true });
      appendFileSync(layout.cache.unknowns, JSON.stringify(unknown) + "\n", { mode: 0o600 });
    });
  }

  /** The file is append-only: the last valid line of each id wins and broken lines are skipped. */
  private load(): Map<UnknownId, Unknown> {
    if (this.unknowns) return this.unknowns;
    this.unknowns = new Map();
    if (this.layout && existsSync(this.layout.cache.unknowns)) {
      for (const line of readFileSync(this.layout.cache.unknowns, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const unknown = assertContract("unknown", JSON.parse(line));
          this.unknowns.set(unknown.id, unknown);
        } catch {
          /* cut or foreign line */
        }
      }
    }
    return this.unknowns;
  }

  private write(action: (layout: StorageLayout) => void): void {
    if (!this.layout) return;
    try {
      if (!this.prepared) prepareLayout(this.layout);
      this.prepared = true;
      action(this.layout);
    } catch (error) {
      this.warnings.push(`resolution cache not written (${(error as NodeJS.ErrnoException).code ?? "error"})`);
    }
  }
}

/** Shared duty of the first v2 module that writes (ADR 0001, D5): layout.json and .gitignore. */
function prepareLayout(layout: StorageLayout): void {
  mkdirSync(layout.root, { recursive: true });
  if (!existsSync(layout.layoutFile)) writeFileSync(layout.layoutFile, JSON.stringify({ storageLayoutVersion: STORAGE_LAYOUT_VERSION }) + "\n");
  const file = join(layout.root, ".gitignore");
  if (!existsSync(file)) return;
  const current = readFileSync(file, "utf8");
  const lines = current.split("\n").map((l) => l.trim());
  const missing = V2_GITIGNORE_LINES.filter((l) => !lines.includes(l));
  if (missing.length) appendFileSync(file, `${current.endsWith("\n") || !current ? "" : "\n"}${missing.join("\n")}\n`);
}
