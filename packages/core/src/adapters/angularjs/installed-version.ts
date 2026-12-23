import { parse as parseYaml } from "yaml";
import type { RelPath } from "../../contracts/index.js";

/** Last minor of AngularJS. The project ended with 1.8.3, so an open range (`^1.5.0`) always installs it. */
const LAST_MINOR = 8;

export const LOCKFILE_NAMES = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"];

const parse = (text: string): { major: number; minor?: number; patch?: number } | undefined => {
  const m = /^[v=\s]*(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text);
  return m ? { major: Number(m[1]), ...(m[2] ? { minor: Number(m[2]) } : {}), ...(m[3] ? { patch: Number(m[3]) } : {}) } : undefined;
};

/** Highest AngularJS minor a semver range accepts; undefined when the text is not a range (a git URL, a file). */
function highestMinor(range: string): number | undefined {
  const text = range.trim().replace(/^npm:.*@/, "");
  if (/^(\*|x|latest|)$/i.test(text)) return LAST_MINOR;
  const hyphen = /^\S+\s+-\s+(\S+)$/.exec(text);
  let highest = LAST_MINOR;
  for (const part of hyphen ? [`<=${hyphen[1]}`] : text.replace(/([<>=~^])\s+/g, "$1").split(/\s+/)) {
    const [, operator = "", rest = ""] = /^([<>]=?|[~^=])?(.*)$/.exec(part)!;
    const v = parse(rest);
    if (!v) return undefined;
    if (operator.startsWith(">")) continue;
    if (operator === "<" && v.major === 1) highest = Math.min(highest, v.patch ? v.minor! : (v.minor ?? 0) - 1);
    else if (v.major === 1 && v.minor !== undefined && operator !== "^") highest = Math.min(highest, v.minor);
    else if (v.major < 1) return undefined;
  }
  return highest >= 0 ? highest : undefined;
}

/**
 * Version that an install of this range leaves in the project, as far as the minor goes: `^1.5.0` installs 1.8,
 * and AngularJS changes its default URLs between minors. The declared text is kept when it already says that minor.
 */
export function versionOfRange(range: string): string | undefined {
  const declared = /(?<![\d.])(1\.\d+(?:\.\d+)?)/.exec(range)?.[1];
  const minors = range.split("||").map(highestMinor).filter((m): m is number => m !== undefined);
  if (!minors.length) return declared;
  const minor = Math.max(...minors);
  return declared && parse(declared)?.minor === minor ? declared : `1.${minor}`;
}

/** Exact version in a lockfile; undefined when it does not say it, or says several without telling which one is this. */
export function versionOfLockfile(path: RelPath, text: string, name: string, range: string, folder: string): string | undefined {
  const exact = (value: unknown): string | undefined => (typeof value === "string" ? /^1\.\d+\.\d+/.exec(value)?.[0] : undefined);
  if (path.endsWith(".json")) {
    try {
      const lock = JSON.parse(text) as { packages?: Record<string, { version?: unknown }>; dependencies?: Record<string, { version?: unknown }> };
      const own = lock.packages?.[`${folder ? `${folder}/` : ""}node_modules/${name}`] ?? lock.packages?.[`node_modules/${name}`];
      return exact(own?.version ?? lock.dependencies?.[name]?.version);
    } catch {
      return undefined;
    }
  }
  if (path.endsWith(".yaml")) return pnpmVersion(text, name, folder, exact);
  const found = [...text.matchAll(new RegExp(`^("?${name}@[^\\n]*):\\r?\\n\\s+version:? "?(1\\.\\d+\\.\\d+)`, "gm"))].map((m) => ({ asked: m[1]!.replace(/"/g, "").split(/,\s*/), version: m[2]! }));
  const mine = found.find((f) => f.asked.some((a: string) => a === `${name}@${range}` || a === `${name}@npm:${range}`));
  return mine?.version ?? (new Set(found.map((f) => f.version)).size === 1 ? found[0]!.version : undefined);
}

type PnpmDependencies = Partial<Record<"dependencies" | "devDependencies" | "optionalDependencies", Record<string, unknown>>>;

/** pnpm keeps what each project of a workspace installs under `importers`; old files of a single project, at the top. */
function pnpmVersion(text: string, name: string, folder: string, exact: (value: unknown) => string | undefined): string | undefined {
  try {
    const lock = parseYaml(text) as (PnpmDependencies & { importers?: Record<string, PnpmDependencies> }) | null;
    const own = lock?.importers ? lock.importers[folder || "."] : lock;
    const entry = own?.dependencies?.[name] ?? own?.devDependencies?.[name] ?? own?.optionalDependencies?.[name];
    return exact(typeof entry === "object" ? (entry as { version?: unknown } | null)?.version : entry);
  } catch {
    return undefined;
  }
}
