import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import YAML from "yaml";
import { chipDir } from "./paths.js";
import { exists, listFiles, readStructured, writeText } from "./fsutil.js";

/**
 * Análisis estático y barato (sin IA) del código de la app. Sirve para tres cosas:
 *  1. darle a la IA una lista cerrada de ficheros y de rutas en vez de dejarla explorar el repo entero;
 *  2. generar con código lo que es mecánico (páginas por ruta, un flujo goto+capture por página, esqueleto de mocks);
 *  3. calcular un hash de entrada para no repetir una etapa si nada ha cambiado.
 *
 * Es regex, no un parser: cubre los patrones habituales de AngularJS (ngRoute, ui-router, $uibModal/$mdDialog/ngDialog,
 * $http/$resource) y de forma más básica Angular/React Router. Lo que no puede resolver (rutas calculadas, URLs
 * concatenadas) se marca en `unresolved` para que sea lo único que se le pase a la IA.
 */

export const IGNORED_DIRS = new Set([
  "node_modules", "bower_components", "vendor", "vendors", "third_party", "dist", "build", "out", "coverage", ".git", ".chipchop",
  ".angular", ".next", ".nuxt", ".cache", ".idea", ".vscode", "e2e", "cypress", "__tests__", "__mocks__", "docs", "storybook-static",
]);
const SOURCE_EXT = /\.(js|jsx|ts|tsx|mjs)$/i;
const TEMPLATE_EXT = /\.(html|htm|pug|jade)$/i;
const SKIP_FILE = /(\.min\.|\.map$|\.d\.ts$|\.spec\.|\.test\.|\.stories\.|-spec\.|\.conf\.js$|karma|protractor|gulpfile|gruntfile|webpack\.|vite\.config|jest\.config)/i;
const MAX_FILE_BYTES = 400_000;
const MAX_FILES = 3000;

export type RouteKind = "ngRoute" | "ui-router" | "angular" | "react";
export interface ScanRoute {
  path: string;
  name?: string;
  template?: string;
  controller?: string;
  kind: RouteKind;
  file: string;
  /** `true` si la ruta no es una página con URL propia (estado abstracto de ui-router) */
  abstract?: boolean;
  /** la ruta tiene parámetros (:id, {id}); se captura con un valor de ejemplo */
  params?: boolean;
}
export interface ScanModal { templateUrl?: string; controller?: string; file: string; via: string }
export interface ScanEndpoint { method: string; url: string; file: string; resolved: boolean }

export interface ScanResult {
  framework: "angularjs" | "angular" | "react" | "unknown";
  /** prefijo de las rutas hash de AngularJS: "" (html5Mode), "#!" o "#" */
  routePrefix: string;
  routes: ScanRoute[];
  modals: ScanModal[];
  endpoints: ScanEndpoint[];
  /** ficheros de código fuente propios (sin vendor, minificados ni tests) */
  sourceFiles: string[];
  /** ficheros que hacen llamadas de red */
  networkFiles: string[];
  /** ficheros que definen rutas */
  routeFiles: string[];
  /** plantillas HTML propias */
  templates: string[];
  /** lo que el análisis no pudo resolver; es lo único que merece gastar IA */
  unresolved: string[];
  /** huella del contenido de los ficheros relevantes; si no cambia, el resultado de la IA sigue valiendo */
  hash: string;
}

function walk(root: string): { sources: string[]; templates: string[] } {
  const sources: string[] = [];
  const templates: string[] = [];
  const visit = (dir: string): void => {
    if (sources.length + templates.length > MAX_FILES) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries.sort()) {
      if (name.startsWith(".") && name !== ".") continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (!IGNORED_DIRS.has(name)) visit(full);
      } else if (st.size <= MAX_FILE_BYTES && !SKIP_FILE.test(name)) {
        const rel = relative(root, full).split("\\").join("/");
        if (SOURCE_EXT.test(name)) sources.push(rel);
        else if (TEMPLATE_EXT.test(name)) templates.push(rel);
      }
    }
  };
  visit(root);
  return { sources, templates };
}

/** Objeto `{...}` que empieza en `open` (el índice de la llave), con las llaves equilibradas y respetando cadenas. */
function balanced(text: string, open: number): string {
  let depth = 0;
  let quote = "";
  for (let i = open; i < Math.min(text.length, open + 6000); i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open, open + 600);
}

