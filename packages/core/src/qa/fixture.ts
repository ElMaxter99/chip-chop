// Loader of examples/fixtures/qa-agenda, the runnable AngularJS app of the W8 suite: its revisions,
// scenarios, recorded flows and hand-written ground truth. Test support only: nothing in production imports it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTRACTS_VERSION, assertContract, contentHash, evidenceId, recipeHash, repoIdFromRootCommit, routeId, serviceCallId, serviceId, unknownId,
} from "../contracts/index.js";
import type {
  AppInventory, BuildRecipe, CommitSha, Evidence, FixtureSet, HttpMethod, ProjectRevision, RecordedFlow, RelPath,
} from "../contracts/index.js";
import { memoryTree } from "../contracts/testing/fakes.js";
import type { AdapterCase } from "../contracts/testing/conformance.js";
import { angularJsDemoModules } from "../demoRepo.js";

const here = dirname(fileURLToPath(import.meta.url));
export const fixturesRoot = resolve(here, "../../../../examples/fixtures");
const qaDir = join(fixturesRoot, "qa-agenda");

export const QA_REVISIONS = ["base", "css", "route-added", "route-removed", "nav-changed", "broken-build", "hanging-build"] as const;
export type QaRevision = (typeof QA_REVISIONS)[number];
export const QA_SCENARIOS = ["default", "empty", "server-error", "missing-endpoint", "anonymous"] as const;
export type QaScenario = (typeof QA_SCENARIOS)[number];

/** Text files as LF, so a Windows checkout gives the same content (and commits) as Linux. */
const readText = (file: string): string => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const readJson = <T>(file: string): T => JSON.parse(readText(file)) as T;

export function listFiles(root: string): RelPath[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(root, join(e.parentPath, e.name)).split(sep).join("/"))
    .sort();
}

const readTree = (root: string): Record<RelPath, string> =>
  existsSync(root) ? Object.fromEntries(listFiles(root).map((f) => [f, readText(join(root, f))])) : {};

interface Changes {
  description: string;
  replace?: { file: RelPath; from: string; to: string }[];
  delete?: RelPath[];
}

/** Every file of a revision: base/ plus the exact replacements, deletions and files/ of the revision. */
export function qaFiles(revision: QaRevision): Record<RelPath, string> {
  const files = readTree(join(qaDir, "base"));
  if (revision === "base") return files;
  const dir = join(qaDir, "revisions", revision);
  const changes = readJson<Changes>(join(dir, "changes.json"));
  for (const { file, from, to } of changes.replace ?? []) {
    const parts = (files[file] ?? "").split(from);
    assert.equal(parts.length, 2, `${revision}: "${from}" must appear exactly once in ${file}`);
    files[file] = parts.join(to);
  }
  for (const file of changes.delete ?? []) {
    assert.ok(file in files, `${revision}: ${file} does not exist in base`);
    delete files[file];
  }
  return { ...files, ...readTree(join(dir, "files")) };
}

/** URL paths of the app's own files once built: what an XHR may read without a mock. */
export const qaStaticFiles = (revision: QaRevision): string[] => Object.keys(qaFiles(revision)).filter((f) => /^(?:app|css)\//.test(f)).map((f) => `/${f}`);

export interface QaExpected {
  build: "ok" | "fails" | "hangs";
  abstractStates: string[];
  routes: { path: string; name: string; file: RelPath }[];
  serviceCalls: { method: HttpMethod; url: string; file: RelPath }[];
  /** Calls whose URL is built at runtime: static analysis must report them as unresolved. */
  dynamicCalls: { method: HttpMethod; file: RelPath }[];
}

/** Ground truth written by hand from the source, never generated from an analyzer. */
export function qaExpected(revision: QaRevision): QaExpected {
  type Entry = Partial<QaExpected> & { addRoutes?: QaExpected["routes"]; removeRoutes?: string[]; addServiceCalls?: QaExpected["serviceCalls"] };
  const all = readJson<Record<QaRevision, Entry>>(join(qaDir, "expected.json"));
  const { addRoutes = [], removeRoutes = [], addServiceCalls = [], ...rest } = all[revision];
  const merged = { ...(all.base as QaExpected), ...rest };
  return {
    ...merged,
    routes: [...merged.routes.filter((r) => !removeRoutes.includes(r.path)), ...addRoutes],
    serviceCalls: [...merged.serviceCalls, ...addServiceCalls],
  };
}

export const qaScenarioFile = (scenario: QaScenario): string => join(qaDir, "base", ".chipchop", "fixtures", `${scenario}.fixtures.json`);
export const qaFixtureSet = (scenario: QaScenario): FixtureSet => assertContract("fixtureSet", readJson(qaScenarioFile(scenario)));
export const qaFlows = (): RecordedFlow[] => readJson(join(qaDir, "flows.json"));

/** AngularJS and ui-router come from npm, installed with the AngularJS demo (CI already does it). */
const VENDOR = [["angular", "angular.min.js"], ["@uirouter", "angularjs", "release", "angular-ui-router.min.js"]].map((p) => join(angularJsDemoModules, ...p));
export const qaInstalled = (): boolean => VENDOR.every((f) => existsSync(f));

export interface QaRepo {
  dir: string;
  rootCommit: CommitSha;
  commits: Record<QaRevision, CommitSha>;
  remove(): void;
}

/** Temporary git repo: `main` = base, one branch per revision. Fixed dates, so the SHAs are always the same. */
export function makeQaRepo(): QaRepo {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-qa-"));
  const date = "2026-01-15T09:00:00Z";
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=QA", "-c", "user.email=qa@example.com", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], {
      cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    }).trim();
  const commits = {} as Record<QaRevision, CommitSha>;
  git("init", "-q", "-b", "main");
  const vendor = VENDOR.filter((f) => existsSync(f));
  for (const revision of QA_REVISIONS) {
    if (revision !== "base") {
      git("checkout", "-q", "-b", revision, "main");
      git("rm", "-rq", ".");
    }
    for (const [file, text] of Object.entries(qaFiles(revision))) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    if (vendor.length) mkdirSync(join(dir, "vendor"), { recursive: true });
    for (const file of vendor) copyFileSync(file, join(dir, "vendor", basename(file)));
    git("add", "-A");
    git("commit", "-qm", revision);
    commits[revision] = git("rev-parse", "HEAD");
  }
  git("checkout", "-q", "main");
  return { dir, rootCommit: commits.base, commits, remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) };
}

