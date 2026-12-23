import type { RelPath } from "../../contracts/index.js";
import type { Reader } from "../angularjs/sources.js";
import { children, literalString, Locator, unwrap, type Node, type ParsedScript } from "../angularjs/parse.js";
import type { Loc } from "../angularjs/facts.js";
import { parseModule } from "./parse.js";
import type { SpaFiles } from "./sources.js";

/** One parsed file. It only depends on the path and the content, so it is shared between commits. */
export interface ParsedModule {
  path: RelPath;
  text: string;
  parsed: ParsedScript;
  locator: Locator;
  imports: Map<string, { from: string; name: string; node: Node }>;
  exports: Map<string, ExportEntry>;
  /** `export * from`. */
  stars: string[];
  /** Files that this one loads, in any way. */
  specifiers: { from: string; node: Node }[];
  /** Named pieces of the file, to say which one does something. */
  topLevel: { name: string; start: number; end: number }[];
}

export type ExportEntry =
  | { kind: "local"; name: string }
  | { kind: "node"; node: Node }
  | { kind: "from"; from: string; name: string };

export function parseFile(path: RelPath, text: string): ParsedModule {
  const parsed = parseModule(text, path);
  const module: ParsedModule = { path, text, parsed, locator: new Locator(text), imports: new Map(), exports: new Map(), stars: [], specifiers: [], topLevel: [] };
  const nameOf = (n: Node): string => String(n.name ?? n.value);
  const load = (source: Node | undefined | null, node: Node): void => {
    const from = literalString(source);
    if (from) module.specifiers.push({ from, node });
  };
  const top = (node: Node): void => {
    if (node.type === "VariableDeclaration") for (const d of node.declarations as Node[]) {
      if (d.id.type === "Identifier") module.topLevel.push({ name: d.id.name as string, start: node.start, end: node.end });
    }
    else if (node.id?.name) module.topLevel.push({ name: node.id.name as string, start: node.start, end: node.end });
  };
  for (const node of parsed.program.body as Node[]) {
    // `import type` disappears when the app is built.
    if (node.type === "ImportDeclaration") {
      if (node.importKind === "type" || node.importKind === "typeof") {
        for (const s of node.specifiers as Node[]) module.imports.set(s.local.name as string, { from: String(node.source.value), name: s.type === "ImportSpecifier" ? nameOf(s.imported as Node) : "default", node });
        continue;
      }
      load(node.source as Node, node);
      for (const s of node.specifiers as Node[]) {
        const name = s.type === "ImportDefaultSpecifier" ? "default" : s.type === "ImportNamespaceSpecifier" ? "*" : nameOf(s.imported as Node);
        module.imports.set(s.local.name as string, { from: String(node.source.value), name, node });
      }
    } else if (node.type === "ExportAllDeclaration") {
      if (node.exportKind === "type") continue;
      load(node.source as Node, node);
      if (node.exported) module.exports.set(nameOf(node.exported as Node), { kind: "from", from: String(node.source.value), name: "*" });
      else module.stars.push(String(node.source.value));
    } else if (node.type === "ExportNamedDeclaration") {
      if (node.source) load(node.source as Node, node);
      for (const s of (node.specifiers ?? []) as Node[]) {
        const exported = nameOf(s.exported as Node);
        module.exports.set(exported, node.source ? { kind: "from", from: String(node.source.value), name: nameOf(s.local as Node) } : { kind: "local", name: nameOf(s.local as Node) });
      }
      const declaration = node.declaration as Node | null;
      if (declaration) {
        top(declaration);
        if (declaration.type === "VariableDeclaration") for (const d of declaration.declarations as Node[]) for (const name of patternNames(d.id as Node)) module.exports.set(name, { kind: "local", name });
        else if (declaration.id?.name) module.exports.set(declaration.id.name as string, { kind: "local", name: declaration.id.name as string });
      }
    } else if (node.type === "ExportDefaultDeclaration") {
      const declaration = node.declaration as Node;
      top(declaration);
      module.exports.set("default", declaration.id?.name && /Declaration$/.test(declaration.type) ? { kind: "local", name: declaration.id.name as string } : { kind: "node", node: declaration });
    } else top(node);
  }
  const visit = (node: Node): void => {
    if (node.type === "ImportExpression") load(node.source as Node, node);
    if (node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "require") load((node.arguments as Node[])[0], node);
    // `module.exports = x`, `exports.name = x`
    if (node.type === "AssignmentExpression") {
      const left = unwrap(node.left as Node);
      if (left?.type === "MemberExpression" && !left.computed) {
        const object = left.object as Node;
        const isModule = object.type === "Identifier" && object.name === "module" && left.property.name === "exports";
        const isExports = (object.type === "Identifier" && object.name === "exports") || (object.type === "MemberExpression" && object.object.name === "module" && object.property?.name === "exports");
        if (isModule && !module.exports.has("default")) module.exports.set("default", { kind: "node", node: node.right as Node });
        else if (isExports && !module.exports.has(left.property.name as string)) module.exports.set(left.property.name as string, { kind: "node", node: node.right as Node });
      }
    }
    children(node).forEach(visit);
  };
  visit(parsed.program);
  return module;
}

