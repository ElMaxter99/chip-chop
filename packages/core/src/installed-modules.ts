import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";

interface Manifest {
  version?: string;
  workspaces?: unknown;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}
interface LockEntry { version?: string; optional?: boolean; devOptional?: boolean; peer?: boolean; bundled?: boolean; link?: boolean; dependencies?: Record<string, LockEntry> }

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as T;
  } catch {
    return undefined;
  }
}

/** npm runs these scripts of the project itself after installing, for example `postinstall: bower install`. */
export function hasInstallScripts(projectDir: string): boolean {
  const scripts = readJson<Manifest>(join(projectDir, "package.json"))?.scripts ?? {};
  return ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"].some((name) => scripts[name]);
}

/** First package of an npm lockfile that is not installed with that exact version. */
function lockMismatch(lock: { packages?: Record<string, LockEntry>; dependencies?: Record<string, LockEntry> }, installedDir: string): string | undefined {
  const differs = (path: string, entry: LockEntry): string | undefined => {
    if (entry.link || !entry.version) return undefined;
    const installed = readJson<Manifest>(join(installedDir, path, "package.json"))?.version;
    if (installed === undefined && (entry.optional || entry.devOptional || entry.peer || entry.bundled)) return undefined;
    // Lockfile v1 stores the URL as the version of git and tarball dependencies.
    if (installed === entry.version || (installed !== undefined && !semver.valid(entry.version))) return undefined;
    const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    return installed ? `${name} es ${installed} y la rama usa ${entry.version}` : `falta ${name}`;
  };
  if (lock.packages) {
    for (const [path, entry] of Object.entries(lock.packages)) {
      const reason = path.startsWith("node_modules/") ? differs(path, entry) : undefined;
      if (reason) return reason;
    }
    return undefined;
  }
  const walk = (entries: Record<string, LockEntry> | undefined, parent: string): string | undefined => {
    for (const [name, entry] of Object.entries(entries ?? {})) {
      const path = `${parent}node_modules/${name}`;
      const reason = differs(path, entry) ?? walk(entry.dependencies, `${path}/`);
      if (reason) return reason;
    }
    return undefined;
  };
  return walk(lock.dependencies, "");
}

/**
 * Why the `node_modules` of `installedDir` is not what `branchDir` needs, or undefined when it is. Checks every package.json
 * range, also those of the dependencies, and the exact versions of the branch's lockfile if it has one. Any doubt is a reason.
 */
export function modulesMismatch(installedDir: string, branchDir: string): string | undefined {
  const branch = readJson<Manifest>(join(branchDir, "package.json"));
  if (!branch) return "la rama no tiene un package.json legible";
  if (branch.workspaces) return "el proyecto usa workspaces";
  if (!existsSync(join(installedDir, "node_modules"))) return "tu carpeta no tiene node_modules";
  const bin = join(installedDir, "node_modules", ".bin");
  const forWindows = existsSync(bin) && readdirSync(bin).some((file) => file.endsWith(".cmd"));
  if (existsSync(bin) && readdirSync(bin).length && forWindows !== (process.platform === "win32")) return "se instaló en otro sistema operativo";

  // The dependencies of the project itself. npm 7 and later also install its peers, unless they are marked as optional.
  const declared = (manifest: Manifest | undefined): Record<string, string> => ({
    ...Object.fromEntries(Object.entries(manifest?.peerDependencies ?? {}).filter(([name]) => !manifest?.peerDependenciesMeta?.[name]?.optional)),
    ...manifest?.devDependencies, ...manifest?.dependencies, ...manifest?.optionalDependencies,
  });
  const ownSpecs = declared(readJson<Manifest>(join(installedDir, "package.json")));
  const seen = new Set<string>();
  // Each folder of `chain` contains the next one; Node looks for a package from the last to the first.
  const pending: { chain: string[]; manifest: Manifest }[] = [{ chain: [installedDir], manifest: { ...branch, dependencies: declared(branch) } }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { chain, manifest } = next;
    const root = chain.length === 1;
    for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
      const optional = !!manifest.optionalDependencies && Object.hasOwn(manifest.optionalDependencies, name);
      let depth = chain.length - 1;
      while (depth >= 0 && !existsSync(join(chain[depth]!, "node_modules", name, "package.json"))) depth--;
      if (depth < 0) {
        // Optional means that it may be missing, not that another version is valid.
        if (optional) continue;
        return `falta ${name}`;
      }
      const dir = join(chain[depth]!, "node_modules", name);
      const installed = readJson<Manifest>(join(dir, "package.json"));
      if (!installed) return `${name} está incompleto`;
      const range = semver.validRange(String(spec).replace(/^npm:(?:@[^/]+\/)?[^@]+@?/, ""), { loose: true });
      if (range === null) {
        // A tag, a git URL or a folder: only the same text in the project says that it is the same.
        if (root && ownSpecs[name] !== spec) return `${name} viene de «${spec}»`;
      } else if (!installed.version || !semver.satisfies(installed.version, range, { loose: true, includePrerelease: true })) {
        return `${name} es ${installed.version ?? "de versión desconocida"} y se necesita ${spec}`;
      }
      if (seen.has(dir) || lstatSync(dir).isSymbolicLink()) continue;
      seen.add(dir);
      pending.push({ chain: [...chain.slice(0, depth + 1), dir], manifest: { dependencies: installed.dependencies, optionalDependencies: installed.optionalDependencies } });
    }
  }
  const lockFile = ["npm-shrinkwrap.json", "package-lock.json"].map((file) => join(branchDir, file)).find((file) => existsSync(file));
  if (!lockFile) return undefined;
  const lock = readJson<Parameters<typeof lockMismatch>[0]>(lockFile);
  return lock ? lockMismatch(lock, installedDir) : "el lockfile de la rama no se puede leer";
}