export const qaRecipe = (): BuildRecipe => ({
  packageManager: "npm", build: "node build.mjs", serve: { kind: "static", dir: "dist", entry: "index.html" }, origin: "manual", evidence: [],
});

/** The same app served by the project's own command: its files cannot be listed, only confirmed one by one. */
export const qaCommandRecipe = (): BuildRecipe => ({ ...qaRecipe(), serve: { kind: "command", command: "node server.mjs {port}", url: "http://127.0.0.1:{port}" } });

export function qaRevision(repo: QaRepo, revision: QaRevision, recipe = qaRecipe()): ProjectRevision {
  return {
    schemaVersion: CONTRACTS_VERSION, repoId: repoIdFromRootCommit(repo.rootCommit), ref: revision === "base" ? "main" : revision, commit: repo.commits[revision],
    framework: "angularjs", adapter: ORACLE, buildRecipeHash: recipeHash(recipe), resolvedAt: "2026-01-15T09:00:00.000Z",
  };
}

const ORACLE = { id: "qa-oracle", version: "0.0.0" };

/** Inventory built from the ground truth, for runs where the W1 adapter does not take part. */
export function qaInventory(revision: QaRevision, repoId: string, commit: CommitSha): AppInventory {
  const files = qaFiles(revision);
  const expected = qaExpected(revision);
  const evidence = new Map<string, Evidence>();
  const cite = (file: RelPath, symbol: string): string => {
    const line = files[file]!.split("\n").findIndex((l) => l.includes(symbol)) + 1;
    const base = { origin: "manual" as const, kind: "source" as const, commit, file, range: { startLine: Math.max(line, 1) }, symbol };
    const item: Evidence = { id: evidenceId(base), ...base, confidence: "high", verification: "unverified" };
    evidence.set(item.id, item);
    return item.id;
  };
  const unknownIds: string[] = [];
  const services = [...new Set([...expected.serviceCalls, ...expected.dynamicCalls].map((c) => c.file))].map((file) => {
    const id = serviceId(file, file);
    const cited = [cite(file, "$http.")];
    return {
      id, name: file, file, origin: "manual" as const, evidence: cited,
      calls: [
        ...expected.serviceCalls.filter((c) => c.file === file).map((c) => ({ id: serviceCallId(id, c.method, c.url), method: c.method, urlPattern: c.url, resolved: true, evidence: cited })),
        ...expected.dynamicCalls.filter((c) => c.file === file).map((c) => {
          const unknown = unknownId("dynamic-endpoint", [{ file, hash: contentHash(files[file]) }]);
          unknownIds.push(unknown);
          return { id: serviceCallId(id, c.method, "*"), method: c.method, urlPattern: "*", resolved: false, unknownId: unknown, evidence: cited };
        }),
      ],
    };
  });
  return assertContract("inventory", {
    schemaVersion: CONTRACTS_VERSION, repoId, commit, adapter: ORACLE, routePrefix: "#!",
    routes: expected.routes.map((r) => ({
      id: routeId(r.path), path: r.path, name: r.name, abstract: false, componentIds: [], origin: "manual", evidence: [cite(r.file, `"${r.name}`)],
      params: [...r.path.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1]!, optional: false, example: "c-001" })),
    })),
    components: [], actions: [], services, relations: [], evidence: [...evidence.values()], unknownIds,
  });
}

/** `/api/contacts/:id` = `/api/contacts/:contactId` = `/api/contacts/*`: the name of the parameter is not part of the truth. */
const sameUrl = (a: string, b: string): boolean => [a, b].map((u) => u.replace(/:\w+/g, "*")).every((u, _i, all) => u === all[0]);

/**
 * Cases for `adapterConformance` (W1): the adapter must find what the ground truth says, for every revision.
 * Usage: `adapterConformance(() => new AngularJsAdapter(), qaAdapterCases())`.
 */
export function qaAdapterCases(): AdapterCase[] {
  return QA_REVISIONS.map((revision, i) => ({
    name: `qa-agenda ${revision}`,
    tree: memoryTree(String(i + 1).repeat(40), qaFiles(revision)),
    check: ({ inventory }) => {
      const expected = qaExpected(revision);
      const pages = [...new Set(inventory.routes.filter((r) => !r.abstract).map((r) => r.id))].sort();
      assert.deepEqual(pages, expected.routes.map((r) => routeId(r.path)).sort(), `${revision}: routes ${inventory.routes.map((r) => r.path).join(", ")}`);
      const calls = inventory.services.flatMap((s) => s.calls);
      for (const c of expected.serviceCalls) {
        assert.ok(calls.some((f) => f.resolved && f.method === c.method && sameUrl(f.urlPattern, c.url)), `${revision}: missing ${c.method} ${c.url}`);
      }
      if (expected.dynamicCalls.length) assert.ok(calls.some((c) => !c.resolved && c.unknownId), `${revision}: the dynamic endpoint must be unresolved, with its unknown`);
    },
  }));
}