export function patternNames(pattern: Node): string[] {
  if (pattern.type === "Identifier") return [pattern.name as string];
  if (pattern.type === "Property") return patternNames(pattern.value as Node);
  if (pattern.type === "AssignmentPattern") return patternNames(pattern.left as Node);
  return children(pattern).flatMap(patternNames);
}

export const locOf = (module: ParsedModule, node: Node): Loc => module.locator.at(node.start, node.end);

/** What the parsers said about each file, by content. */
export class ParseStore {
  private readonly entries = new Map<string, ParsedModule>();
  get(path: RelPath, hash: string): ParsedModule | undefined { return this.entries.get(`${hash} ${path}`); }
  set(path: RelPath, hash: string, module: ParsedModule): void { this.entries.set(`${hash} ${path}`, module); }
}

interface Alias { prefix: string; suffix: string; targets: string[] }

const dirname = (path: string): string => path.split("/").slice(0, -1).join("/");
export const join = (dir: string, path: string): string | undefined => {
  const parts = dir.split("/").filter(Boolean);
  for (const s of path.split("/")) {
    if (s === "..") { if (!parts.length) return undefined; parts.pop(); }
    else if (s && s !== ".") parts.push(s);
  }
  return parts.join("/");
};

/**
 * Files that the app really loads, from its entry point: a test, an old copy or another app of the same
 * repository are never mixed in. Everything is read through `Reader`, so it works on any commit.
 */
export class ModuleGraph {
  readonly modules = new Map<RelPath, ParsedModule>();
  /** Imports that look like files of the app and are not in the revision. */
  readonly missing: { module: ParsedModule; from: string; node: Node }[] = [];
  filesParsed = 0;
  filesReused = 0;
  private aliases: Alias[] = [];
  private packages = new Map<string, string>();

  constructor(private readonly reader: Reader, readonly files: SpaFiles, private readonly store: ParseStore, private readonly reuse: (path: RelPath, hash: string) => boolean) {}

