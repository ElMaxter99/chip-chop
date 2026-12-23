import {
  contentHash, type AdapterDetection, type AnalyzeInput, type AnalyzeOutput, type BuildRecipe, type ContentHash, type Diagnostic,
  type FrameworkAdapter, type FrameworkId, type RelPath, type SourceTree,
} from "../../contracts/index.js";
import type { FileFacts, HtmlFacts, JsFacts, Loc } from "./facts.js";
import { extractHtml } from "./html.js";
import { link } from "./linker.js";
import { angularVersion, detectAngularJs, detectAngularJsRecipe, findRecipe, readManifests } from "./project.js";
import { extractScript } from "./script.js";
import { classify, Reader } from "./sources.js";

export const ANGULARJS_ADAPTER_ID = "angularjs";
/** Change it whenever the output for the same code changes: cached inventories depend on it. */
export const ANGULARJS_ADAPTER_VERSION = "1.4.0";

/** What each file says, by path and content. Shared between commits; see `analysis-cache.ts` to keep it on disk. */
export interface FactStore {
  get(path: RelPath, hash: ContentHash): FileFacts | undefined;
  set(path: RelPath, hash: ContentHash, facts: FileFacts): void;
}

export class MemoryFactStore implements FactStore {
  private readonly entries = new Map<string, FileFacts>();
  get(path: RelPath, hash: ContentHash): FileFacts | undefined {
    return this.entries.get(`${hash} ${path}`);
  }
  set(path: RelPath, hash: ContentHash, facts: FileFacts): void {
    this.entries.set(`${hash} ${path}`, facts);
  }
}

/**
 * Static analysis of AngularJS 1.x. Two steps: each file is parsed into facts that do not depend on
 * the commit, and the facts of a commit are linked into its own inventory. Only the first step is
 * reused between commits, so the output is the same with or without `previous`.
 */
export class AngularJsAdapter implements FrameworkAdapter {
  readonly id = ANGULARJS_ADAPTER_ID;
  readonly version = ANGULARJS_ADAPTER_VERSION;
  readonly frameworks: FrameworkId[] = ["angularjs"];
  private readonly facts: FactStore;

  constructor(options: { facts?: FactStore } = {}) {
    this.facts = options.facts ?? new MemoryFactStore();
  }

  detect(tree: SourceTree): Promise<AdapterDetection | null> {
    return detectAngularJs(tree);
  }

  detectRecipe(tree: SourceTree): Promise<BuildRecipe | null> {
    return detectAngularJsRecipe(tree);
  }

  async analyze(input: AnalyzeInput): Promise<AnalyzeOutput> {
    const { tree, revision, signal } = input;
    signal?.throwIfAborted();
    const reader = new Reader(tree);
    const paths = await tree.list();
    const list = classify(paths);
    const usable = input.previous?.inventory.adapter.id === this.id && input.previous.inventory.adapter.version === this.version ? input.previous.fileHashes : undefined;
    const files = new Map<string, FileFacts>();
    const extraDiagnostics: Diagnostic[] = [];
    let filesParsed = 0;
    let filesReused = 0;

    for (const path of [...list.scripts, ...list.pages]) {
      signal?.throwIfAborted();
      const hash = await reader.hash(path);
      if (!hash) continue;
      const known = usable && Object.hasOwn(usable, path) && usable[path] === hash ? this.facts.get(path, hash) : undefined;
      if (known) {
        files.set(path, known);
        filesReused++;
        continue;
      }
      const text = await reader.read(path);
      if (text === undefined) continue;
      const facts = extract(path, text);
      this.facts.set(path, hash, facts);
      files.set(path, facts);
      filesParsed++;
    }

    const manifests = await readManifests(reader, list);
    const pages = new Map([...files].filter((e): e is [string, HtmlFacts] => e[1].type === "html"));
    const version = await angularVersion(reader, list, manifests, pages.values());
    const { diagnostic } = await findRecipe(reader, paths, manifests, pages);
    if (diagnostic) extraDiagnostics.push(diagnostic);
    for (const path of list.pug) {
      extraDiagnostics.push({ level: "warning", code: "template-language-unsupported", message: "Pug/Jade templates are not analyzed: their actions are missing from the inventory", file: path });
    }
    signal?.throwIfAborted();
    const output = link({
      commit: tree.commit, repoId: revision.repoId, adapter: { id: this.id, version: this.version }, files,
      ...(version ? { version } : {}), extraDiagnostics: [...reader.diagnostics, ...extraDiagnostics],
    });
    input.log?.(`AngularJS: ${output.inventory.routes.length} routes, ${output.inventory.components.length} components, ${output.unknowns.length} unknowns (${filesParsed} files read, ${filesReused} reused)`);
    const fileHashes = Object.fromEntries(Object.entries(reader.hashes).sort(([a], [b]) => (a < b ? -1 : 1)));
    return { ...output, fileHashes, stats: { filesParsed, filesReused, aiCalls: 0 } };
  }
}

/** A file that defeats the extractor is reported and left out; it never stops the analysis. */
function extract(path: string, text: string): FileFacts {
  try {
    return /\.html?$/i.test(path) ? extractHtml(text) : extractScript(text, path);
  } catch (error) {
    const loc: Loc = { line: 1, column: 1, endLine: 1, endColumn: 1, hash: contentHash(text) };
    const empty: JsFacts = {
      type: "js", parse: "ok", usesAngular: false, registrations: [], units: {}, constants: [], routes: [], stateImports: [], stateExports: {}, redirects: [], templates: [], exports: {}, models: [], location: [], notes: [],
      unknowns: [{ category: "unsupported-pattern", code: "file-not-analyzed", summary: `The file could not be analyzed: ${error instanceof Error ? error.message : String(error)}`, severity: "degraded", loc }],
    };
    return empty;
  }
}
