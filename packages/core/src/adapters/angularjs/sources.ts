import type { ContentHash, Diagnostic, RelPath, SourceTree } from "../../contracts/index.js";

export const IGNORED_DIRS = new Set([
  "node_modules", "bower_components", "jspm_packages", "vendor", "vendors", "third_party", "dist", "build", "out", "coverage", "e2e", "cypress",
  "__tests__", "__mocks__", "docs", "test", "tests",
]);
const SCRIPT = /\.(js|mjs|cjs|ts)$/i;
const MARKUP = /\.html?$/i;
/** Tests and type declarations: they are not part of the app. */
const SKIPPED = /(\.min\.|\.d\.ts$|[.-](spec|test)\.|\.stories\.|^(gulpfile|gruntfile)\b)/i;
/**
 * Configuration of known tools (`karma.conf.js`, `webpack.prod.js`). Any other `*.config.js` is read:
 * `app.config.js` or `router.config.js` is where AngularJS apps usually register their routes.
 */
export const TOOLING = /^\.?(karma|protractor|webpack|rollup|vite|vitest|parcel|esbuild|tsup|babel|swc|jest|playwright|cypress|wdio|nightwatch|testcafe|postcss|tailwind|svgo|eslint|prettier|stylelint|commitlint|lint-staged|release|nodemon|pm2|ecosystem|next|nuxt|metro|browser-?sync|bs)([.-](conf|config|rc|common|base|dev|development|prod|production|unit|e2e|ci|shared|local))+\.[cm]?[jt]s$/i;
/** Libraries copied into the repository. */
const LIBRARY = /^(angular([-.](animate|aria|bootstrap|cookies|loader|material|messages|mocks|resource|route|sanitize|scenario|touch|translate|ui-router|ui-bootstrap.*|parse-ext))?|ui-(bootstrap|router).*|jquery.*|lodash.*|underscore|moment.*|bootstrap.*|d3|restangular|ng-?dialog|ocLazyLoad)([.-]v?\d[\w.-]*)?\.js$/i;
/** A source file larger than this is generated or a library. */
const MAX_LENGTH = 1_000_000;

export interface FileList {
  scripts: RelPath[];
  pages: RelPath[];
  /** package.json, bower.json, lockfiles and Node version files, nearest to the root first. */
  config: RelPath[];
  /** Pug/Jade templates: listed so that a missing .html can be explained. */
  pug: RelPath[];
}

export function classify(paths: RelPath[]): FileList {
  const out: FileList = { scripts: [], pages: [], config: [], pug: [] };
  for (const path of [...new Set(paths)].sort()) {
    const parts = path.split("/");
    const name = parts.pop()!;
    if (parts.some((d) => IGNORED_DIRS.has(d) || (d.startsWith(".") && d.length > 1))) continue;
    if (/^(package\.json|bower\.json|\.bowerrc|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|\.nvmrc|\.node-version)$/.test(name)) out.config.push(path);
    else if (SKIPPED.test(name) || TOOLING.test(name) || LIBRARY.test(name)) continue;
    else if (SCRIPT.test(name)) out.scripts.push(path);
    else if (MARKUP.test(name)) out.pages.push(path);
    else if (/\.(pug|jade)$/i.test(name)) out.pug.push(path);
  }
  out.config.sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  return out;
}

/** Reads files once, keeping the hash of everything read and turning failures into diagnostics. */
export class Reader {
  readonly hashes: Record<RelPath, ContentHash> = {};
  readonly diagnostics: Diagnostic[] = [];
  private readonly texts = new Map<RelPath, string | undefined>();

  constructor(readonly tree: SourceTree) {}

  async hash(path: RelPath): Promise<ContentHash | undefined> {
    try {
      return (this.hashes[path] ??= await this.tree.hash(path));
    } catch (error) {
      this.unreadable(path, error);
      return undefined;
    }
  }

  async read(path: RelPath): Promise<string | undefined> {
    if (this.texts.has(path)) return this.texts.get(path);
    let text: string | undefined;
    if (await this.hash(path)) {
      try {
        text = (await this.tree.read(path)).replace(/^\uFEFF/, "");
        if (text.length > MAX_LENGTH) {
          this.diagnostics.push({ level: "warning", code: "file-too-large", message: `${text.length} characters: it was not analyzed`, file: path });
          text = undefined;
        }
      } catch (error) {
        this.unreadable(path, error);
      }
    }
    this.texts.set(path, text);
    return text;
  }

  private unreadable(path: RelPath, error: unknown): void {
    delete this.hashes[path];
    const message = error instanceof Error ? error.message : String(error);
    if (!this.diagnostics.some((d) => d.code === "file-unreadable" && d.file === path)) this.diagnostics.push({ level: "error", code: "file-unreadable", message, file: path });
  }
}
