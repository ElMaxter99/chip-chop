import type { RelPath } from "../../contracts/index.js";
import { IGNORED_DIRS, TOOLING } from "../angularjs/sources.js";

const SCRIPT = /\.(m|c)?[jt]sx?$/i;
/** Tests, stories and type declarations: they are not part of the app. */
const SKIPPED = /(\.min\.|\.d\.[cm]?ts$|[._-](spec|test|stories|story)\.[cm]?[jt]sx?$|^(gulpfile|gruntfile|setupTests|jest\.setup|vitest\.setup)\b)/i;
/** Names that in a modern app are a folder of the app as often as a folder of tools. */
const SOMETIMES_SOURCE = new Set(["docs", "build", "out", "vendor", "vendors", "test", "tests"]);

export interface SpaFiles {
  scripts: Set<RelPath>;
  templates: Set<RelPath>;
  /** Everything in the revision, to tell a missing file from one that is only not analyzed. */
  all: Set<RelPath>;
}

export function classifySpa(paths: RelPath[]): SpaFiles {
  const out: SpaFiles = { scripts: new Set(), templates: new Set(), all: new Set(paths) };
  for (const path of [...out.all].sort()) {
    const parts = path.split("/");
    const name = parts.pop()!;
    const src = parts.lastIndexOf("src");
    if (parts.some((d, i) => (IGNORED_DIRS.has(d) && !(src >= 0 && i > src && SOMETIMES_SOURCE.has(d))) || (d.startsWith(".") && d.length > 1))) continue;
    if (SCRIPT.test(name)) {
      if (!SKIPPED.test(name) && !TOOLING.test(name)) out.scripts.add(path);
    } else if (/\.html?$/i.test(name)) out.templates.add(path);
  }
  return out;
}