const str = (obj: string, key: string): string | undefined => new RegExp(`\\b${key}\\s*:\\s*(['"\`])([^'"\`]*)\\1`).exec(obj)?.[2];
const ident = (obj: string, key: string): string | undefined => new RegExp(`\\b${key}\\s*:\\s*(['"\`])?([\\w$.]+)\\1?`).exec(obj)?.[2];

function slug(s: string): string {
  const out = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return out || "home";
}
export { slug };

function scanFile(rel: string, text: string, out: { routes: ScanRoute[]; modals: ScanModal[]; endpoints: ScanEndpoint[]; unresolved: string[] }): { hasRoutes: boolean; hasNetwork: boolean } {
  let hasRoutes = false;
  let hasNetwork = false;

  // ngRoute: $routeProvider.when('/x', { templateUrl, controller })
  for (const m of text.matchAll(/\.when\(\s*(['"`])([^'"`]+)\1\s*,\s*(\{)/g)) {
    const body = balanced(text, m.index! + m[0].length - 1);
    out.routes.push({ path: m[2]!, template: str(body, "templateUrl"), controller: ident(body, "controller"), kind: "ngRoute", file: rel });
    hasRoutes = true;
  }

  // ui-router: $stateProvider.state('name', { url, templateUrl, abstract, parent }) y la forma .state({ name, ... })
  const states: { name: string; body: string }[] = [];
  for (const m of text.matchAll(/\.state\(\s*(['"`])([^'"`]+)\1\s*,\s*(\{)/g)) states.push({ name: m[2]!, body: balanced(text, m.index! + m[0].length - 1) });
  for (const m of text.matchAll(/\.state\(\s*(\{)/g)) {
    const body = balanced(text, m.index! + m[0].length - 1);
    const name = str(body, "name");
    if (name) states.push({ name, body });
  }
  for (const s of states) {
    hasRoutes = true;
    const url = str(s.body, "url");
    out.routes.push({
      path: url ?? "",
      name: s.name,
      template: str(s.body, "templateUrl") ?? (/views\s*:/.test(s.body) ? str(s.body, "templateUrl") : undefined),
      controller: ident(s.body, "controller"),
      kind: "ui-router",
      file: rel,
      abstract: /\babstract\s*:\s*true/.test(s.body) || url === undefined,
    });
  }

  // Angular (2+) y React Router: solo las rutas con `path`, sin resolver anidamiento
  if (/RouterModule|Routes\b|provideRouter|createBrowserRouter|createHashRouter|<Route\b|useRoutes/.test(text)) {
    for (const m of text.matchAll(/\bpath\s*[:=]\s*\{?\s*(['"`])([^'"`]*)\1/g)) {
      if (m[2]!.includes("*")) continue;
      out.routes.push({ path: m[2]!.startsWith("/") ? m[2]! : `/${m[2]!}`, kind: /<Route\b|createBrowser|createHash|useRoutes/.test(text) ? "react" : "angular", file: rel });
      hasRoutes = true;
    }
  }

  // Modales y diálogos
  for (const m of text.matchAll(/(\$uibModal|\$modal|\$mdDialog|ngDialog|\$mdBottomSheet|\$mdSidenav)\.(open|show|openConfirm)\(\s*(\{)/g)) {
    const body = balanced(text, m.index! + m[0].length - 1);
    out.modals.push({ templateUrl: str(body, "templateUrl"), controller: ident(body, "controller"), file: rel, via: `${m[1]}.${m[2]}` });
  }

  // Keep the call offsets even when the URL is computed, so planning can send those files to the mocks stage.
  const detectedCalls = new Set<number>();
  const addEndpoint = (method: string, url: string, after: string, index: number): void => {
    const resolved = !/\$\{/.test(url) && !/^\s*[+]/.test(after);
    detectedCalls.add(index);
    out.endpoints.push({ method: method.toUpperCase(), url, file: rel, resolved });
    if (!resolved) out.unresolved.push(`${rel}: URL calculada (${method.toUpperCase()} ${url}…)`);
    hasNetwork = true;
  };
  const clients = /(?:\$http|\baxios|\bhttp|\bapi|\bthis\.http)\.(get|post|put|patch|delete|head|jsonp)\s*\(\s*(['"`])([^'"`]*)\2/g;
  for (const m of text.matchAll(clients)) {
    if (!m[0].startsWith("$http") && !/^(?:\/|https?:)/.test(m[3]!)) continue;
    addEndpoint(m[1] === "jsonp" ? "GET" : m[1]!, m[3]!, text.slice(m.index! + m[0].length), m.index!);
  }
  for (const m of text.matchAll(/\$http\s*\(\s*(\{)/g)) {
    const body = balanced(text, m.index! + m[0].length - 1);
    const url = str(body, "url");
    if (url !== undefined) addEndpoint(str(body, "method") ?? "GET", url, "", m.index!);
  }
  for (const m of text.matchAll(/\$resource\s*\(\s*(['"`])([^'"`]*)\1/g)) {
    for (const method of ["GET", "POST", "PUT", "DELETE"]) addEndpoint(method, m[2]!, "", m.index!);
  }
  for (const m of text.matchAll(/\bfetch\s*\(\s*(['"`])((?:\/|https?:)[^'"`]*)\1(\s*\+)?(?:\s*,\s*\{[^}]*method\s*:\s*['"](\w+)['"])?/g)) {
    addEndpoint(m[4] ?? "GET", m[2]!, m[3] ?? "", m.index!);
  }
  const calls = /(?:\$http|\$resource|\bfetch|\baxios|\$\.ajax|(?:\$http|\baxios|\bhttp|\bapi|\bthis\.http)\.(?:get|post|put|patch|delete|head|jsonp|request))\s*\(/g;
  for (const call of text.matchAll(calls)) {
    if (detectedCalls.has(call.index!)) continue;
    hasNetwork = true;
    out.unresolved.push(`${rel}: llamada de red con URL o método sin resolver (${call[0].slice(0, -1).trim()})`);
  }
  return { hasRoutes, hasNetwork };
}

function frameworkOf(root: string, text: string): ScanResult["framework"] {
  let deps = "";
  try {
    deps = readFileSync(join(root, "package.json"), "utf8");
  } catch {
    /* sin package.json */
  }
  if (/"@angular\/core"/.test(deps)) return "angular";
  if (/"react"/.test(deps)) return "react";
  if (/"angular"\s*:|"angularjs"|angular-route|ui-router|angular-ui-router/.test(deps) || /angular\.module\(/.test(text)) return "angularjs";
  return "unknown";
}

function angularJsPrefix(root: string, text: string): string {
  if (/html5Mode\(\s*(true|\{[^}]*enabled\s*:\s*true)/.test(text)) return "";
  const hp = /hashPrefix\(\s*(['"`])([^'"`]*)\1\s*\)/.exec(text);
  if (hp) return hp[2] === "" ? "#" : `#${hp[2]}`;
  try {
    const pkg = readFileSync(join(root, "package.json"), "utf8");
    const v = /"angular"\s*:\s*"[\^~>=\s]*(\d+)\.(\d+)/.exec(pkg);
    if (v) return Number(v[1]) > 1 || (Number(v[1]) === 1 && Number(v[2]) >= 6) ? "#!" : "#";
  } catch {
    /* sin package.json */
  }
  return "#!";
}

export function scanApp(appDir: string): ScanResult {
  const { sources, templates } = walk(appDir);
  const out = { routes: [] as ScanRoute[], modals: [] as ScanModal[], endpoints: [] as ScanEndpoint[], unresolved: [] as string[] };
  const routeFiles: string[] = [];
  const networkFiles: string[] = [];
  const hash = createHash("sha256");
  let all = "";
  for (const rel of sources) {
    let text: string;
    try {
      text = readFileSync(join(appDir, rel), "utf8");
    } catch {
      continue;
    }
    const r = scanFile(rel, text, out);
    if (r.hasRoutes) routeFiles.push(rel);
    if (r.hasNetwork) networkFiles.push(rel);
    if (r.hasRoutes || r.hasNetwork || /\.(module|config)\(|angular\.module|\$locationProvider/.test(text)) {
      hash.update(rel).update("\0").update(text).update("\0");
      if (all.length < 400_000) all += text.slice(0, 20_000);
    }
  }
  for (const t of templates) {
    try {
      hash.update(t).update("\0").update(readFileSync(join(appDir, t)));
    } catch {
      /* fichero que desapareció */
    }
  }
  const framework = frameworkOf(appDir, all);
  const routePrefix = framework === "angularjs" ? angularJsPrefix(appDir, all) : "";

  // ui-router: la URL de un estado hijo es la del padre + la suya. El padre es `parent:` o el prefijo del nombre con puntos.
  const byName = new Map(out.routes.filter((r) => r.name).map((r) => [r.name!, r]));
  for (const r of out.routes) {
    if (r.kind !== "ui-router" || !r.name || !r.path) continue;
    let parent = r.name.includes(".") ? r.name.slice(0, r.name.lastIndexOf(".")) : "";
    let guard = 0;
    let full = r.path;
    while (parent && guard++ < 8) {
      const p = byName.get(parent);
      if (!p) break;
      if (p.path && !p.path.startsWith("^")) full = p.path + full;
      parent = p.name!.includes(".") ? p.name!.slice(0, p.name!.lastIndexOf(".")) : "";
    }
    r.path = full.replace(/^\^/, "");
  }
  for (const r of out.routes) {
    r.params = /[:{]/.test(r.path) || /\([^)]*\)/.test(r.path);
    if (r.path === "") r.abstract = true;
  }

  const seen = new Set<string>();
  const routes = out.routes.filter((r) => {
    const k = `${r.kind}|${r.name ?? ""}|${r.path}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const seenEp = new Set<string>();
  const endpoints = out.endpoints.filter((e) => {
    const k = `${e.method} ${e.url}`;
    if (seenEp.has(k)) return false;
    seenEp.add(k);
    return true;
  });
  const unresolved = [...new Set(out.unresolved)];
  if (framework === "unknown") unresolved.push("no se reconoció el framework: la IA tendrá que descubrir las pantallas");
  if (framework !== "unknown" && !routes.length) unresolved.push("no se encontraron rutas en el código: la IA tendrá que descubrir las pantallas");

  return {
    framework,
    routePrefix,
    routes,
    modals: out.modals,
    endpoints,
    sourceFiles: sources,
    networkFiles,
    routeFiles,
    templates,
    unresolved,
    hash: hash.digest("hex").slice(0, 16),
  };
}

/** Ruta concreta para capturar: parámetros sustituidos por un valor de ejemplo y prefijo hash de AngularJS. */
export function concretePath(r: ScanRoute, prefix: string): string {
  let p = r.path.replace(/\([^)]*\)/g, "").replace(/\?.*$/, "");
  p = p.replace(/:[A-Za-z_]\w*\??/g, "1").replace(/\{[^}]*\}/g, "1").replace(/\/+/g, "/");
  if (!p.startsWith("/")) p = `/${p}`;
  if (r.kind === "angular" || r.kind === "react") return p;
  return prefix ? `/${prefix}${p === "/" ? "/" : p}` : p;
}

export interface Generated { states: string[]; flows: string[]; mocks: string[] }

interface StateDoc { id: string; title: string; kind: string; route?: string; mocks?: string[]; description?: string; source?: { file: string }; [k: string]: unknown }

/**
 * Escribe con código lo mecánico del catálogo, sin tocar nada de lo que ya existe:
 *  - una página por ruta que aún no esté en states.yaml,
 *  - un flujo goto + capture por cada página que ningún flujo capture ya,
 *  - un esqueleto de mocks con las llamadas de red resueltas (la IA solo rellena las respuestas).
 */
export function generateCatalog(appDir: string, scan: ScanResult): Generated {
  const dir = chipDir(appDir);
  const gen: Generated = { states: [], flows: [], mocks: [] };
  const statesFile = join(dir, "states.yaml");
  if (!exists(statesFile)) return gen;
  const doc = readStructured<{ states: StateDoc[] }>(statesFile) ?? { states: [] };
  const states = doc.states ?? [];
  const ids = new Set(states.map((s) => s.id));
  const routes = new Set(states.filter((s) => s.route).map((s) => s.route));

  for (const r of scan.routes) {
    if (r.abstract || (r.kind !== "angular" && r.kind !== "react" && !r.path && !r.name)) continue;
    if (r.kind === "ui-router" && !r.path) continue;
    const route = concretePath(r, scan.routePrefix);
    if (routes.has(route) || (scan.routePrefix && route === `/${scan.routePrefix}/` && routes.has("/"))) continue; // la portada de una app con rutas hash ya es «/»
    let id = slug(r.name ?? (r.path === "/" || r.path === "" ? "home" : r.path));
    if (ids.has(id)) {
      let n = 2;
      while (ids.has(`${id}-${n}`)) n++;
      id = `${id}-${n}`;
    }
    ids.add(id);
    routes.add(route);
    const title = (r.name ?? r.path).replace(/^\//, "").replace(/[-_./:]+/g, " ").trim() || "Home";
    states.push({
      id,
      title: title.charAt(0).toUpperCase() + title.slice(1),
      kind: "page",
      route,
      ...(r.params ? { description: "Ruta con parámetros: se captura con un valor de ejemplo (1)." } : {}),
      source: { file: r.file },
    });
    gen.states.push(id);
  }
  if (gen.states.length) writeText(statesFile, `# Estados detectados del código por chip-chop; la IA o tú podéis completarlos (modales, pestañas, ready, mask).\n${YAML.stringify({ states })}`);

  // flujos: un goto + capture por página que ningún flujo capture ya
  const flowsDir = join(dir, "flows");
  const captured = new Set<string>();
  if (exists(flowsDir)) {
    for (const f of listFiles(flowsDir)) {
      try {
        const fl = readStructured<{ steps?: { capture?: string }[] }>(f);
        for (const st of fl?.steps ?? []) if (st.capture) captured.add(st.capture);
      } catch {
        /* un flujo roto lo señala validate */
      }
    }
  }
  for (const s of states) {
    if (s.kind !== "page" || !s.route || captured.has(s.id)) continue;
    const file = join(flowsDir, `${s.id}.flow.yaml`);
    if (exists(file)) continue;
    writeText(file, YAML.stringify({ id: s.id, title: `Abrir ${s.title}`, ...(s.mocks?.length ? { mocks: s.mocks } : {}), steps: [{ goto: s.route }, { capture: s.id }] }));
    gen.flows.push(s.id);
  }

  // esqueleto de mocks con las llamadas resueltas
  const mockFile = join(dir, "mocks", "scan", "endpoints.mock.json");
  const wanted = scan.endpoints.filter((e) => e.resolved && !/^https?:\/\/(?!localhost)/.test(e.url));
  if (wanted.length && !exists(mockFile)) {
    const norm = (u: string): string => (u.startsWith("/") ? u : `/${u}`).replace(/\{([^}]+)\}/g, ":$1");
    const mock = {
      id: "scan/endpoints",
      description: "Esqueleto generado del código: una entrada por llamada de red detectada. La IA rellena `response` y `responseSchema`.",
      scenario: "happy",
      generatedFrom: [...new Set(wanted.map((e) => e.file))].map((file) => ({ file })),
      requests: wanted.map((e) => ({ match: { method: e.method, url: norm(e.url.replace(/\?.*$/, "")) }, response: { status: 200, json: {} } })),
    };
    writeText(mockFile, `${JSON.stringify(mock, null, 2)}\n`);
    gen.mocks.push("scan/endpoints");
  }
  return gen;
}

/** Contexto compacto para la IA, guardado en .chipchop/ai/scan.json: sustituye a "lee el código fuente". */
export function scanContext(scan: ScanResult): string {
  const compact = {
    framework: scan.framework,
    routePrefix: scan.routePrefix,
    routes: scan.routes.map((r) => ({ path: r.path, ...(r.name ? { name: r.name } : {}), ...(r.template ? { template: r.template } : {}), ...(r.controller ? { controller: r.controller } : {}), file: r.file, ...(r.abstract ? { abstract: true } : {}) })),
    modals: scan.modals,
    endpoints: scan.endpoints.map((e) => `${e.method} ${e.url}${e.resolved ? "" : " (incompleta)"}  <- ${e.file}`),
    routeFiles: scan.routeFiles,
    networkFiles: scan.networkFiles,
    templates: scan.templates,
    unresolved: scan.unresolved,
  };
  return JSON.stringify(compact, null, 1);
}
