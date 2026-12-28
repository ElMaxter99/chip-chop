import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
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

/** Scripts of the project that `npm install` runs after installing, for example `postinstall: bower install`, as `npm run` needs them. */
export function installScripts(projectDir: string): string[] {
  const scripts = readJson<Manifest>(join(projectDir, "package.json"))?.scripts ?? {};
  // `npm run install` already runs preinstall and postinstall, and so does `npm run prepare` with its own.
  const around = (name: string): string[] => (scripts[name] ? [name] : [`pre${name}`, `post${name}`]);
  return [...around("install"), "prepublish", ...around("prepare")].filter((name) => scripts[name]);
}

function packageFolders(nodeModules: string): { name: string; dir: string }[] {
  const names = (dir: string): string[] => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name);
    } catch { return []; }
  };
  return names(nodeModules).flatMap((name) => (name.startsWith("@") ? names(join(nodeModules, name)).map((own) => `${name}/${own}`) : [name]))
    .flatMap((name) => {
      const dir = join(nodeModules, name);
      return [{ name, dir }, ...packageFolders(join(dir, "node_modules"))];
    });
}

/** Installed packages with compiled code, which only works in the Node major they were installed with. */
export function nativePackages(projectDir: string): string[] {
  return [...new Set(packageFolders(join(projectDir, "node_modules"))
    // The names go into a command.
    .filter(({ name, dir }) => /^(?:@\w[\w.-]*\/)?\w[\w.-]*$/.test(name) && existsSync(join(dir, "binding.gyp"))).map(({ name }) => name))];
}

const hiddenLock = (projectDir: string): string => join(projectDir, "node_modules", ".package-lock.json");

/** npm 7 (Node 15) and later leave this file. An older Node cannot have made the installation. */
export const installedByModernNpm = (projectDir: string): boolean => existsSync(hiddenLock(projectDir));

/**
 * npm 6 downloads again every package without `_integrity` in its package.json, which is where it writes it itself.
 * npm 7 and later write it in a separate file: this copies it, so that npm 6 recognizes what they installed.
 */
export function markForOldNpm(projectDir: string): void {
  const packages = readJson<{ packages?: Record<string, { integrity?: string; link?: boolean }> }>(hiddenLock(projectDir))?.packages ?? {};
  for (const [path, { integrity, link }] of Object.entries(packages)) {
    if (!integrity || link || !path.startsWith("node_modules/") || path.split("/").includes("..")) continue;
    const file = join(projectDir, path, "package.json");
    const manifest = readJson<Record<string, unknown>>(file);
    if (manifest && !manifest._integrity) writeFileSync(file, JSON.stringify({ ...manifest, _integrity: integrity }, null, 2));
  }
}

/** Packages of an npm lockfile that are not installed with that exact version. */
function lockMismatches(lock: { packages?: Record<string, LockEntry>; dependencies?: Record<string, LockEntry> }, installedDir: string): string[] {
  const reasons: string[] = [];
  const check = (path: string, entry: LockEntry): void => {
    if (entry.link || !entry.version) return;
    const installed = readJson<Manifest>(join(installedDir, path, "package.json"))?.version;
    if (installed === undefined && (entry.optional || entry.devOptional || entry.peer || entry.bundled)) return;
    // Lockfile v1 stores the URL as the version of git and tarball dependencies.
    if (installed === entry.version || (installed !== undefined && !semver.valid(entry.version))) return;
    const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    reasons.push(installed ? `${name} es ${installed} y la rama usa ${entry.version}` : `falta ${name}`);
  };
  const walk = (entries: Record<string, LockEntry> | undefined, parent: string): void => {
    for (const [name, entry] of Object.entries(entries ?? {})) {
      const path = `${parent}node_modules/${name}`;
      check(path, entry);
      walk(entry.dependencies, `${path}/`);
    }
  };
  if (lock.packages) {
    for (const [path, entry] of Object.entries(lock.packages)) if (path.startsWith("node_modules/")) check(path, entry);
  } else walk(lock.dependencies, "");
  return reasons;
}

/**
 * Why the `node_modules` of `installedDir` is not what `branchDir` needs; empty when it is. Checks every package.json
 * range, also those of the dependencies, and the exact versions of the branch's lockfile if it has one. Any doubt is a reason.
 */
export function modulesMismatches(installedDir: string, branchDir: string): string[] {
  const branch = readJson<Manifest>(join(branchDir, "package.json"));
  if (!branch) return ["la rama no tiene un package.json legible"];
  if (branch.workspaces) return ["el proyecto usa workspaces"];
  if (!existsSync(join(installedDir, "node_modules"))) return ["tu carpeta no tiene node_modules"];
  const bin = join(installedDir, "node_modules", ".bin");
  const forWindows = existsSync(bin) && readdirSync(bin).some((file) => file.endsWith(".cmd"));
  if (existsSync(bin) && readdirSync(bin).length && forWindows !== (process.platform === "win32")) return ["se instaló en otro sistema operativo"];

  // The dependencies of the project itself. npm 7 and later also install its peers, unless they are marked as optional.
  const declared = (manifest: Manifest | undefined): Record<string, string> => ({
    ...Object.fromEntries(Object.entries(manifest?.peerDependencies ?? {}).filter(([name]) => !manifest?.peerDependenciesMeta?.[name]?.optional)),
    ...manifest?.devDependencies, ...manifest?.dependencies, ...manifest?.optionalDependencies,
  });
  const ownSpecs = declared(readJson<Manifest>(join(installedDir, "package.json")));
  const seen = new Set<string>();
  const reasons = new Set<string>();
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
        reasons.add(`falta ${name}`);
        continue;
      }
      const dir = join(chain[depth]!, "node_modules", name);
      const installed = readJson<Manifest>(join(dir, "package.json"));
      if (!installed) {
        reasons.add(`${name} está incompleto`);
        continue;
      }
      const range = semver.validRange(String(spec).replace(/^npm:(?:@[^/]+\/)?[^@]+@?/, ""), { loose: true });
      if (range === null) {
        // A tag, a git URL or a folder: only the same text in the project says that it is the same.
        if (root && ownSpecs[name] !== spec) reasons.add(`${name} viene de «${spec}»`);
      } else if (!installed.version || !semver.satisfies(installed.version, range, { loose: true, includePrerelease: true })) {
        reasons.add(`${name} es ${installed.version ?? "de versión desconocida"} y se necesita ${spec}`);
      }
      if (seen.has(dir) || lstatSync(dir).isSymbolicLink()) continue;
      seen.add(dir);
      pending.push({ chain: [...chain.slice(0, depth + 1), dir], manifest: { dependencies: installed.dependencies, optionalDependencies: installed.optionalDependencies } });
    }
  }
  const lockFile = ["npm-shrinkwrap.json", "package-lock.json"].map((file) => join(branchDir, file)).find((file) => existsSync(file));
  if (lockFile) {
    const lock = readJson<Parameters<typeof lockMismatches>[0]>(lockFile);
    for (const reason of lock ? lockMismatches(lock, installedDir) : ["el lockfile de la rama no se puede leer"]) reasons.add(reason);
  }
  return [...reasons];
}