  /** `paths` of tsconfig.json or jsconfig.json (following `extends`) and aliases written in the bundler configuration. */
  async readAliases(root: string): Promise<void> {
    const at = (name: string): string => (root ? `${root}/${name}` : name);
    const seen = new Set<string>();
    const readConfig = async (path: string): Promise<void> => {
      if (seen.has(path) || !this.files.all.has(path)) return;
      seen.add(path);
      const config = parseJsonc(await this.reader.read(path)) as { extends?: string | string[]; compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> }; references?: { path?: string }[] } | undefined;
      if (!config || typeof config !== "object") return;
      const options = config.compilerOptions;
      const base = join(dirname(path), typeof options?.baseUrl === "string" ? options.baseUrl : ".");
      for (const [pattern, targets] of Object.entries(options?.paths ?? {})) {
        if (!Array.isArray(targets)) continue;
        const [prefix = "", suffix = ""] = pattern.split("*");
        this.aliases.push({ prefix, suffix, targets: targets.filter((t) => typeof t === "string").flatMap((t) => join(base ?? "", t) ?? []) });
      }
      if (typeof options?.baseUrl === "string" && base !== undefined) this.aliases.push({ prefix: "", suffix: "", targets: [base ? `${base}/*` : "*"] });
      for (const next of [...[config.extends ?? []].flat(), ...(config.references ?? []).map((r) => r.path ?? "")]) {
        if (typeof next !== "string" || !next.startsWith(".")) continue;
        const target = join(dirname(path), next);
        for (const p of [target, `${target}.json`, `${target}/tsconfig.json`]) if (p && this.files.all.has(p)) { await readConfig(p); break; }
      }
    };
    for (const folder of root ? [root, dirname(root), ""] : [""]) {
      for (const name of ["tsconfig.app.json", "tsconfig.json", "tsconfig.base.json", "jsconfig.json"]) await readConfig(folder ? `${folder}/${name}` : name);
    }
    for (const ext of ["ts", "js", "mts", "mjs"]) {
      const path = at(`vite.config.${ext}`);
      if (!this.files.all.has(path)) continue;
      const text = (await this.reader.read(path)) ?? "";
      // `'@': path.resolve(__dirname, './src')`, `{ find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) }`
      for (const m of text.matchAll(/(?:find:\s*)?(?:["']([@~#$][\w./@-]*|\w[\w-]*)["']|\b(src))\s*(?::|,\s*replacement:)\s*[\w.]*(?:\([^"'()]*(?:\([^"'()]*)?)?["'](\.{0,2}\/?[\w./-]+)["']/g)) {
        const target = join(root, m[3]!.replace(/^\//, ""));
        const name = (m[1] ?? m[2])!.replace(/\/$/, "");
        if (target && [...this.files.scripts].some((f) => f.startsWith(`${target}/`) || f.replace(/\.\w+$/, "") === target)) this.aliases.push({ prefix: `${name}/`, suffix: "", targets: [`${target}/*`] }, { prefix: name, suffix: "\u0000", targets: [target] });
      }
    }
    // Packages of the same repository.
    for (const path of [...this.files.all].filter((p) => p.endsWith("package.json") && p !== "package.json" && !p.includes("node_modules/"))) {
      const manifest = parseJsonc(await this.reader.read(path)) as { name?: unknown } | undefined;
      if (typeof manifest?.name === "string") this.packages.set(manifest.name, dirname(path));
    }
  }

  /** Files that the build changes for others: `environment.ts` for `environment.prod.ts`. */
  readonly replacements = new Map<RelPath, RelPath>();

  file(base: string | undefined): RelPath | undefined {
    const found = this.find(base);
    return found && (this.replacements.get(found) ?? found);
  }

  private find(base: string | undefined): RelPath | undefined {
    if (base === undefined) return undefined;
    const bare = base.replace(/\.[cm]?jsx?$/, "");
    const options = [base, ...EXTENSIONS.map((e) => `${base}${e}`), ...(bare !== base ? EXTENSIONS.map((e) => `${bare}${e}`) : []), ...EXTENSIONS.map((e) => `${base ? `${base}/` : ""}index${e}`)];
    return options.find((p) => this.files.scripts.has(p));
  }

  /** File behind an import; undefined for a package. */
  resolve(from: RelPath, spec: string): RelPath | undefined {
    const clean = spec.split("?")[0]!;
    if (clean.startsWith(".")) return this.file(join(dirname(from), clean));
    for (const a of this.aliases) {
      if (a.suffix === "\u0000" ? clean !== a.prefix : !clean.startsWith(a.prefix) || !clean.endsWith(a.suffix)) continue;
      const middle = clean.slice(a.prefix.length, clean.length - (a.suffix === "\u0000" ? 0 : a.suffix.length));
      for (const target of a.targets) {
        const found = this.file(target.replace("*", middle));
        if (found) return found;
      }
    }
    for (const [name, folder] of this.packages) {
      if (clean !== name && !clean.startsWith(`${name}/`)) continue;
      const rest = clean.slice(name.length + 1);
      const found = rest ? this.file(`${folder}/${rest}`) ?? this.file(`${folder}/src/${rest}`) : this.file(`${folder}/src/index`) ?? this.file(`${folder}/src/public-api`) ?? this.file(`${folder}/index`);
      if (found) return found;
    }
    return undefined;
  }

  async load(entries: RelPath[], signal?: AbortSignal): Promise<void> {
    const queue = [...entries];
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      signal?.throwIfAborted();
      if (this.modules.has(path)) continue;
      const module = await this.parse(path);
      if (!module) continue;
      this.modules.set(path, module);
      for (const { from, node } of module.specifiers) {
        const target = this.resolve(path, from);
        if (target) queue.push(target);
        else if (this.looksLocal(path, from)) this.missing.push({ module, from, node });
      }
    }
  }

  private looksLocal(path: RelPath, from: string): boolean {
    const clean = from.split("?")[0]!;
    if (/\.(css|s[ac]ss|less|styl|svg|png|jpe?g|gif|webp|avif|ico|json|woff2?|ttf|mp[34]|webm|pdf|txt|md|mdx|html|graphql|gql|wasm|ya?ml)$/i.test(clean)) return false;
    if (clean.startsWith(".")) return ![join(dirname(path), clean)].some((p) => p !== undefined && this.files.all.has(p));
    return /^[@~#]\//.test(clean);
  }

  private async parse(path: RelPath): Promise<ParsedModule | undefined> {
    const hash = await this.reader.hash(path);
    if (!hash) return undefined;
    const known = this.reuse(path, hash) ? this.store.get(path, hash) : undefined;
    if (known) {
      this.filesReused++;
      return known;
    }
    const text = await this.reader.read(path);
    if (text === undefined) return undefined;
    const module = parseFile(path, text);
    this.store.set(path, hash, module);
    this.filesParsed++;
    return module;
  }
}

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cjs", ".cts"];

/** JSON with comments and trailing commas, as TypeScript and Angular accept it. */
export function parseJsonc(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    try {
      const plain = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, s: string | undefined) => s ?? "");
      return JSON.parse(plain.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_, s: string | undefined) => s ?? ""));
    } catch {
      return undefined;
    }
  }
}
