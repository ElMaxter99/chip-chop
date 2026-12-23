import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryTree } from "../../contracts/testing/fakes.js";
import { Reader } from "../angularjs/sources.js";
import { installRecipe, manifestsOf, oldNodeOf } from "./project.js";

const recipe = async (files: Record<string, string>, submodules?: { path: string; commit: string }[]) => {
  const tree = { ...memoryTree("1".repeat(40), files), ...(submodules ? { submodules: async () => submodules } : {}) };
  const base = memoryTree("1".repeat(40), files);
  Object.assign(tree, { list: base.list.bind(base), read: base.read.bind(base), hash: base.hash.bind(base) });
  const reader = new Reader(tree);
  const paths = await tree.list();
  const manifest = (await manifestsOf(reader, paths))[0]!;
  const { install, nodeVersion, packageManager } = await installRecipe(reader, paths, manifest);
  return { install, nodeVersion, packageManager, diagnostics: reader.diagnostics.map((d) => d.code) };
};
const pkg = (more: Record<string, unknown> = {}): string => JSON.stringify({ name: "app", ...more });

test("install: each lockfile has its command, also those of Bun and of an old npm", async () => {
  const install = async (files: Record<string, string>) => (await recipe({ "package.json": pkg(), ...files })).install;
  assert.equal(await install({ "package-lock.json": '{ "lockfileVersion": 3 }' }), "npm ci");
  assert.equal(await install({ "package-lock.json": '{ "name": "app", "lockfileVersion": 1 }' }), "npm ci --legacy-peer-deps");
  assert.equal(await install({ "bun.lock": "" }), "bun install --frozen-lockfile");
  assert.equal(await install({}), "npm install || npm install --legacy-peer-deps");
});

test("install: the submodules that the app uses are brought, and nothing else", async () => {
  const commit = "a".repeat(40);
  const files = {
    "package.json": pkg(), "package-lock.json": "{}", "angular.json": '{ "styles": ["theme/main.css"] }',
    ".gitmodules": '[submodule "theme"]\n\tpath = theme\n\turl = https://example.com/theme.git\n[submodule "docs"]\n\tpath = docs\n\turl = https://example.com/docs.git\n',
  };
  const modules = [{ path: "theme", commit }, { path: "docs", commit }];
  assert.equal((await recipe(files, modules)).install, `git init -q theme && git -C theme fetch -q --depth 1 https://example.com/theme.git ${commit} && git -C theme checkout -q FETCH_HEAD && npm ci`);
  const private_ = await recipe({ ...files, ".gitmodules": files[".gitmodules"].replace("https://example.com/theme.git", "git@example.com:theme.git; rm -rf") }, modules);
  assert.deepEqual([private_.install, private_.diagnostics], ["npm ci", ["submodule-not-fetched"]]);
});

test("node: an old version is asked for only when the app says it or cannot do without it", async () => {
  const node = async (more: Record<string, unknown>, files: Record<string, string> = {}) => (await recipe({ "package.json": pkg(more), ...files })).nodeVersion;
  assert.deepEqual(["^12.0.0", ">=8 <15", ">=8.0.0 <=14.x", "10.x || 12.x", "<14.18.0", "^18.19 || ^20 || ^22", ">=10", "*"].map((range) => oldNodeOf(range)), ["12", "14", "14", "12", "14", undefined, undefined, undefined]);
  assert.equal(await node({ engines: { node: "8.x" } }), "8");
  assert.equal(await node({ engines: { node: ">=18" } }), undefined);
  assert.equal(await node({}, { ".nvmrc": "v10.24.1\n" }), "10.24.1");
  assert.equal(await node({ devDependencies: { "@angular/cli": "1.7.4" } }), "14", "it always installs node-sass 4");
  assert.equal(await node({ devDependencies: { "@angular/cli": "^12.0.0" } }), undefined);
  assert.equal(await node({ dependencies: { "node-sass": "^4.7.0" } }), "14");
  assert.equal(await node({ dependencies: { "node-sass": "4.12.0" } }), "12");
  assert.equal(await node({ engines: { node: ">=10 <17" }, dependencies: { "node-sass": "^4.7.0" } }), "14", "both limits count");
  assert.equal(await node({ engines: { node: "10.x || 16.x" }, dependencies: { "node-sass": "^4.7.0" } }), "10");
  assert.equal(await node({ dependencies: { "node-sass": "^4.7.0" } }, { "package-lock.json": '{ "lockfileVersion": 1, "dependencies": {\n "node-sass": {\n "version": "4.9.3" } } }' }), "10");
  assert.equal(await node({ dependencies: { "node-sass": "^6.0.0" } }, { "yarn.lock": 'node-sass@^6.0.0:\n  version "6.0.1"\n' }), "16");
});
